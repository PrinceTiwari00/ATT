const test = require('node:test');
const assert = require('node:assert/strict');

const ZKLibTCP = require('node-zklib/zklibtcp');
const ZKLibUDP = require('node-zklib/zklibudp');

test('TCP and UDP receive failures reject once without a null subarray rejection', async (t) => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  for (const [name, Type] of [['TCP', ZKLibTCP], ['UDP', ZKLibUDP]]) {
    const client = new Type('127.0.0.1', 4370, 20, 0);
    const failure = new Error(`${name} receive failed`);
    client.requestData = async () => { throw failure; };

    await assert.rejects(
      () => client.readWithBuffer(Buffer.alloc(8)),
      (err) => {
        assert.equal(err, failure, `${name} must preserve the original receive error`);
        return true;
      }
    );
  }

  // The vulnerable async Promise executor throws on a later microtask. Give
  // Node a chance to emit unhandledRejection before asserting that it is gone.
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(unhandled, []);
});
