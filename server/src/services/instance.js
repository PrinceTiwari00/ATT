/**
 * ─────────────────────────────────────────────────────────────────────────────
 *  RUNTIME INSTANCE LOCK  (one backend per ATT home)
 * ─────────────────────────────────────────────────────────────────────────────
 *  ZKTeco terminals accept a single management session, and two pollers would
 *  fight for it (and double-process the same punches). On a school PC both the
 *  desktop app and the background service can start at boot, so the backend
 *  that gets there first writes <ATT_HOME>/runtime.json and every later start
 *  refuses to boot, pointing the newcomer at the running instance.
 *
 *  The file also carries a per-boot LOCAL TOKEN. The Electron shell (and only a
 *  process on this machine that can read ATT_HOME) uses it to call privileged
 *  loopback APIs without knowing the staff password. It never leaves the box:
 *  the auth middleware only honours it for connections from 127.0.0.1/::1.
 *
 *  runtime.json is both the published instance record and the atomic lock. A
 *  new owner is created with `wx`, so two simultaneous starters cannot both
 *  overwrite the record. A record is only removed after its process is gone or
 *  its identity no longer matches. Health responses from newer builds carry a
 *  PID and instance ID; older builds are still supported with a conservative
 *  process-identity fallback.
 * ─────────────────────────────────────────────────────────────────────────────
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFile } = require('child_process');
const config = require('../config');

const RUNTIME_FILE = () => process.env.ATT_RUNTIME_FILE || path.join(config.paths.home, 'runtime.json');
const INSTANCE_ID = crypto.randomBytes(16).toString('hex');
const PROCESS_STARTED_AT = new Date().toISOString();
const PROCESS_START_TOLERANCE_MS = 10 * 60 * 1000;
const ACQUIRE_RETRY_MS = 50;
const ACQUIRE_ATTEMPTS = 100;
let localToken = process.env.ATT_LOCAL_TOKEN || crypto.randomBytes(24).toString('hex');

class InstanceConflictError extends Error {
  constructor(info) {
    super(
      `ATT is already running on this computer (${info.url || 'unknown URL'}, pid ${info.pid || 'unknown'}, started ${info.startedAt || 'unknown'}). ` +
        'Close the other instance, or stop the "ATT Attendance Sync" Windows service.'
    );
    this.name = 'InstanceConflictError';
    this.code = 'INSTANCE_RUNNING';
    this.status = 409;
    this.instance = info;
  }
}

function getLocalToken() {
  return localToken;
}

/** Identity published by /api/health without exposing the local token. */
function getInstanceIdentity() {
  return {
    pid: process.pid,
    instanceId: INSTANCE_ID,
    processStartedAt: PROCESS_STARTED_AT,
  };
}

function readRuntimeInfo(file = RUNTIME_FILE()) {
  try {
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && Number.isInteger(Number(parsed.pid)) && Number(parsed.pid) > 0
      ? parsed
      : null;
  } catch (_) {
    return null;
  }
}

function isPidAlive(pid) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) return false;
  try {
    process.kill(numericPid, 0);
    return true;
  } catch (err) {
    // EPERM means it exists but belongs to another user (e.g. LocalSystem service)
    return err.code === 'EPERM';
  }
}

function httpGet(url, timeoutMs = 2500) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let req;
    try {
      req = http.get(url, { timeout: timeoutMs }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => { body += d; });
        res.on('end', () => {
          let data = null;
          try { data = JSON.parse(body); } catch (_) { /* not JSON */ }
          finish({ ok: res.statusCode === 200, status: res.statusCode, body, data });
        });
      });
    } catch (err) {
      finish({ ok: false, status: 0, body: '', data: null, error: err.message });
      return;
    }
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', (err) => finish({ ok: false, status: 0, body: '', data: null, error: err.message }));
  });
}

function isAttHealthPayload(payload) {
  return Boolean(
    payload &&
      payload.ok === true &&
      typeof payload.version === 'string' &&
      typeof payload.packaged === 'boolean'
  );
}

/**
 * Compare identity fields when a newer backend supplies them. `legacy` means
 * the old health payload has no identity fields and needs the process check.
 */
