// The one stored form of `datetime`: UTC, `YYYY-MM-DDTHH:mm:ss.sssZ`, what
// `Date.prototype.toISOString()` gives. In that form the order of the text is
// the order in time, so SQL and rules compare it correctly.
//
// Example:
//   toUtc("2024-05-01T12:30+02:00"); // "2024-05-01T10:30:00.000Z"
//   toUtc("2024-05-01");             // null: no time, no zone

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;
// The right shape, whatever the numbers in it.
const SHAPED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
// Seconds stop at 59: a leap second has no `Date`.
const ZONED =
  /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.(\d+))?)?(?:Z|([+-])([01]\d|2[0-3]):?([0-5]\d))$/;

/**
 * The stored form of a `Date` or an ISO 8601 date-time with a zone, or `null`
 * for anything else. Digits past milliseconds are dropped.
 */
export function toUtc(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : fourDigitYear(value);
  const match = typeof value === "string" ? ZONED.exec(value) : null;
  if (!match) return null;
  const [, year, month, day, hour, minute, second = "0", fraction = "", sign, zoneHour = "0", zoneMinute = "0"] = match;
  const date = new Date(0);
  date.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  // Reject days the month does not have; `Date` would roll them over.
  if (date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)) return null;
  const offset = (sign === "-" ? -1 : 1) * (Number(zoneHour) * 60 + Number(zoneMinute));
  date.setUTCHours(Number(hour), Number(minute) - offset, Number(second), Number(fraction.slice(0, 3).padEnd(3, "0")));
  return fourDigitYear(date);
}

/** A year outside 0000 to 9999 is written with a sign, which would not sort. */
function fourDigitYear(date: Date): string | null {
  const text = date.toISOString();
  return text.length === 24 ? text : null;
}

/** Why `value` is not a datetime, in words that say what to send, or `null`. */
export function datetimeProblem(value: unknown): string | null {
  if (toUtc(value) !== null) return null;
  if (typeof value === "string" && DATE.test(value)) {
    return "is a date with no time or zone: send a date and time, such as 2024-05-01T00:00:00Z";
  }
  if (typeof value === "string" && TIME.test(value)) {
    return "has no zone: add Z or an offset, such as 2024-05-01T10:30:00+02:00";
  }
  if (typeof value === "string" && SHAPED.test(value)) {
    return "is not a date and time that exists, or is outside the years 0000 to 9999 in UTC";
  }
  const got = value === null ? "null" : typeof value;
  return `expected datetime (ISO 8601 with a zone, such as 2024-05-01T10:30:00Z), got ${got}`;
}
