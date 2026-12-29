const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  acquireInstance,
  findLiveInstance,
  updateInstance,
  releaseInstance,
  healthIdentityStatus,
  processMatchesRecord,
} = require('../src/services/instance');
const { bootService } = require('../src/serviceBoot');

function tempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'att-instance-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'runtime.json');
}

function record(overrides = {}) {
  return {
    pid: 1256,
    port: 4000,
    url: 'http://127.0.0.1:4000',
    mode: 'service',
    version: '1.0.1',
    startedAt: '2026-12-27T07:46:55.979Z',
    instanceId: 'old-instance',
    processStartedAt: '2026-12-27T07:46:55.000Z',
    ...overrides,
  };
}

function healthy(overrides = {}) {
  return {
    ok: true,
    ts: Date.now(),
    version: '1.0.1',
    packaged: true,
    mode: 'real',
    ...overrides,
  };
}

test('a dead recorded PID is stale without trusting the URL', async (t) => {
  const file = tempFile(t);
  fs.writeFileSync(file, JSON.stringify(record()));
  const result = await findLiveInstance(file, {
    isPidAlive: () => false,
    httpGet: async () => { throw new Error('must not probe a dead PID'); },
  });
  assert.equal(result.stale, true);
  assert.equal(result.reason, 'pid not running');
});

test('health identity mismatch is not accepted as the recorded instance', async (t) => {
  const file = tempFile(t);
  fs.writeFileSync(file, JSON.stringify(record()));
  const result = await findLiveInstance(file, {
    isPidAlive: () => true,
    getProcessDetails: async () => null,
    httpGet: async () => ({
      ok: true,
      status: 200,
      body: JSON.stringify(healthy({ pid: 8752, instanceId: 'another-instance' })),
      data: healthy({ pid: 8752, instanceId: 'another-instance' }),
    }),
  });
  assert.equal(result.stale, false);
  assert.equal(result.reason, 'instance identity mismatch');
});

test('a reused PID with no healthy API is recovered as stale', async (t) => {
  const file = tempFile(t);
  fs.writeFileSync(file, JSON.stringify(record()));
  const deps = {
    isPidAlive: () => true,
    getProcessDetails: async () => ({ name: 'svchost.exe', executablePath: 'C:\\Windows\\System32\\svchost.exe', createdAt: '2026-12-29T06:00:00.000Z' }),
    httpGet: async () => ({ ok: false, status: 0, body: '', data: null, error: 'ECONNREFUSED' }),
  };
  const result = await findLiveInstance(file, deps);
  assert.equal(result.stale, true);
  assert.equal(result.reason, 'process identity mismatch');

  const acquired = await acquireInstance({ port: 4000, url: 'http://127.0.0.1:4000', file, deps });
  assert.equal(acquired.pid, process.pid);
  assert.ok(acquired.instanceId);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, process.pid);
});

test('matching health identity avoids a legacy process probe', async (t) => {
  const file = tempFile(t);
  const info = record({ pid: process.pid, instanceId: 'current-instance' });
  fs.writeFileSync(file, JSON.stringify(info));
  const result = await findLiveInstance(file, {
    isPidAlive: () => true,
    getProcessDetails: async () => { throw new Error('must not probe when health identity matches'); },
    httpGet: async () => ({
      ok: true,
      status: 200,
      body: JSON.stringify(healthy({ pid: process.pid, instanceId: 'current-instance' })),
      data: healthy({ pid: process.pid, instanceId: 'current-instance' }),
    }),
  });
  assert.equal(result.stale, false);
  assert.equal(result.reachable, true);
});

test('process identity rejects a reused non-ATT PID', () => {
  assert.equal(processMatchesRecord(record(), {
    name: 'svchost.exe',
    executablePath: 'C:\\Windows\\System32\\svchost.exe',
    createdAt: '2026-12-29T06:00:00.000Z',
  }), false);
  assert.equal(healthIdentityStatus(record(), healthy({ pid: 8752 })), 'mismatch');
  assert.equal(healthIdentityStatus(record(), healthy({ pid: 1256 })), 'legacy');
});

