import { describe, expect, it } from 'vitest';
import { MAX_MINOR_UNITS, isCurrency, parsePositiveMinorUnits } from '../../src/domain/money.js';
import { decodeCursor, encodeCursor, toPage } from '../../src/lib/cursor.js';
import { canonicalJson, fingerprint } from '../../src/lib/fingerprint.js';
import { uuidv7 } from '../../src/lib/uuidv7.js';

describe('parsePositiveMinorUnits', () => {
  it.each([
    ['1', 1n],
    ['1250', 1250n],
    [MAX_MINOR_UNITS.toString(), MAX_MINOR_UNITS],
  ])('parses %s', (input, expected) => {
    expect(parsePositiveMinorUnits(input)).toBe(expected);
  });

  it.each([
    '0',
    '-1',
    '+1',
    '01',
    '1.5',
    '1e3',
    ' 1',
    '',
    'abc',
    (MAX_MINOR_UNITS + 1n).toString(),
  ])('rejects %j', (input) => {
    expect(parsePositiveMinorUnits(input)).toBeUndefined();
  });
});

describe('isCurrency', () => {
  it('accepts upper-case three-letter codes only', () => {
    expect(isCurrency('EUR')).toBe(true);
    expect(isCurrency('eur')).toBe(false);
    expect(isCurrency('EURO')).toBe(false);
  });
});

describe('uuidv7', () => {
  it('produces RFC 9562 version 7 identifiers', () => {
    expect(uuidv7()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('is strictly increasing within a process, even within one millisecond', () => {
    const now = Date.now() + 10_000;
    const ids = Array.from({ length: 5_000 }, () => uuidv7(now));
    const sorted = [...ids].sort();
    expect(ids).toEqual(sorted);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('stays monotonic when the clock moves backwards', () => {
    const first = uuidv7(Date.now() + 20_000);
    const second = uuidv7(Date.now());
    expect(second > first).toBe(true);
  });
});

describe('cursor', () => {
  it('round-trips an id', () => {
    const id = uuidv7();
    expect(decodeCursor(encodeCursor(id))).toBe(id);
  });

  it.each([
    '',
    'not-base64!',
    Buffer.from('{"id":"x"}').toString('base64url'),
    Buffer.from('[]').toString('base64url'),
  ])('rejects malformed cursor %j', (cursor) => {
    expect(decodeCursor(cursor)).toBeUndefined();
  });

  it('builds pages from limit + 1 rows', () => {
    const rows = ['a', 'b', 'c'];
    expect(
      toPage(
        rows,
        2,
        (r) => r,
        (r) => r.toUpperCase(),
      ),
    ).toEqual({
      data: ['A', 'B'],
      nextCursor: encodeCursor('b'),
    });
    expect(
      toPage(
        rows,
        3,
        (r) => r,
        (r) => r,
      ),
    ).toEqual({ data: rows, nextCursor: null });
  });
});

describe('fingerprint', () => {
  it('ignores object key order', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
    expect(fingerprint({ x: 1, y: 2 })).toBe(fingerprint({ y: 2, x: 1 }));
  });

  it('encodes bigint exactly', () => {
    expect(canonicalJson({ amount: 2n ** 63n - 1n })).toBe('{"amount":"9223372036854775807"}');
  });

  it('distinguishes different payloads', () => {
    expect(fingerprint({ amount: 1n })).not.toBe(fingerprint({ amount: 2n }));
  });
});
