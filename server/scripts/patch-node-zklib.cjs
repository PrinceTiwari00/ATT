#!/usr/bin/env node
/**
 * node-zklib 1.3.0 has two fatal receive-error paths. Its async Promise
 * executors catch a requestData() failure, reject the outer promise, and then
 * continue into reply.subarray(...) while reply is still null. The resulting
 * unhandled rejection can terminate the Windows service.
 *
 * Keep the upstream package unchanged in git and apply the two-line fix after
 * every npm install. The exact source anchors make an unexpected library
 * version fail the install instead of silently shipping the vulnerable code.
 */
const fs = require('node:fs');
const path = require('node:path');

const libraryDir = path.resolve(__dirname, '..', 'node_modules', 'node-zklib');
const targets = [
  { file: 'zklibtcp.js', decoder: 'decodeTCPHeader', headerBytes: 16 },
  { file: 'zklibudp.js', decoder: 'decodeUDPHeader', headerBytes: 8 },
];

let patched = 0;
for (const target of targets) {
  const file = path.join(libraryDir, target.file);
  const source = fs.readFileSync(file, 'utf8');
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const before = [
    '      } catch (err) {',
    '        reject(err)',
    '      }',
    '',
    `      const header = ${target.decoder}(reply.subarray(0, ${target.headerBytes}))`,
  ].join(eol);
  const after = before.replace('        reject(err)', '        return reject(err)');

  if (source.includes(after)) continue;
  if (!source.includes(before)) {
    throw new Error(
      `Cannot apply the node-zklib receive-error patch to ${target.file}. ` +
        'The installed dependency does not match the expected 1.3.0 source.'
    );
  }
  fs.writeFileSync(file, source.replace(before, after), 'utf8');
  patched += 1;
  console.log(`[zklib] patched ${target.file}: stop after receive error`);
}

if (patched === 0) console.log('[zklib] receive-error patch already applied');