test('PID-only health still checks for a reused process', async (t) => {
  const file = tempFile(t);
  fs.writeFileSync(file, JSON.stringify(record({ pid: process.pid })));
  let probed = false;
  const result = await findLiveInstance(file, {
    isPidAlive: () => true,
    getProcessDetails: async () => {
      probed = true;
      return { name: 'svchost.exe', executablePath: 'C:\\Windows\\System32\\svchost.exe', createdAt: '' };
    },
    httpGet: async () => ({
      ok: true,
      status: 200,
      body: JSON.stringify(healthy({ pid: process.pid })),
      data: healthy({ pid: process.pid }),
    }),
  });
  assert.equal(probed, true);
  assert.equal(result.reason, 'process identity mismatch');
  assert.equal(result.reachable, true);
});

test('a starting reservation publishes the bound URL only for its owner', async (t) => {
  const file = tempFile(t);
  const deps = {
    isPidAlive: () => true,
    getProcessDetails: async () => null,
    httpGet: async () => ({ ok: false, status: 0, body: '', data: null }),
  };
  const reservation = await acquireInstance({ port: 0, url: '', starting: true, file, deps });
  assert.equal(reservation.starting, true);
  assert.equal((await findLiveInstance(file, deps)).starting, true);

  const published = updateInstance({ port: 4321, url: 'http://127.0.0.1:4321', mode: 'service' }, file);
  assert.equal(published.starting, false);
  assert.equal(published.url, 'http://127.0.0.1:4321');
  assert.equal(updateInstance({ port: 4322, url: 'http://127.0.0.1:4322' }, file), null);

  const live = await findLiveInstance(file, {
    ...deps,
    httpGet: async () => ({
      ok: true,
      status: 200,
      body: JSON.stringify(healthy({ pid: process.pid, instanceId: published.instanceId })),
      data: healthy({ pid: process.pid, instanceId: published.instanceId }),
    }),
  });
  assert.equal(live.reachable, true);
  assert.equal(releaseInstance(file), true);
  assert.equal(fs.existsSync(file), false);
});

test('simultaneous acquisition has exactly one winner', async (t) => {
  const file = tempFile(t);
  const deps = {
    isPidAlive: () => true,
    getProcessDetails: async () => null,
    httpGet: async () => ({ ok: false, status: 0, body: '', data: null, error: 'not ready' }),
  };
  const attempts = await Promise.allSettled(
    Array.from({ length: 12 }, (_, index) => acquireInstance({
      port: 4000 + index,
      url: `http://127.0.0.1:${4000 + index}`,
      file,
      deps,
    }))
  );
  const winners = attempts.filter((result) => result.status === 'fulfilled');
  const losers = attempts.filter((result) => result.status === 'rejected');
  assert.equal(winners.length, 1);
  assert.ok(losers.length > 0);
  assert.ok(losers.every((result) => result.reason.code === 'INSTANCE_RUNNING'));
});

test('service conflict waits and retries instead of exiting', async () => {
  let calls = 0;
  let conflicts = 0;
  const conflict = Object.assign(new Error('another backend'), {
    code: 'INSTANCE_RUNNING',
    instance: { url: 'http://127.0.0.1:4000' },
  });
  const result = await bootService({
    bootServer: async () => {
      calls += 1;
      if (calls < 3) throw conflict;
      return { url: 'http://127.0.0.1:4000' };
    },
    sleep: async () => {},
    onConflict: () => { conflicts += 1; },
  });
  assert.equal(result.url, 'http://127.0.0.1:4000');
  assert.equal(calls, 3);
  assert.equal(conflicts, 1);
});

test('service retry does not hide unrelated startup failures', async () => {
  const failure = new Error('database failed');
  await assert.rejects(() => bootService({
    bootServer: async () => { throw failure; },
    sleep: async () => {},
  }), /database failed/);
});
