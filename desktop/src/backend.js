/**
 * ─────────────────────────────────────────────────────────────────────────────
 *  BACKEND LIFECYCLE (Electron main process)
 * ─────────────────────────────────────────────────────────────────────────────
 *  The desktop window is a thin client for a LOCAL Node backend that owns the
 *  ZKTeco link and the SQLite database. This module makes sure exactly one
 *  backend runs, in this order of preference:
 *
 *      1. one that is already running (background service, or a previous launch)
 *      2. the Windows service, started on demand
 *      3. a child process we spawn from the bundled Node runtime
 *
 *  It also restarts a crashed backend with backoff, and reports progress so the
 *  splash window can say what is happening instead of spinning silently.
 * ─────────────────────────────────────────────────────────────────────────────
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');
const { spawnBackend } = require('./runtime');

const DEFAULT_PORT = 4000;
const RESTART_DELAYS = [800, 2000, 5000, 15000, 30000];
const MAX_RESTARTS_PER_WINDOW = 6;
const RESTART_WINDOW_MS = 10 * 60 * 1000;

function httpJson(url, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        try {
          resolve({ ok: res.statusCode === 200, status: res.statusCode, data: JSON.parse(body) });
        } catch (_) {
          resolve({ ok: false, status: res.statusCode, data: null, body });
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => resolve({ ok: false, status: 0, error: err.message }));
  });
}

function isAttHealth(res) {
  return Boolean(
    res.ok &&
    res.data?.ok === true &&
    typeof res.data?.version === 'string' &&
    typeof res.data?.packaged === 'boolean'
  );
}

/** Newer backends publish identity fields; old payloads remain compatible. */
function healthMatchesInstance(info, health) {
  if (!info || !health) return true;
  if (health.pid !== undefined && health.pid !== null && Number(health.pid) !== Number(info.pid)) return false;
  if (health.instanceId && info.instanceId && health.instanceId !== info.instanceId) return false;
  return true;
}

const INSTANCE_CONFLICT_MARKER = '[att] existing instance: ';

/** Parse the healthy instance information printed by a conflicting child. */
function parseInstanceConflict(line) {
  const at = String(line).indexOf(INSTANCE_CONFLICT_MARKER);
  if (at === -1) return null;
  let info;
  try {
    info = JSON.parse(String(line).slice(at + INSTANCE_CONFLICT_MARKER.length));
  } catch (_) {
    return null;
  }
  if (!info || info.stale !== false || typeof info.url !== 'string') return null;

  // findLiveInstance() currently stores the health response body as a string.
  let health = info.health;
  if (typeof health === 'string') {
    try { health = JSON.parse(health); } catch (_) { return null; }
  }
  if (!isAttHealth({ ok: true, data: health }) || !healthMatchesInstance(info, health)) return null;
  return {
    pid: info.pid,
    port: info.port,
    url: info.url,
    token: info.token || '',
    mode: info.mode || 'service',
    fromBackendCheck: true,
  };
}

function redactLogLine(line) {
  return String(line).replace(/("token"\s*:\s*")[^"]*(")/g, '$1[redacted]$2');
}

function isPidAlive(pid) {
  if (!pid || !Number.isFinite(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM'; // exists, owned by another user (the service)
  }
}

function readRuntimeInfo(paths) {
  try {
    if (!fs.existsSync(paths.runtimeFile)) return null;
    const info = JSON.parse(fs.readFileSync(paths.runtimeFile, 'utf8'));
    return info && info.pid ? info : null;
  } catch (_) {
    return null;
  }
}

/** Preferred port from config.json (the app's own settings file). */
function preferredPort(paths) {
  try {
    const cfg = JSON.parse(fs.readFileSync(paths.configFile, 'utf8'));
    const port = Number(cfg?.server?.port || DEFAULT_PORT);
    return Number.isFinite(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT;
  } catch (_) {
    return DEFAULT_PORT;
  }
}

function portIsFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => tester.close(() => resolve(true)));
    tester.listen(port, host);
  });
}

async function pickPort(paths, log) {
  const wanted = preferredPort(paths);
  if (await portIsFree(wanted)) return wanted;
  // Something else holds the port. If it is ATT itself we attach; otherwise we
  // take a free ephemeral port so the app still starts on a busy office PC.
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(wanted));
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => {
        log('warn', `port ${wanted} is busy — using ${port} instead`);
        resolve(port);
      });
    });
  });
}

