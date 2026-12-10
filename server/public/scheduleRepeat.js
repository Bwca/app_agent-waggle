/**
 * @fileoverview How a recurring scheduled message repeats, imported
 * unmodified by both the browser (server/public/) and the server, same
 * pattern as autocompact.js, so the schedule modal offers exactly what the
 * server accepts.
 *
 * A recurring message keeps one row whose sendAt is always its next
 * occurrence; each time it fires, services/scheduler.js moves sendAt on with
 * nextOccurrence and re-arms it. Steps are taken in local wall-clock time
 * (Date#setDate), so "7:00 every day" stays 7:00 across a daylight-saving
 * change instead of drifting by an hour. Local means the server's time
 * zone, which is the browser's too: the app only listens on 127.0.0.1.
 */

/** Every repeat the app supports, in the order the modal lists them. */
export const SCHEDULE_REPEATS = ['daily', 'weekdays', 'weekly'];

/**
 * True for a supported repeat value. A one-off message has none (null).
 * @param {unknown} value
 * @returns {value is 'daily' | 'weekdays' | 'weekly'}
 */
export function isScheduleRepeat(value) {
  return typeof value === 'string' && SCHEDULE_REPEATS.includes(value);
}

/**
 * @param {Date} date
 * @returns {boolean}
 */
function isWeekend(date) {
  const day = date.getDay();
  return day === 0 || day === 6;
}

/**
 * The first time a message with this repeat may actually fire at or after
 * `ms`: unchanged, except that a "weekdays" message picked for a Saturday or
 * Sunday moves on to Monday at the same time of day.
 * @param {number} ms
 * @param {string | null | undefined} repeat
 * @returns {number}
 */
export function alignToRepeat(ms, repeat) {
  if (repeat !== 'weekdays') return ms;
  const date = new Date(ms);
  while (isWeekend(date)) date.setDate(date.getDate() + 1);
  return date.getTime();
}

/**
 * The next occurrence of a recurring message after `afterMs`, stepping from
 * its current one (`sendAtMs`) so the time of day is kept. Occurrences
 * missed in between (the server was off for a few days) are skipped, not
 * owed.
 * @param {number} sendAtMs
 * @param {'daily' | 'weekdays' | 'weekly'} repeat
 * @param {number} afterMs
 * @returns {number}
 */
export function nextOccurrence(sendAtMs, repeat, afterMs) {
  const step = repeat === 'weekly' ? 7 : 1;
  const date = new Date(sendAtMs);
  do {
    date.setDate(date.getDate() + step);
  } while (date.getTime() <= afterMs || (repeat === 'weekdays' && isWeekend(date)));
  return date.getTime();
}
