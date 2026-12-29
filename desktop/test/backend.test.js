const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { Backend, isAttHealth, healthMatchesInstance } = require('../src/backend');

function makePaths(t, port) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'att-backend-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const configFile = path.join(home, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ server: { port } }));
  return {
    home,
    configFile,
    runtimeFile: path.join(home, 'runtime.json'),
    serverEntry: path.join(home, 'server.cjs'),
    serverLog: path.join(home, 'att.log'),
    installDir: home,
    serviceDir: home,
    webDist: home,
  };
}

async function makeHealthServer(t, status = 200, healthOverrides = {}) {
  const server = http.createServer((req, res) => {
    if (req.url !== '/api/health') {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(status === 200
      ? { ok: true, ts: Date.now(), version: '1.0.1', packaged: true, mode: 'real', ...healthOverrides }
      : { ok: false }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return { port, url: `http://127.0.0.1:${port}` };
}

function makeBackend(paths, serviceStatus) {
  return new Backend({
    paths,
    runtime: { bin: process.execPath },
    log: () => {},
    serviceStatus: serviceStatus || (async () => ({ installed: false, running: false })),
  });
}

test('health probes require an ATT health payload, not just any HTTP 200', () => {
  assert.equal(isAttHealth({ ok: true, data: { ok: true } }), false);
  assert.equal(isAttHealth({
    ok: true,
    data: { ok: true, version: '1.0.1', packaged: true },
  }), true);
});

test('health identity mismatch rejects a stale recorded instance', () => {
  const recorded = { pid: 1256, instanceId: 'old-instance' };
  assert.equal(healthMatchesInstance(recorded, { pid: 1256, instanceId: 'old-instance' }), true);
  assert.equal(healthMatchesInstance(recorded, { pid: 8752, instanceId: 'old-instance' }), false);
  assert.equal(healthMatchesInstance(recorded, { pid: 1256, instanceId: 'new-instance' }), false);
  // Older installers did not publish identity fields; retain compatibility.
  assert.equal(healthMatchesInstance(recorded, { ok: true, version: '1.0.1', packaged: true }), true);
});

test('start attaches to a healthy backend even when Windows reports the service STOPPED', async (t) => {
  const health = await makeHealthServer(t);
  const paths = makePaths(t, health.port);
  fs.writeFileSync(paths.runtimeFile, JSON.stringify({
    pid: 999999,
    port: health.port,
    url: health.url,
    token: 'test-local-token',
    mode: 'service',
  }));

  let serviceStarts = 0;
  let spawns = 0;
  const backend = makeBackend(paths, async () => ({ installed: true, running: false, state: 'STOPPED' }));
  backend.startService = async () => { serviceStarts += 1; return { ok: true }; };
  backend.spawn = async () => { spawns += 1; throw new Error('must not spawn'); };

  const info = await backend.start();
  assert.equal(info.url, health.url);
  assert.equal(info.attached, true);
  assert.equal(info.mode, 'service');
  assert.equal(info.token, 'test-local-token');
  assert.equal(backend.state, 'online');
  assert.equal(serviceStarts, 0, 'a healthy old backend must be attached before starting WinSW');
  assert.equal(spawns, 0);
});

test('exit code 3 attaches to the healthy preferred API without scheduling a restart', async (t) => {
  const health = await makeHealthServer(t);
  const paths = makePaths(t, health.port);
  const backend = makeBackend(paths);
  const child = { pid: 123 };
  backend.child = child;
  let spawns = 0;
  backend.spawn = async () => { spawns += 1; };

  const info = await backend.onChildExit(3, null);
  assert.equal(info.url, health.url);
  assert.equal(info.attached, true);
  assert.equal(backend.state, 'online');
  assert.equal(spawns, 0);
  assert.equal(backend.restartTimer, null);
  assert.deepEqual(backend.restarts, []);
});

test('exit code 3 fails cleanly instead of looping when no healthy API exists', async (t) => {
  const health = await makeHealthServer(t, 503);
  const paths = makePaths(t, health.port);
  const backend = makeBackend(paths);
  const child = { pid: 123 };
  backend.child = child;
  let spawns = 0;
  backend.spawn = async () => { spawns += 1; };

  await assert.rejects(
    () => backend.onChildExit(child, 3, null),
    /API is not reachable/
  );
  assert.equal(spawns, 0);
  assert.equal(backend.restartTimer, null);
  assert.deepEqual(backend.restarts, []);
});

test('a real child exit during spawn attaches instead of waiting for health timeout', async (t) => {
  const health = await makeHealthServer(t);
  const paths = makePaths(t, health.port);
  fs.writeFileSync(paths.serverEntry, 'process.exit(3);\n');
  const backend = makeBackend(paths);

  const started = Date.now();
  const info = await backend.spawn();
  assert.equal(info.url, health.url);
  assert.equal(info.attached, true);
  assert.equal(backend.state, 'online');
  assert.ok(Date.now() - started < 15000, 'startup must not wait for the 90 second health timeout');
});

test('exit code 3 uses the healthy conflict payload printed by the child', async (t) => {
  const health = await makeHealthServer(t);
  const paths = makePaths(t, health.port);
  const conflict = {
    pid: 1256,
    port: health.port,
    url: health.url,
    token: 'test-token',
    mode: 'service',
    stale: false,
    health: JSON.stringify({ ok: true, version: '1.0.1', packaged: true }),
  };
  fs.writeFileSync(paths.serverEntry, `
    const info = ${JSON.stringify(conflict)};
    process.stderr.write('[att] existing instance: ' + JSON.stringify(info) + '\\n', () => process.exit(3));
  `);
  const backend = makeBackend(paths);
  const lines = [];
  backend.log = (level, line) => lines.push(line);

  const info = await backend.spawn();
  assert.equal(info.url, conflict.url);
  assert.equal(info.token, 'test-token');
  assert.equal(info.attached, true);
  assert.equal(backend.state, 'online');
  assert.ok(!lines.some((line) => line.includes('test-token')), 'desktop logs must redact local tokens');
});

test('exit code 3 rejects a stale conflict payload instead of opening a dead UI', async (t) => {
  const paths = makePaths(t, 4000);
  const conflict = {
    pid: 1256,
    port: 4999,
    url: 'http://127.0.0.1:4999',
    token: 'stale-token',
    mode: 'service',
    stale: false,
    health: JSON.stringify({ ok: true, version: '1.0.1', packaged: true }),
  };
  fs.writeFileSync(paths.serverEntry, `
    const info = ${JSON.stringify(conflict)};
    process.stderr.write('[att] existing instance: ' + JSON.stringify(info) + '\\n', () => process.exit(3));
  `);
  const backend = makeBackend(paths);

  await assert.rejects(() => backend.spawn(), /API is not reachable/);
  assert.equal(backend.state, 'failed');
  assert.equal(backend.restartTimer, null);
});

test('exit code 3 rechecks the conflict identity before attaching', async (t) => {
  const health = await makeHealthServer(t, 200, { pid: 8752, instanceId: 'new-instance' });
  const paths = makePaths(t, health.port);
  const conflict = {
    pid: 1256,
    instanceId: 'old-instance',
    port: health.port,
    url: health.url,
    token: 'stale-token',
    mode: 'service',
    stale: false,
    health: JSON.stringify({
      ok: true,
      version: '1.0.1',
      packaged: true,
      pid: 1256,
      instanceId: 'old-instance',
    }),
  };
  fs.writeFileSync(paths.runtimeFile, JSON.stringify(conflict));
  fs.writeFileSync(paths.serverEntry, `
    const info = ${JSON.stringify(conflict)};
    process.stderr.write('[att] existing instance: ' + JSON.stringify(info) + '\\n', () => process.exit(3));
  `);
  const backend = makeBackend(paths);

  await assert.rejects(() => backend.spawn(), /API is not reachable/);
  assert.equal(backend.state, 'failed');
  assert.equal(backend.info, null);
});

test('a real instance-lock exit rejects without emitting an unhandled error event', async (t) => {
  const health = await makeHealthServer(t, 503);
  const paths = makePaths(t, health.port);
  fs.writeFileSync(paths.serverEntry, 'process.exit(3);\n');
  const backend = makeBackend(paths);
  let errorEvents = 0;
  backend.on('error', () => { errorEvents += 1; });

  await assert.rejects(() => backend.spawn(), /API is not reachable/);
  assert.equal(errorEvents, 0);
  assert.equal(backend.state, 'failed');
});

test('stopping during restart backoff cancels the pending spawn', async (t) => {
  const paths = makePaths(t, 4000);
  const backend = makeBackend(paths);
  const child = { pid: 123 };
  backend.child = child;
  let spawns = 0;
  backend.spawn = async () => { spawns += 1; };

  const exiting = backend.onChildExit(child, 1, null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(backend.state, 'restarting');
  assert.ok(backend.restartTimer);

  await backend.stop();
  assert.equal(await exiting, null);
  assert.equal(spawns, 0);
  assert.equal(backend.restartTimer, null);
  assert.equal(backend.state, 'stopped');
});
