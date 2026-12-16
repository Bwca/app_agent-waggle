import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSessionLimitReset } from '../../server/services/sessionLimitReset.js';

// Tokyo: UTC+9 all year, so these don't depend on the machine's DST rules.
const ZONE = 'Asia/Tokyo';

test('parses a same-day 5-hour limit reset', () => {
  const now = new Date('2026-12-12T03:00:00Z'); // noon in Tokyo
  const reset = parseSessionLimitReset(`You've hit your 5-hour limit · resets 9:10pm (${ZONE})`, now);
  assert.equal(reset.toISOString(), '2026-12-12T12:10:00.000Z');
});

test('rolls a time-only reset that already passed to tomorrow', () => {
  const now = new Date('2026-12-12T13:00:00Z'); // 10pm in Tokyo
  const reset = parseSessionLimitReset(`resets 9:10pm (${ZONE})`, now);
  assert.equal(reset.toISOString(), '2026-12-13T12:10:00.000Z');
});

test('parses a weekly limit reset that names a date', () => {
  const now = new Date('2026-12-14T08:41:39Z');
  const reset = parseSessionLimitReset(`You've hit your weekly limit · resets Dec 15, 8pm (${ZONE})`, now);
  assert.equal(reset.toISOString(), '2026-12-15T11:00:00.000Z');
});

test('a dated reset with minutes and no comma', () => {
  const now = new Date('2026-12-14T08:41:39Z');
  const reset = parseSessionLimitReset(`resets Dec 15 8:30pm (${ZONE})`, now);
  assert.equal(reset.toISOString(), '2026-12-15T11:30:00.000Z');
});

test('a dated reset in early January read in late December is next year', () => {
  const now = new Date('2026-12-30T12:00:00Z');
  const reset = parseSessionLimitReset(`resets Jan 2, 8am (${ZONE})`, now);
  assert.equal(reset.toISOString(), '2027-01-01T23:00:00.000Z');
});

test('a dated reset just behind now stays put instead of moving a year', () => {
  const now = new Date('2026-12-15T11:05:00Z');
  const reset = parseSessionLimitReset(`resets Dec 15, 8pm (${ZONE})`, now);
  assert.equal(reset.toISOString(), '2026-12-15T11:00:00.000Z');
});

test('returns null for an unknown month, a bad zone, or no reset time', () => {
  assert.equal(parseSessionLimitReset(`resets Foo 15, 8pm (${ZONE})`), null);
  assert.equal(parseSessionLimitReset('resets 8pm (Not/AZone)'), null);
  assert.equal(parseSessionLimitReset('process crashed'), null);
});
