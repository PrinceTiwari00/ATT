/**
 * Test support: read an .xlsx the way another program would, without using any
 * of the code that wrote it.
 *
 *   readZip(bytes)          end record → central directory → every entry, CRC-checked
 *   assertWellFormed(xml)   balanced tags, escaped text, one root, no control characters
 *   cellsOf(sheetXml)       { A1: { style, type, value, formula } }
 */
import assert from 'node:assert/strict';
import zlib from 'node:zlib';

export function readZip(bytes) {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  const end = buf.length - 22; // no archive comment is ever written
  assert.equal(buf.readUInt32LE(end), 0x06054b50, 'end-of-central-directory record is the last 22 bytes');
  const count = buf.readUInt16LE(end + 10);
  assert.equal(buf.readUInt16LE(end + 8), count, 'entries on this disk = entries in total');
  const directorySize = buf.readUInt32LE(end + 12);
  let at = buf.readUInt32LE(end + 16);
  assert.equal(at + directorySize, end, 'the central directory ends where the end record begins');

  const files = new Map();
  const methods = new Map();
  for (let i = 0; i < count; i += 1) {
    assert.equal(buf.readUInt32LE(at), 0x02014b50, `central directory header #${i}`);
    const flags = buf.readUInt16LE(at + 8);
    const method = buf.readUInt16LE(at + 10);
    const crc = buf.readUInt32LE(at + 16);
    const packedSize = buf.readUInt32LE(at + 20);
    const size = buf.readUInt32LE(at + 24);
    const nameLength = buf.readUInt16LE(at + 28);
    const extraLength = buf.readUInt16LE(at + 30);
    const commentLength = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLength);
    assert.equal(flags & 0x0800, 0x0800, `${name}: names flagged as UTF-8`);

    assert.equal(buf.readUInt32LE(local), 0x04034b50, `${name}: local header`);
    assert.equal(buf.toString('utf8', local + 30, local + 30 + buf.readUInt16LE(local + 26)), name, `${name}: same name in both headers`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const stored = buf.subarray(start, start + packedSize);
    assert.ok([0, 8].includes(method), `${name}: method ${method} is stored or deflate`);
    const content = method === 0 ? Buffer.from(stored) : zlib.inflateRawSync(stored);
    assert.equal(content.length, size, `${name}: uncompressed size`);
    if (typeof zlib.crc32 === 'function') assert.equal(zlib.crc32(content), crc, `${name}: CRC-32`);

    assert.ok(!files.has(name), `${name}: listed once`);
    files.set(name, content);
    methods.set(name, method);
    at += 46 + nameLength + extraLength + commentLength;
  }
  return { files, methods, names: [...files.keys()], text: (name) => files.get(name).toString('utf8') };
}

const TAG = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+="[^"<]*")*)\s*(\/?)>/g;

export function assertWellFormed(xml, label = 'xml') {
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'), `${label}: XML declaration`);
  const body = xml.slice(xml.indexOf('?>') + 2).trim();
  assert.ok(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/.test(body), `${label}: no characters XML forbids`);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(body), `${label}: no lone surrogate`);

  const stack = [];
  let roots = 0;
  let seenTags = 0;
  let last = 0;
  for (const match of body.matchAll(TAG)) {
    const [whole, closing, name, , selfClosing] = match;
    const text = body.slice(last, match.index);
    assert.ok(!/[<>]|&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(text), `${label}: text "${text.slice(0, 40)}" is escaped`);
    assert.ok(stack.length > 0 || text.trim() === '', `${label}: nothing outside the root element`);
    last = match.index + whole.length;
    seenTags += 1;
    if (closing) {
      assert.equal(stack.pop(), name, `${label}: </${name}> closes the element that is open`);
    } else {
      if (!stack.length) roots += 1;
      if (!selfClosing) stack.push(name);
    }
  }
  assert.equal(stack.length, 0, `${label}: every element is closed (open: ${stack.join(' > ')})`);
  assert.equal(roots, 1, `${label}: exactly one root element`);
  assert.equal(body.slice(last).trim(), '', `${label}: nothing after the root`);
  assert.equal((body.match(/</g) || []).length, seenTags, `${label}: every "<" starts a well-formed tag`);
  // attribute values: only entities, no raw ampersands
  for (const [, value] of body.matchAll(/="([^"]*)"/g)) {
    assert.ok(!/&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(value), `${label}: attribute value "${value.slice(0, 40)}" is escaped`);
  }
}

const unescapeXml = (text) => text
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** Shared strings in order, unescaped. */
export function sharedStrings(sstXml) {
  return [...sstXml.matchAll(/<si><t[^>]*>([\s\S]*?)<\/t><\/si>/g)].map((m) => unescapeXml(m[1]));
}

/** Every cell of a worksheet, keyed by reference. Text cells are resolved through `strings`. */
export function cellsOf(sheetXml, strings = []) {
  const cells = {};
  for (const m of sheetXml.matchAll(/<c r="([A-Z]+\d+)"((?:\s+[a-z]+="[^"]*")*)\s*(?:\/>|>([\s\S]*?)<\/c>)/g)) {
    const attrs = Object.fromEntries([...m[2].matchAll(/([a-z]+)="([^"]*)"/g)].map((a) => [a[1], a[2]]));
    const inner = m[3] || '';
    const formula = /<f>([\s\S]*?)<\/f>/.exec(inner)?.[1];
    const raw = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
    let value = raw === undefined ? undefined : unescapeXml(raw);
    if (attrs.t === 's') value = strings[Number(raw)];
    else if (attrs.t === undefined && raw !== undefined) value = Number(raw);
    cells[m[1]] = {
      style: Number(attrs.s || 0), type: attrs.t || (raw === undefined ? 'blank' : 'n'), value, formula: formula && unescapeXml(formula),
    };
  }
  return cells;
}
