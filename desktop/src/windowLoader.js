/**
 * Validate and load the Electron renderer URL.
 *
 * Keeping this small helper separate makes the startup failure behavior
 * testable without launching Electron. In particular, callers must await this
 * function: an unhandled loadURL() rejection otherwise leaves a hidden or
 * blank window behind.
 */
function parseWindowUrl(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('The backend did not provide an ATT interface URL.');
  }

  let parsed;
  try {
    parsed = new URL(value);
  } catch (_) {
    throw new Error(`Invalid ATT interface URL: ${value}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported ATT interface URL protocol: ${parsed.protocol}`);
  }
  return parsed.toString();
}

async function loadWindow(window, value) {
  const url = parseWindowUrl(value);
  try {
    await window.loadURL(url);
  } catch (err) {
    const error = new Error(`Could not load the ATT interface at ${url}: ${err.message}`);
    error.cause = err;
    throw error;
  }
  return window;
}

module.exports = { parseWindowUrl, loadWindow };