function healthIdentityStatus(info, health) {
  const hasHealthPid = health.pid !== undefined && health.pid !== null;
  const hasHealthInstance = typeof health.instanceId === 'string' && health.instanceId;
  const hasRecordedInstance = typeof info.instanceId === 'string' && info.instanceId;

  // A PID mismatch is enough to reject the record. A matching PID alone is
  // not: Windows can reuse it, so older health payloads still need the
  // process-identity fallback below.
  if (hasHealthPid && Number(health.pid) !== Number(info.pid)) return 'mismatch';
  if (hasHealthInstance) {
    if (hasRecordedInstance && health.instanceId !== info.instanceId) return 'mismatch';
    if (hasRecordedInstance) return 'match';
  }
  // The record and health payload must both carry the per-boot instance ID
  // for a strong match. Otherwise retain the conservative legacy path.
  return 'legacy';
}

function windowsProcessDetails(pid) {
  return new Promise((resolve) => {
    // Get-CimInstance is available on supported Windows versions; the WMI
    // fallback keeps the diagnostic useful on older Windows PowerShell hosts.
    const script =
      `$p = $null; ` +
      `if (Get-Command Get-CimInstance -ErrorAction SilentlyContinue) { ` +
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue; ` +
      `} else { $p = Get-WmiObject Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue; } ` +
      `if ($null -ne $p) { [PSCustomObject]@{ ` +
      `Name = [string]$p.Name; ExecutablePath = [string]$p.ExecutablePath; ` +
      `CreatedAt = $p.CreationDate.ToUniversalTime().ToString('o') ` +
      `} | ConvertTo-Json -Compress }`;
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 3000, windowsHide: true, encoding: 'utf8', maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        const text = String(stdout || '').trim();
        if (!text) return resolve(null);
        try {
          const details = JSON.parse(text);
          resolve({
            name: details.Name || '',
            executablePath: details.ExecutablePath || '',
            createdAt: details.CreatedAt || '',
          });
        } catch (_) {
          resolve(null);
        }
      }
    );
  });
}

/** Best-effort process identity used only for legacy/unhealthy records. */
async function getProcessDetails(pid) {
  if (process.platform === 'win32') return windowsProcessDetails(Number(pid));
  if (process.platform === 'linux') {
    try {
      const cmdline = fs.readFileSync(`/proc/${Number(pid)}/cmdline`, 'utf8')
        .split('\0').filter(Boolean);
      const executablePath = cmdline[0] || '';
      let name = path.basename(executablePath);
      if (!name) name = fs.readFileSync(`/proc/${Number(pid)}/comm`, 'utf8').trim();
      return { name, executablePath, createdAt: '' };
    } catch (_) {
      return null;
    }
  }
  return null;
}

function isAttProcessName(details) {
  const executable = String(details.executablePath || '');
  const name = String(details.name || path.basename(executable)).toLowerCase();
  if (!name) return null;
  return /(^|[\\/])(node|nodejs|electron)(\.exe)?$/i.test(name) ||
    /(^|[\\/])(node|nodejs|electron)(\.exe)?$/i.test(executable) ||
    /(^|[\\/])att( attendance)?(\.exe)?$/i.test(name);
}

/**
 * Return true for the recorded process, false for a definite mismatch, and
 * null when the OS does not expose enough information to decide.
 */
function processMatchesRecord(info, details) {
  if (!details) return null;
  if (details.alive === false) return false;
  const name = String(details.name || '').toLowerCase();
  const attProcess = isAttProcessName(details);
  // A known non-ATT process (for example svchost.exe after PID reuse) is a
  // definitive mismatch even when its creation date is unavailable.
  if (name && attProcess === false) return false;

  const expected = Date.parse(info.processStartedAt || info.startedAt || '');
  const actual = Date.parse(details.createdAt || details.created || '');
  if (Number.isFinite(expected) && Number.isFinite(actual) &&
      Math.abs(actual - expected) > PROCESS_START_TOLERANCE_MS) {
    return false;
  }
  return true;
}

async function checkProcessIdentity(info, deps) {
  const getDetails = deps.getProcessDetails || getProcessDetails;
  try {
    return processMatchesRecord(info, await getDetails(info.pid));
  } catch (_) {
    return null;
  }
}

function staleInstance(info, reason) {
  return { ...info, stale: true, reason };
}

function unreachableInstance(info, reason, health) {
  return { ...info, stale: false, reachable: false, reason, health: health?.body || '' };
}

function conflictingInstance(info, reason, health) {
  return { ...info, stale: false, reachable: true, reason, health: health?.body || '' };
}

/**
 * Is the recorded instance still serving? A live PID alone is not enough:
 * Windows can reuse a PID, and a different ATT process may answer the URL.
 */
async function findLiveInstance(file = RUNTIME_FILE(), deps = {}) {
  const info = readRuntimeInfo(file);
  if (!info) return null;
  const alive = deps.isPidAlive || isPidAlive;
  if (!alive(info.pid)) return staleInstance(info, 'pid not running');

  if (info.starting) {
    const processMatch = await checkProcessIdentity(info, deps);
    if (processMatch === false || !alive(info.pid)) {
      return staleInstance(info, processMatch === false ? 'process identity mismatch' : 'pid not running');
    }
    return { ...info, stale: false, starting: true, reachable: false, reason: 'instance starting' };
  }

  if (!info.url) {
    const processMatch = await checkProcessIdentity(info, deps);
    if (processMatch === false || !alive(info.pid)) return staleInstance(info, 'process identity mismatch');
    return unreachableInstance(info, 'no url recorded');
  }

  const get = deps.httpGet || httpGet;
  let health;
  try {
    health = await get(`${info.url.replace(/\/$/, '')}/api/health`);
  } catch (err) {
    health = { ok: false, status: 0, body: '', data: null, error: err.message };
  }
  let payload = health.data;
  if (!payload && health.body) {
    try { payload = JSON.parse(health.body); } catch (_) { payload = null; }
  }
  const healthy = Boolean(health.ok && isAttHealthPayload(payload));
  const identity = healthy ? healthIdentityStatus(info, payload) : 'unknown';
  const processMatch = !healthy || identity !== 'match'
    ? await checkProcessIdentity(info, deps)
    : true;

  if (healthy && identity === 'match') {
    return { ...info, stale: false, reachable: true, health: health.body };
  }
  if (healthy && identity === 'mismatch') {
    // Do not start a second poller merely because the old record points at a
    // different process. The desktop can still use the healthy URL, while the
    // service waits for the ambiguous owner to disappear.
    return conflictingInstance(info, 'instance identity mismatch', health);
  }
  if (healthy && processMatch === false) {
    return conflictingInstance(info, 'process identity mismatch', health);
  }
  if (healthy) {
    // Legacy health payloads have no identity fields. If the OS cannot prove
    // a mismatch, retain the old attach behavior rather than risking a second
    // backend during an upgrade.
    return { ...info, stale: false, reachable: true, health: health.body };
  }

  if (processMatch === false || !alive(info.pid)) {
    return staleInstance(info, processMatch === false ? 'process identity mismatch' : 'pid not running');
  }
  // A live, matching process with a transient health failure is not stale.
  // Refuse a duplicate and let the service retry instead of starting a second
  // poller while the first one is still alive.
  return unreachableInstance(info, 'health check failed', health);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readRaw(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (_) { return null; }
}

/**
 * Remove a stale record only if it is still the exact record that was checked.
 * The backup/verification step prevents a concurrent starter's new record from
 * being deleted when two processes recover the same stale file.
 */
function removeStaleRuntime(file, expectedRaw) {
  if (readRaw(file) !== expectedRaw) return false;
  const backup = `${file}.stale.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.renameSync(file, backup);
  } catch (err) {
    return err.code === 'ENOENT';
  }
  if (readRaw(backup) !== expectedRaw) {
    // A different record won the race. Put it back when the path is free.
    if (!fs.existsSync(file)) {
      try { fs.renameSync(backup, file); } catch (_) { /* leave the backup for diagnosis */ }
    }
    return false;
  }
  try { fs.rmSync(backup, { force: true }); } catch (_) { /* harmless leftover backup */ }
  return true;
}

