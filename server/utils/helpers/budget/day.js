/**
 * UTC calendar-day helpers for the budget ledger.
 *
 * The budget window is always the UTC day, regardless of the server's local
 * timezone. Keeping the formatting in one place means every reservation,
 * query, and test agrees on what "today" means.
 */

/**
 * Formats a Date (or now) as a UTC `YYYY-MM-DD` day key.
 * @param {Date} [date]
 * @returns {string}
 */
function utcDayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

/**
 * Returns the UTC day key for the given ISO timestamp/Date. Invalid input
 * degrades to "today" rather than throwing, because this is only ever used
 * to label audit rows.
 * @param {Date|string|number|null|undefined} value
 * @returns {string}
 */
function utcDayKeyFrom(value) {
  if (value === null || value === undefined) return utcDayKey();
  const date = value instanceof Date ? value : new Date(value);
  if (isNaN(date.getTime())) return utcDayKey();
  return utcDayKey(date);
}

module.exports = { utcDayKey, utcDayKeyFrom };
