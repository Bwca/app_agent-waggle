/**
 * @fileoverview Unit tests for server/public/scheduleRepeat.js, the rules a
 * recurring scheduled message moves on by after each firing. Dates are built
 * from local wall-clock parts, the same frame the module steps in, so these
 * hold in any time zone the tests run in.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { isScheduleRepeat, alignToRepeat, nextOccurrence } from '../../server/public/scheduleRepeat.js';

/** Local time, months 1-based for readability. 2026-12-11 is a Friday. */
const at = (y, mo, d, h = 7, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();

describe('isScheduleRepeat', () => {
  test('accepts the supported repeats only', () => {
    for (const repeat of ['daily', 'weekdays', 'weekly']) assert.equal(isScheduleRepeat(repeat), true);
    for (const value of [null, undefined, '', 'never', 'hourly', 'DAILY', 1]) assert.equal(isScheduleRepeat(value), false);
  });
});

describe('alignToRepeat', () => {
  test('moves a weekend start of a weekdays message to Monday, same time', () => {
    assert.equal(alignToRepeat(at(2026, 12, 12), 'weekdays'), at(2026, 12, 14));
    assert.equal(alignToRepeat(at(2026, 12, 13, 9, 30), 'weekdays'), at(2026, 12, 14, 9, 30));
  });

  test('leaves everything else unchanged', () => {
    assert.equal(alignToRepeat(at(2026, 12, 11), 'weekdays'), at(2026, 12, 11));
    assert.equal(alignToRepeat(at(2026, 12, 12), 'daily'), at(2026, 12, 12));
    assert.equal(alignToRepeat(at(2026, 12, 12), null), at(2026, 12, 12));
  });
});

describe('nextOccurrence', () => {
  test('daily moves on one day, keeping the time of day', () => {
    assert.equal(nextOccurrence(at(2026, 12, 10), 'daily', at(2026, 12, 10)), at(2026, 12, 11));
    assert.equal(nextOccurrence(at(2026, 12, 31), 'daily', at(2026, 12, 31)), at(2027, 1, 1));
  });

  test('weekly moves on seven days', () => {
    assert.equal(nextOccurrence(at(2026, 12, 10), 'weekly', at(2026, 12, 10)), at(2026, 12, 17));
  });

  test('weekdays skips from Friday to Monday', () => {
    assert.equal(nextOccurrence(at(2026, 12, 11), 'weekdays', at(2026, 12, 11)), at(2026, 12, 14));
    assert.equal(nextOccurrence(at(2026, 12, 14), 'weekdays', at(2026, 12, 14)), at(2026, 12, 15));
  });

  test('skips occurrences missed while the server was off', () => {
    assert.equal(nextOccurrence(at(2026, 12, 1), 'daily', at(2026, 12, 10, 15)), at(2026, 12, 11));
    assert.equal(nextOccurrence(at(2026, 12, 1), 'weekly', at(2026, 12, 10, 15)), at(2026, 12, 15));
  });

  test('keeps the wall-clock time across a month with a daylight-saving change', () => {
    // Whether or not the local zone has DST, 30 daily steps land on 7:00.
    let ms = at(2026, 3, 1);
    for (let i = 0; i < 30; i += 1) ms = nextOccurrence(ms, 'daily', ms);
    assert.equal(ms, at(2026, 3, 31));
    assert.equal(new Date(ms).getHours(), 7);
  });
});
