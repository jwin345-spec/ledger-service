import { randomBytes, randomInt } from 'node:crypto';

const MAX_SEQUENCE = 0xfff;

let lastTimestamp = 0;
let sequence = 0;

/**
 * Generates an RFC 9562 UUIDv7: a 48-bit Unix millisecond timestamp followed
 * by a 12-bit monotonic counter and 62 random bits.
 *
 * Time-ordered identifiers keep B-tree inserts append-mostly and give us a
 * stable sort key for cursor pagination without a separate sequence column.
 * Within a single process ids are strictly increasing, even when several are
 * generated in the same millisecond or the wall clock steps backwards.
 */
export function uuidv7(now: number = Date.now()): string {
  if (now > lastTimestamp) {
    lastTimestamp = now;
    // Start somewhere in the lower half so there is headroom for increments.
    sequence = randomInt(0, MAX_SEQUENCE >> 1);
  } else {
    sequence += 1;
    if (sequence > MAX_SEQUENCE) {
      lastTimestamp += 1;
      sequence = 0;
    }
  }

  const bytes = randomBytes(16);
  const ts = BigInt(lastTimestamp);
  for (let i = 0; i < 6; i++) {
    bytes[i] = Number((ts >> BigInt(8 * (5 - i))) & 0xffn);
  }
  bytes[6] = 0x70 | (sequence >> 8);
  bytes[7] = sequence & 0xff;
  bytes[8] = 0x80 | ((bytes[8] as number) & 0x3f);

  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
