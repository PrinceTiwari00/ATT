/**
 * Date-range helpers for the Reports page. Pure functions on 'YYYY-MM-DD' keys
 * (Gregorian, as the API speaks); the page shows them in BS with AD alongside.
 *
 * Day arithmetic goes through local calendar components — never `+ 24h` and
 * never `toISOString()` — so it is right across DST changes and east of UTC
 * (see server/src/lib/localDate.js for the same rule on the server).
 */
import { MAX_BS_YEAR, MIN_BS_YEAR, adToBsParts, bsMonthRange } from './nepaliDate.js';

/** The longest range the report API serves (the longest BS year has 366 days). */
export const MAX_REPORT_DAYS = 366;

const pad = (n) => String(n).padStart(2, '0');
const parse = (iso) => {
  const [year, month, day] = iso.split('-').map(Number);
  return new Date(year, month - 1, day);
};
const format = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

export function addDaysIso(iso, days) {
  const date = parse(iso);
  date.setDate(date.getDate() + days);
  return format(date);
}

/** Inclusive number of calendar days from → to (1 when they are the same day). */
export function daysInRange(from, to) {
  const a = parse(from);
  const b = parse(to);
  const utc = (date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  return Math.round((utc(b) - utc(a)) / 864e5) + 1;
}

/** Why a From/To pair cannot be reported, or null when it can. */
export function rangeProblem(from, to) {
  if (!adToBsParts(from) || !adToBsParts(to)) {
    return `Choose dates between ${MIN_BS_YEAR} and ${MAX_BS_YEAR} BS.`;
  }
  if (to < from) return 'The end date is before the start date.';
  if (daysInRange(from, to) > MAX_REPORT_DAYS) {
    return `Choose a range of ${MAX_REPORT_DAYS} days or fewer (about one BS year).`;
  }
  return null;
}

/** Whole BS month → { from, to }. */
export function monthRange(year, month) {
  const { from, to } = bsMonthRange(year, month);
  return { from, to };
}

/** The BS month that contains `todayIso`, in full (days still to come included). */
export function currentMonthRange(todayIso) {
  const bs = adToBsParts(todayIso);
  return bs ? monthRange(bs.year, bs.month) : null;
}

export function previousMonthRange(todayIso) {
  const bs = adToBsParts(todayIso);
  if (!bs) return null;
  const year = bs.month === 1 ? bs.year - 1 : bs.year;
  const month = bs.month === 1 ? 12 : bs.month - 1;
  return year < MIN_BS_YEAR ? null : monthRange(year, month);
}

/** The last `days` days ending today (today included). */
export function lastDaysRange(days, todayIso) {
  return { from: addDaysIso(todayIso, -(days - 1)), to: todayIso };
}

/** Change the start date, dragging the end along when it would fall before it. */
export function withFrom(range, from) {
  return { from, to: range.to < from ? from : range.to };
}

/** Change the end date, dragging the start along when it would fall after it. */
export function withTo(range, to) {
  return { from: range.from > to ? to : range.from, to };
}

export const sameRange = (a, b) => Boolean(a && b) && a.from === b.from && a.to === b.to;
