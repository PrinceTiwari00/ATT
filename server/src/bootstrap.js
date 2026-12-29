/**
 * ─────────────────────────────────────────────────────────────────────────────
 *  APPLICATION BOOTSTRAP
 * ─────────────────────────────────────────────────────────────────────────────
 *  One function that assembles the whole product:
 *
 *      migrate DB → seed (only when explicitly asked) → wire device manager →
 *      build Express app (+ built SPA) → listen → start the background poller
 *
 *  It is used by:
 *    • `node src/index.js`                     (CLI / systemd / Render)
 *    • the bundled `server.cjs` inside the Windows app
 *    • the WinSW background service
 *    • the test-suite (ephemeral port, in-process)
 *
 *  Returns a handle with `close()` so the desktop shell and the service can
 *  shut down cleanly instead of being killed mid-write.
 * ─────────────────────────────────────────────────────────────────────────────
 */
const path = require('path');
const fs = require('fs');
const express = require('express');
// Express 4 does not forward rejected async route handlers to its error
// middleware. Without this patch, one failed request becomes an unhandled
// rejection and terminates the attendance engine (the desktop white screen).
require('express-async-errors');
const cors = require('cors');

const config = require('./config');
const { migrate } = require('./db/migrate');
const { seedIfEmpty } = require('./db/seed');
const { initManager } = require('./zk/manager');
const { startPoller, stopPoller } = require('./services/poller');
const { getDb, isDbOpen, closeDb } = require('./db/connection');
const { todayKey } = require('./lib/localDate');
const { resolveShiftDetails } = require('./services/shiftCalendar');
const {
  acquireInstance,
  releaseInstance,
  findLiveInstance,
  getInstanceIdentity,
  readRuntimeInfo,
  updateInstance,
  InstanceConflictError,
} = require('./services/instance');

/** Roster rows the mock simulator needs (real mode ignores it). */
function rosterProvider(date = todayKey()) {
  const db = getDb();
  return db.prepare("SELECT * FROM teachers WHERE status = 'active' ORDER BY id").all()
    .map((teacher) => {
      // The simulator should generate punches against the same dated shift the
      // attendance engine will resolve, including a today override.
      const shift = resolveShiftDetails(db, teacher, date).shift;
      return {
        zk_user_id: teacher.zk_user_id,
        full_name: teacher.full_name,
        shift: shift?.start_time && shift?.end_time
          ? { start_time: shift.start_time, end_time: shift.end_time }
          : null,
      };
    });
}

function assertConfig() {
  if (config.zk.mode === 'bridge' && !config.bridge.token) {
    throw new Error('DEVICE_BRIDGE_TOKEN must be configured when ZK_MODE=bridge');
  }
  if (config.env === 'production' && !process.env.APP_PASSWORD) {
    console.warn('[security] APP_PASSWORD is unset; public API/UI access is not protected');
  }
}

/** Express app only — no listening, no migration. Handy for tests. */
function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(cors());

  // request log (compact)
  app.use((req, res, next) => {
    const t0 = Date.now();
    res.on('finish', () => {
      if (req.path.startsWith('/api') && req.path !== '/api/health') {
        console.log(`${req.method} ${req.originalUrl} → ${res.statusCode} ${Date.now() - t0}ms`);
      }
    });
    next();
  });

  app.get('/api/health', (req, res) =>
    res.json({
      ok: true,
      ts: Date.now(),
      version: config.version,
      packaged: config.desktop.packaged,
      mode: config.zk.mode,
      ...getInstanceIdentity(),
    })
  );

  // Machine-to-machine route checks its own secret before parsing larger
  // attendance batches, and does not use the interactive APP_PASSWORD token.
  app.use('/api/bridge', require('./routes/bridge'));
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/auth', require('./routes/auth').router);
  app.use('/api', require('./middleware/auth')); // active only when APP_PASSWORD set
  app.use('/api/teachers', require('./routes/teachers'));
  app.use('/api/shifts', require('./routes/shifts'));
  app.use('/api/calendar', require('./routes/calendar'));
  app.use('/api/attendance', require('./routes/attendance'));
  app.use('/api/reports', require('./routes/reports').router);
  app.use('/api/dashboard', require('./routes/dashboard'));
  app.use('/api/device', require('./routes/device'));
  app.use('/api/system', require('./routes/system'));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error('[api] error:', err);
    res.status(err.status || 500).json({
      error: err.message || 'Internal server error',
      ...(err.code === 'PAST_DATES_REQUIRED' ? { code: err.code, pastDates: err.pastDates } : {}),
    });
  });

  // Serve the built SPA when available (single-port production mode).
  const webDist = config.web.dist;
  if (fs.existsSync(path.join(webDist, 'index.html'))) {
    app.use(express.static(webDist));
    app.get(/^\/(?!api\/).*/, (req, res) => res.sendFile(path.join(webDist, 'index.html')));
  }
  return app;
}

