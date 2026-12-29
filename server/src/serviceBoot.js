/**
 * Keep a Windows service process alive while another ATT backend owns the home.
 *
 * WinSW restarts a supervised process when it exits non-zero. An instance
 * conflict is not a crash: exiting with code 3 therefore causes a restart loop
 * whenever the desktop backend owns the lock. The service instead waits and
 * retries, then takes over automatically when the other backend shuts down.
 */
async function bootService({
  bootServer,
  options = {},
  retryDelayMs = 5000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  onConflict = (err) => {
    console.log(`[att] another backend owns this ATT home; waiting for it (${err.instance?.url || 'unknown URL'})`);
  },
} = {}) {
  let announced = false;
  for (;;) {
    try {
      return await bootServer(options);
    } catch (err) {
      if (err?.code !== 'INSTANCE_RUNNING') throw err;
      if (!announced) {
        announced = true;
        try { onConflict(err); } catch (_) { /* logging must not stop the service */ }
      }
      await sleep(retryDelayMs);
    }
  }
}

module.exports = { bootService };
