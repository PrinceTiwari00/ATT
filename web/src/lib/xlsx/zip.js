/**
 * A minimal ZIP writer — all an .xlsx needs.
 *
 * An .xlsx is a ZIP of XML parts. Entries are deflated with the browser's own
 * CompressionStream when it exists and stored as they are otherwise (both are
 * ordinary ZIP; Excel reads either). Names are plain ASCII paths, sizes stay far
 * below the 4 GB limit, so no ZIP64 is needed.
 */
const encoder = new TextEncoder();

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let bit = 0; bit < 8; bit += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export const canDeflate = () => typeof CompressionStream === 'function' && typeof Response === 'function';

/**
 * Raw DEFLATE of `bytes`, or null when this browser cannot (old engine, or no
 * 'deflate-raw' support) — the caller then stores the entry as it is.
 */
async function deflateRaw(bytes) {
  try {
    const stream = new CompressionStream('deflate-raw');
    const writer = stream.writable.getWriter();
    // Feed and drain at the same time: awaiting the write first would stall on back-pressure.
    const writing = writer.write(bytes).then(() => writer.close());
    writing.catch(() => {}); // a failure also surfaces through the read below
    const packed = new Uint8Array(await new Response(stream.readable).arrayBuffer());
    await writing;
    return packed;
  } catch {
    return null;
  }
}

/** MS-DOS date and time, the two 16-bit fields a ZIP entry carries (local time, 2-second steps). */
function dosDateTime(date) {
  const year = Math.min(Math.max(date.getFullYear(), 1980), 2107);
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

/**
 * @param {{ name: string, data: string | Uint8Array }[]} files  in the order they are stored
 * @param {{ compress?: boolean, date?: Date }} [options]
 * @returns {Promise<Uint8Array>} the .zip bytes
 */
export async function zip(files, { compress = canDeflate(), date = new Date() } = {}) {
  const stamp = dosDateTime(date);
  const chunks = [];
  const directory = [];
  let offset = 0;

  for (const file of files) {
    const name = encoder.encode(file.name);
    const raw = typeof file.data === 'string' ? encoder.encode(file.data) : file.data;
    const deflated = compress && raw.length > 0 ? await deflateRaw(raw) : null;
    // Keep the deflated copy only when it is really smaller.
    const packed = deflated && deflated.length < raw.length ? deflated : raw;
    const method = packed === raw ? 0 : 8;
    const crc = crc32(raw);

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); // local file header
    local.setUint16(4, 20, true); //          version needed to extract
    local.setUint16(6, 0x0800, true); //      flags: names are UTF-8
    local.setUint16(8, method, true);
    local.setUint16(10, stamp.time, true);
    local.setUint16(12, stamp.date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, packed.length, true);
    local.setUint32(22, raw.length, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, 0, true); //          no extra field
    chunks.push(new Uint8Array(local.buffer), name, packed);

    directory.push({ name, method, crc, packedLength: packed.length, rawLength: raw.length, offset });
    offset += 30 + name.length + packed.length;
  }

  const centralStart = offset;
  for (const entry of directory) {
    const head = new DataView(new ArrayBuffer(46));
    head.setUint32(0, 0x02014b50, true); // central directory header
    head.setUint16(4, 20, true); //         version made by
    head.setUint16(6, 20, true); //         version needed to extract
    head.setUint16(8, 0x0800, true);
    head.setUint16(10, entry.method, true);
    head.setUint16(12, stamp.time, true);
    head.setUint16(14, stamp.date, true);
    head.setUint32(16, entry.crc, true);
    head.setUint32(20, entry.packedLength, true);
    head.setUint32(24, entry.rawLength, true);
    head.setUint16(28, entry.name.length, true);
    // extra length, comment length, disk number, internal and external attributes: all 0
    head.setUint32(42, entry.offset, true);
    chunks.push(new Uint8Array(head.buffer), entry.name);
    offset += 46 + entry.name.length;
  }

  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); // end of central directory
  end.setUint16(8, directory.length, true);
  end.setUint16(10, directory.length, true);
  end.setUint32(12, offset - centralStart, true);
  end.setUint32(16, centralStart, true);
  chunks.push(new Uint8Array(end.buffer));

  const out = new Uint8Array(offset + 22);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}
