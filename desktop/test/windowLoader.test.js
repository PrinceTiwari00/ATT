const test = require('node:test');
const assert = require('node:assert/strict');

const { parseWindowUrl, loadWindow } = require('../src/windowLoader');

test('window URLs must be non-empty HTTP(S) URLs', () => {
  assert.equal(parseWindowUrl('http://127.0.0.1:4000'), 'http://127.0.0.1:4000/');
  assert.throws(() => parseWindowUrl(''), /did not provide/);
  assert.throws(() => parseWindowUrl('not a url'), /Invalid ATT interface URL/);
  assert.throws(() => parseWindowUrl('file:///tmp/index.html'), /Unsupported ATT interface URL protocol/);
});

test('loadWindow awaits the renderer load', async () => {
  let finish;
  let loadedUrl;
  const window = {
    loadURL(url) {
      loadedUrl = url;
      return new Promise((resolve) => { finish = resolve; });
    },
  };
  const loading = loadWindow(window, 'http://127.0.0.1:4000');
  assert.equal(loadedUrl, 'http://127.0.0.1:4000/');
  let settled = false;
  loading.then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  finish();
  assert.equal(await loading, window);
});

test('loadWindow reports connection failures to the startup error handler', async () => {
  const window = {
    async loadURL() {
      throw new Error('ERR_CONNECTION_REFUSED');
    },
  };
  await assert.rejects(
    () => loadWindow(window, 'http://127.0.0.1:4000'),
    /Could not load the ATT interface.*ERR_CONNECTION_REFUSED/,
  );
});