function writeNewRuntime(file, info) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const data = JSON.stringify(info, null, 2);
  let fd;
  try {
    fd = fs.openSync(file, 'wx');
    fs.writeFileSync(fd, data, 'utf8');
    fs.fsyncSync(fd);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) { /* already closed */ }
      // Do not leave a partial lock behind if writing failed.
      try {
        if (readRaw(file) === data || readRaw(file) === '') fs.rmSync(file, { force: true });
      } catch (_) { /* best effort */ }
    }
    throw err;
  }
  fs.closeSync(fd);
}

/** Claim the ATT home for this process. Throws InstanceConflictError if taken. */
async function acquireInstance({
  port,
  url,
  mode = process.env.ATT_SERVICE_MODE === '1' ? 'service' : 'desktop',
  starting = false,
  file = RUNTIME_FILE(),
  deps = {},
}) {
  const info = {
    pid: process.pid,
    port,
    url,
    mode,
    starting,
    version: config.version,
    node: process.version,
    platform: process.platform,
    hostname: config.paths.hostname,
    home: config.paths.home,
    token: localToken,
    instanceId: INSTANCE_ID,
    processStartedAt: PROCESS_STARTED_AT,
    startedAt: new Date().toISOString(),
  };

  const startingDeadline = starting ? Date.now() + 60000 : 0;
  const maxAttempts = starting ? 300 : ACQUIRE_ATTEMPTS;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const raw = readRaw(file);
    if (raw !== null) {
      const live = await findLiveInstance(file, deps);
      if (live?.starting && !live.stale && Number(live.pid) !== process.pid) {
        if (Date.now() >= startingDeadline) {
          throw new InstanceConflictError({ ...live, reason: 'instance start timed out' });
        }
        await delay(250);
        continue;
      }
      if (live && !live.stale) throw new InstanceConflictError(live);
      if (live?.stale || !live) {
        // A concurrently written but not yet complete JSON file gets a short
        // grace period. A definitely stale record can be recovered immediately.
        if (!live) {
          let age = 0;
          try { age = Date.now() - fs.statSync(file).mtimeMs; } catch (_) { /* gone */ }
          if (age < 1000) {
            await delay(ACQUIRE_RETRY_MS);
            continue;
          }
        }
        if (removeStaleRuntime(file, raw)) continue;
      }
    }

    try {
      writeNewRuntime(file, info);
      return info;
    } catch (err) {
      if (err.code === 'EEXIST') {
        await delay(ACQUIRE_RETRY_MS);
        continue;
      }
      // Preserve the historical read-only-home behavior, but make the loss of
      // single-instance protection visible in the log.
      console.warn(`[instance] could not write ${file}: ${err.message}`);
      return info;
    }
  }

  const current = readRuntimeInfo(file);
  throw new InstanceConflictError(current || { url, pid: 'unknown', startedAt: 'unknown' });
}

/** Publish the bound listener while preserving ownership of the reservation. */
function updateInstance({ port, url, mode }, file = RUNTIME_FILE()) {
  const current = readRuntimeInfo(file);
  if (!current || Number(current.pid) !== process.pid || current.instanceId !== INSTANCE_ID || !current.starting) {
    return null;
  }
  const updated = { ...current, port, url, mode, starting: false };
  const tmp = `${file}.${process.pid}.${INSTANCE_ID}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(updated, null, 2), { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmp, file);
    return updated;
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch (_) { /* best effort */ }
    throw err;
  }
}

function releaseInstance(file = RUNTIME_FILE()) {
  const info = readRuntimeInfo(file);
  if (!info || Number(info.pid) !== process.pid) return false; // another instance owns it now
  if (info.instanceId && info.instanceId !== INSTANCE_ID) return false;
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = {
  InstanceConflictError,
  getLocalToken,
  getInstanceIdentity,
  readRuntimeInfo,
  findLiveInstance,
  acquireInstance,
  updateInstance,
  releaseInstance,
  isPidAlive,
  isAttHealthPayload,
  healthIdentityStatus,
  processMatchesRecord,
  RUNTIME_FILE,
};