function listenOnce(app, port, host) {
  return new Promise((resolve, reject) => {
    const s = app.listen(port, host, () => resolve(s));
    s.once('error', reject);
  });
}

/**
 * An installed app must come up even when the preferred port is taken by
 * another product on that PC — it takes a free ephemeral port instead and
 * publishes the real URL in <ATT_HOME>/runtime.json, which is what the desktop
 * shell and the tray read. Source/systemd runs keep failing loudly instead.
 */
async function listenWithFallback(app, port, host) {
  try {
    return await listenOnce(app, port, host);
  } catch (err) {
    const installed = config.desktop.packaged || process.env.ATT_SERVICE_MODE === '1';
    if (err.code !== 'EADDRINUSE' || !installed) throw err;
    console.warn(`[att] port ${port} is busy — falling back to a free port`);
    return listenOnce(app, 0, host);
  }
}

/**
 * Full boot: reserve the ATT home → migrate → seed → manager → listen →
 * publish the bound URL → poller. Reserving before migrations is essential:
 * two processes must never run schema migrations against the same database.
 * @param {{port?:number, host?:string, poll?:boolean, mode?:string, exclusive?:boolean}} [opts]
 */
async function bootServer(opts = {}) {
  assertConfig();

  const startedAt = Date.now();
  const dbAlreadyOpen = isDbOpen();
  const requestedPort = opts.port ?? config.port;
  const requestedHost = opts.host ?? config.host;
  const requestedUrl = requestedPort > 0
    ? `http://${requestedHost === '0.0.0.0' || requestedHost === '::' ? '127.0.0.1' : requestedHost}:${requestedPort}`
    : '';
  let server = null;
  let instance = null;

  const closeServer = async () => {
    if (!server) return;
    const current = server;
    server = null;
    await new Promise((resolve) => current.close(() => resolve()));
  };

  const cleanupFailedBoot = async () => {
    await closeServer();
    if (instance) {
      releaseInstance();
      instance = null;
    }
    if (!dbAlreadyOpen) closeDb();
  };

  try {
    // Fast path: a healthy owner avoids all DB work. A starting owner is left
    // for acquireInstance(), which waits for its listener to be published.
    if (opts.exclusive !== false) {
      const live = await findLiveInstance();
      if (live && !live.stale && !live.starting) throw new InstanceConflictError(live);
    }

    // Reserve before migrate()/seedIfEmpty(). The reservation contains no
    // usable listener yet, but prevents another process from entering DB work.
    instance = await acquireInstance({
      port: requestedPort,
      url: requestedUrl,
      mode: opts.mode,
      starting: true,
    });

    migrate();
    seedIfEmpty();
    initManager(rosterProvider);

    const app = createApp();
    server = await listenWithFallback(app, requestedPort, requestedHost);

    const address = server.address();
    const boundPort = typeof address === 'object' && address ? address.port : requestedPort;
    const url = `http://${requestedHost === '0.0.0.0' || requestedHost === '::' ? '127.0.0.1' : requestedHost}:${boundPort}`;

    const published = updateInstance({ port: boundPort, url, mode: opts.mode });
    if (!published) {
      const current = readRuntimeInfo();
      throw new InstanceConflictError(current || { url, pid: process.pid, startedAt: new Date().toISOString() });
    }
    instance = published;
    if (opts.poll !== false) startPoller();

    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      stopPoller();
      await closeServer();
      if (instance) {
        releaseInstance();
        instance = null;
      }
      closeDb();
    }

    return {
      app,
      server,
      url,
      port: boundPort,
      host: requestedHost,
      instance,
      startupMs: Date.now() - startedAt,
      close,
    };
  } catch (err) {
    try {
      await cleanupFailedBoot();
    } catch (cleanupErr) {
      console.warn(`[att] startup cleanup failed: ${cleanupErr.message}`);
    }
    throw err;
  }
}

module.exports = { bootServer, createApp, rosterProvider, assertConfig };