class Backend extends EventEmitter {
  constructor({ paths, runtime, log, serviceStatus }) {
    super();
    this.paths = paths;
    this.runtime = runtime;
    this.log = log;
    this.serviceStatus = serviceStatus || (async () => ({ installed: false, running: false }));
    this.child = null;
    this.killChild = null;
    this.info = null; // { url, port, token, mode, pid }
    this.state = 'idle'; // idle | starting | online | restarting | failed | stopped
    this.restarts = [];
    this.restartTimer = null;
    this.restartResolve = null;
    this.spawnPromise = null;
    this.activeOperation = null;
    this.stopping = false;
  }

  get url() {
    return this.info?.url || null;
  }

  progress(message, detail) {
    this.log('info', `backend: ${message}${detail ? ` — ${detail}` : ''}`);
    this.emit('progress', { message, detail });
  }

  setState(state) {
    if (this.state === state) return;
    this.state = state;
    this.emit('state', state);
  }

  /** Poll /api/health until it answers or the spawn operation is cancelled. */
  async waitForHealth(url, { timeoutMs = 90000, intervalMs = 400, shouldStop = () => false } = {}) {
    const deadline = Date.now() + timeoutMs;
    let lastError = 'no response yet';
    while (Date.now() < deadline && !shouldStop()) {
      const res = await httpJson(`${url}/api/health`, 2000);
      if (isAttHealth(res)) return { ok: true, data: res.data };
      lastError = res.error || `HTTP ${res.status}`;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    return { ok: false, error: shouldStop() ? 'backend exited' : lastError, stopped: shouldStop() };
  }

  /** Look for a backend that is already serving this ATT home. */
  async findRunning({ forceHealth = false } = {}) {
    const info = readRuntimeInfo(this.paths);
    if (!info || !info.url) return null;
    if (!forceHealth && !isPidAlive(info.pid)) return null;
    const res = await httpJson(`${info.url}/api/health`, 2000);
    return isAttHealth(res) && healthMatchesInstance(info, res.data) ? info : null;
  }

  /**
   * Probe the configured loopback URL even when Windows says the service is
   * stopped or the recorded PID cannot be queried. A WinSW wrapper can report
   * STOPPED after leaving its node.exe child alive; starting another service in
   * that state only creates instance-lock conflicts.
   */
  async findHealthyPreferred(mode = 'external') {
    const port = preferredPort(this.paths);
    const url = `http://127.0.0.1:${port}`;
    const recorded = readRuntimeInfo(this.paths);
    const res = await httpJson(`${url}/api/health`, 2000);
    if (!isAttHealth(res)) return null;

    const sameInstance = recorded?.url?.replace(/\/$/, '') === url;
    if (sameInstance && !healthMatchesInstance(recorded, res.data)) return null;
    return {
      ...(sameInstance ? recorded : {}),
      pid: sameInstance ? recorded.pid : null,
      port,
      url,
      token: sameInstance ? recorded.token || '' : '',
      mode: (sameInstance && recorded.mode) || mode,
    };
  }

  cancelRestart() {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const resolve = this.restartResolve;
    this.restartResolve = null;
    resolve?.();
  }

  waitForRestart(delay) {
    this.cancelRestart();
    return new Promise((resolve) => {
      this.restartResolve = resolve;
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        this.restartResolve = null;
        resolve();
      }, delay);
    });
  }

  async attach(info, message) {
    this.cancelRestart();
    this.info = { ...info, attached: true };
    this.setState('online');
    this.progress(message);
    this.emit('attached', this.info);
    return this.info;
  }

  clearSpawnOperation(operation) {
    if (this.activeOperation === operation) this.activeOperation = null;
    if (this.spawnPromise === operation.promise) this.spawnPromise = null;
  }

  fail(err) {
    this.log('error', `backend: ${err.message}`);
    this.setState('failed');
    this.emit('failed', err);
  }

  async start() {
    this.stopping = false;
    this.setState('starting');

    // 1 — already running (service from a previous boot, or a second launch)
    this.progress('Looking for a running ATT backend');
    const running = await this.findRunning();
    if (running) {
      return this.attach(
        { ...running, mode: running.mode || 'external' },
        `Attached to the running backend (${running.mode || 'external'}, pid ${running.pid})`
      );
    }

    const svc = await this.serviceStatus();

    // 2 — attach before asking Windows to start anything. The SCM can say
    // STOPPED while an older backend still owns the healthy loopback API.
    const existing = await this.findHealthyPreferred(svc?.installed ? 'service' : 'external');
    if (existing) {
      return this.attach(existing, `Attached to the healthy ATT backend at ${existing.url}`);
    }

    // 3 — the Windows service owns the link when installed
    if (svc?.installed) {
      this.progress('Background service is installed — waiting for it to publish the API');
      if (!svc.running && typeof this.startService === 'function') {
        try {
          const result = await this.startService();
          if (result?.ok === false) {
            this.log('warn', `service start failed: ${result.error || 'service did not start'}`);
          }
        } catch (err) {
          this.log('warn', `service start failed: ${err.message}`);
        }
      }
      const deadline = Date.now() + 25000;
      while (Date.now() < deadline) {
        const found = await this.findRunning({ forceHealth: true });
        if (found) return this.attach(found, 'Connected to the background service');
        const preferred = await this.findHealthyPreferred('service');
        if (preferred) return this.attach(preferred, `Connected to the background service at ${preferred.url}`);
        await new Promise((r) => setTimeout(r, 700));
      }
      this.log('warn', 'service did not come up — falling back to an in-app backend');
    }

    // 4 — spawn our own
    return this.spawn();
  }

  /** Only one spawn/restart operation may be active at a time. */
  spawn() {
    if (this.spawnPromise) return this.spawnPromise;
    const operation = { child: null, exit: null, resolveExit: null, exitPromise: null, promise: null, conflict: null };
    operation.exitPromise = new Promise((resolve) => { operation.resolveExit = resolve; });
    this.activeOperation = operation;
    const promise = this.performSpawn(operation)
      .catch((err) => {
        this.setState('failed');
        throw err;
      })
      .finally(() => {
        if (this.activeOperation === operation) this.activeOperation = null;
        if (this.spawnPromise === promise) this.spawnPromise = null;
      });
    operation.promise = promise;
    this.spawnPromise = promise;
    return promise;
  }

  async performSpawn(operation) {
    if (!fs.existsSync(this.paths.serverEntry)) {
      const err = new Error(`Backend bundle is missing: ${this.paths.serverEntry}`);
      this.setState('failed');
      throw err;
    }
    const port = await pickPort(this.paths, (...a) => this.log(...a));
    const url = `http://127.0.0.1:${port}`;

    this.progress('Starting the attendance engine', `port ${port}`);
    const env = {
      NODE_ENV: 'production',
      ATT_PACKAGED: '1',
      ATT_HOME: this.paths.home,
      ATT_INSTALL_DIR: this.paths.installDir,
      ATT_LOG_FILE: this.paths.serverLog,
      ATT_SERVICE_DIR: this.paths.serviceDir,
      WEB_DIST: this.paths.webDist,
      PORT: String(port),
      HOST: '127.0.0.1',
      ATT_PARENT_PID: String(process.pid),
      ATT_WATCH_PARENT: '1',
    };

    let child;
    const spawned = spawnBackend({
      runtime: this.runtime,
      serverEntry: this.paths.serverEntry,
      env,
      cwd: path.dirname(this.paths.serverEntry),
      log: (level, line) => {
        const conflict = parseInstanceConflict(line);
        if (conflict) operation.conflict = conflict;
        this.log(level === 'info' ? 'info' : 'warn', `[server] ${redactLogLine(line)}`);
      },
      onExit: (code, signal) => {
        operation.exit = { code, signal };
        operation.resolveExit();
        // During startup performSpawn() awaits this same handler. After the
        // backend is online there is no spawn waiter, so report failures here.
        if (this.activeOperation !== operation && this.child === child) {
          this.onChildExit(child, code, signal, operation.conflict).catch((err) => this.fail(err));
        }
      },
    });
    child = spawned.child;
    const { kill } = spawned;
    operation.child = child;
    this.child = child;
    this.killChild = kill;
    this.spawnedPort = port;

    const health = await Promise.race([
      this.waitForHealth(url, {
        timeoutMs: 90000,
        shouldStop: () => Boolean(operation.exit),
      }),
      operation.exitPromise.then(() => ({ ok: false, error: 'backend exited', exited: true })),
    ]);

    if (operation.exit || health.exited) {
      const exit = operation.exit || { code: null, signal: null };
      this.clearSpawnOperation(operation);
      return this.onChildExit(child, exit.code, exit.signal, operation.conflict);
    }

    if (!health.ok) {
      // The preferred port may now belong to a service that won the startup
      // race. Attach to that API instead of killing a healthy backend or
      // repeatedly spawning children that immediately exit with code 3.
      const recorded = await this.findRunning({ forceHealth: true });
      const preferred = await this.findHealthyPreferred();
      const other = [recorded, preferred].find((info) => info && info.url !== url);
      if (other) {
        kill();
        if (this.child === child) {
          this.child = null;
          this.killChild = null;
        }
        return this.attach(other, `Another ATT backend won the race — attached to ${other.url}`);
      }
      const own = [recorded, preferred].find((info) => info && info.url === url);
      if (own) {
        this.info = { ...own, url, port, pid: own.pid || child.pid, attached: false };
        this.setState('online');
        this.progress('Attendance engine is online');
        return this.info;
      }
      kill();
      if (this.child === child) {
        this.child = null;
        this.killChild = null;
      }
      this.setState('failed');
      throw new Error(`The attendance engine did not become healthy (${health.error}).`);
    }

    if (operation.exit) {
      this.clearSpawnOperation(operation);
      return this.onChildExit(child, operation.exit.code, operation.exit.signal, operation.conflict);
    }

    const recorded = readRuntimeInfo(this.paths);
    const info = recorded?.url === url
      ? recorded
      : { pid: child.pid, port, url, mode: 'desktop' };
    this.info = { ...info, url, port, pid: info.pid || child.pid, attached: false };
    this.setState('online');
    this.progress('Attendance engine is online');
    return this.info;
  }

  async onChildExit(child, code, signal, conflict = null) {
    // Keep the original (code, signal) call shape working for integrations
    // that used the supervisor before child identity tracking was added.
    if (!child || typeof child !== 'object') {
      signal = code;
      code = child;
      child = this.child;
    }
    // A late exit from an older child must not kill or restart its replacement.
    if (this.child && this.child !== child) return null;
    if (this.child === child) {
      this.child = null;
      this.killChild = null;
    }
    if (this.stopping) return null;
    this.log('warn', `backend exited (code ${code}, signal ${signal})`);

    if (code === 3) {
      // Exit 3 means another instance owns this ATT home. It is never a reason
      // to restart: attach when healthy, otherwise show the real problem.
      // The conflict payload is a hint from the child, not proof that this
      // desktop can open the UI. Re-check the exact URL from this process:
      // attaching to a stale record would make loadURL() open a dead endpoint
      // and can leave a blank window.
      let info = null;
      if (conflict?.fromBackendCheck) {
        const current = await httpJson(`${conflict.url.replace(/\/$/, '')}/api/health`, 2000);
        if (isAttHealth(current) && healthMatchesInstance(conflict, current.data)) info = conflict;
      }
      if (!info) info = await this.findRunning({ forceHealth: true }) || await this.findHealthyPreferred();
      if (info) return this.attach(info, `Attached to the existing ATT backend at ${info.url}`);
      const recorded = readRuntimeInfo(this.paths);
      throw new Error(
        `Another ATT backend holds this ATT home${recorded?.url ? ` (${recorded.url})` : ''}, ` +
          `but its API is not reachable. Check the Windows service and ${this.paths.serverLog}.`
      );
    }

    const now = Date.now();
    this.restarts = this.restarts.filter((t) => now - t < RESTART_WINDOW_MS);
    if (this.restarts.length >= MAX_RESTARTS_PER_WINDOW) {
      throw new Error(
        `The attendance engine stopped ${this.restarts.length} times in 10 minutes and will not be restarted automatically. ` +
          `Check ${this.paths.serverLog} for the cause.`
      );
    }
    const delay = RESTART_DELAYS[Math.min(this.restarts.length, RESTART_DELAYS.length - 1)];
    this.restarts.push(now);
    this.setState('restarting');
    this.progress('Restarting the attendance engine', `attempt ${this.restarts.length} in ${Math.round(delay / 1000)}s`);
    await this.waitForRestart(delay);
    if (this.stopping) return null;
    if (this.info?.attached && this.state === 'online') return this.info;
    return this.spawn();
  }

  /** Privileged loopback call using the backend's local token. */
  async api(method, apiPath, body) {
    if (!this.info?.url) throw new Error('Backend is not running');
    const res = await fetch(`${this.info.url}/api${apiPath}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(this.info.token ? { 'x-att-local-token': this.info.token } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(120000),
    }).catch((err) => ({ ok: false, status: 0, json: async () => ({ error: err.message }) }));
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(payload?.error || `HTTP ${res.status}`);
    return payload;
  }

  async restart() {
    if (this.info?.attached) {
      // We do not own that process (it belongs to the service) — ask politely.
      return this.api('POST', '/system/service', { action: 'restart' }).catch(() => null);
    }
    this.stopping = true;
    this.cancelRestart();
    this.killChild?.();
    await new Promise((r) => setTimeout(r, 1200));
    this.stopping = false;
    this.restarts = [];
    return this.spawn();
  }

  async stop() {
    this.stopping = true;
    this.cancelRestart();
    this.setState('stopped');
    if (this.killChild) {
      this.killChild();
      this.killChild = null;
    }
    this.child = null;
  }
}

module.exports = {
  Backend,
  httpJson,
  isAttHealth,
  healthMatchesInstance,
  isPidAlive,
  readRuntimeInfo,
  preferredPort,
  pickPort,
  DEFAULT_PORT,
};
