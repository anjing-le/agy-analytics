// Minimal read-only Protobuf wire decoder for Antigravity SQLite conversation blobs.

export function decodeFields(bytes) {
  const data = Buffer.from(bytes || []);
  const result = new Map();
  let offset = 0;

  const readVarint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n && offset < data.length; shift += 7n) {
      const byte = data[offset++];
      value |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return value;
    }
    throw new Error('Invalid protobuf varint');
  };

  while (offset < data.length) {
    const key = Number(readVarint());
    const fieldNumber = key >>> 3;
    const wireType = key & 7;
    if (!fieldNumber) throw new Error('Invalid protobuf field');

    let value;
    if (wireType === 0) {
      value = Number(BigInt.asIntN(64, readVarint()));
    } else if (wireType === 1 || wireType === 2 || wireType === 5) {
      const length = wireType === 2 ? Number(readVarint()) : wireType === 1 ? 8 : 4;
      if (length < 0 || offset + length > data.length) {
        throw new Error('Truncated protobuf payload');
      }
      value = data.subarray(offset, offset + length);
      offset += length;
    } else {
      throw new Error(`Unsupported protobuf wire type: ${wireType}`);
    }

    if (!result.has(fieldNumber)) result.set(fieldNumber, []);
    result.get(fieldNumber).push(value);
  }
  return result;
}

export const firstField = (map, num, fallback = null) => map.get(num)?.[0] ?? fallback;

export const nestedFields = (map, num) => {
  const raw = firstField(map, num);
  if (!raw || typeof raw === 'number') return new Map();
  try {
    return decodeFields(raw);
  } catch {
    return new Map();
  }
};

export const fieldString = (map, num) => {
  const raw = firstField(map, num);
  if (!raw || typeof raw === 'number') return '';
  return Buffer.from(raw).toString('utf8');
};

export function decodeTimestampMs(bytes) {
  if (!bytes || typeof bytes === 'number') return null;
  try {
    const map = decodeFields(bytes);
    const secs = firstField(map, 1, 0);
    const nanos = firstField(map, 2, 0);
    const ms = secs * 1000 + nanos / 1e6;
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  } catch {
    return null;
  }
}
