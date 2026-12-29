/**
 * CSV builder for the daily records on the Reports page — pure functions, no DOM.
 *
 *   recordsCsv(records)  one row per person per day: the rows the totals are
 *                        made of, so any figure can be checked by eye
 *
 * Takes the JSON of GET /api/reports/records unchanged. The per-person totals
 * are downloaded as an Excel workbook instead (see reportXlsx.js).
 */
import { formatBsDate } from './nepaliDate.js';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export const TODAY_NOTE =
  'Today is still in progress: staff who have not punched in yet are pending (not absent), ' +
  'and early departure / overtime for today are counted once the day is over.';

/**
 * One quoted CSV cell. A TEXT value that starts with = + - or @ would be run as
 * a formula by spreadsheet software, and staff names arrive from the terminal
 * and from free-text fields — so such text is prefixed with an apostrophe.
 * Numbers are never touched.
 */
export function csvCell(value) {
  let text = value == null ? '' : String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

/** Rows of cells → CSV text (CRLF, Excel-friendly). An empty row is a blank line. */
export function toCsv(rows) {
  return rows.map((row) => row.map(csvCell).join(',')).join('\r\n');
}

/** Download names carry the exact range: ATT_daily_records_2026-04-14_to_2026-05-14.csv */
export function reportFileName(kind, from, to) {
  return `ATT_${kind}_${from}_to_${to}.csv`;
}

export function employmentLabel(row) {
  return row.partTime || row.employmentType === 'part_time' ? 'Part-time' : 'Full-time';
}

/* ───────────────────────────── daily records (one row per person per day) ───────────────────────────── */

const RESULT_LABELS = {
  present: 'Present',
  absent: 'Absent',
  pending: 'Pending (day in progress)',
  off_day_work: 'Off-day work',
  off: 'Not scheduled',
};

const PUNCTUALITY_LABELS = {
  on_time: 'On time',
  late: 'Late',
  early: 'Early departure',
  late_early: 'Late + early departure',
};

export function dayTypeLabel(row) {
  switch (row.dayType) {
    case 'working': return 'Working day';
    case 'weekly_off': return 'Weekly off';
    case 'holiday': return `Holiday: ${(row.holidayNames || []).join(', ')}`;
    case 'day_off': return 'Day off (school)';
    case 'not_their_day': return 'Not their day';
    default: return '';
  }
}

/** 'HH:MM' of a device timestamp; '(+1)' marks a check-out after midnight. */
export function clockTime(stamp, workDate) {
  if (!stamp) return '';
  const text = String(stamp);
  const time = text.slice(11, 16);
  return text.slice(0, 10) === workDate ? time : `${time} (+1)`;
}

const minutes = (value) => (value == null ? '' : value);

const RECORD_COLUMNS = [
  ['Date (BS)', (row) => formatBsDate(row.date)],
  ['Date (AD)', (row) => row.date],
  ['Day', (row) => WEEKDAYS[row.weekday] || ''],
  ['Full name', (row) => row.fullName],
  ['ZKTeco ID', (row) => row.zkUserId],
  ['Department', (row) => row.department],
  ['Day type', dayTypeLabel],
  ['Result', (row) => RESULT_LABELS[row.result] || row.result],
  ['Punctuality', (row) => PUNCTUALITY_LABELS[row.status] || ''],
  ['Shift', (row) => row.shiftName || ''],
  ['Shift start', (row) => row.shiftStart || ''],
  ['Shift end', (row) => row.shiftEnd || ''],
  ['Check-in', (row) => clockTime(row.checkIn, row.date)],
  ['Check-out', (row) => clockTime(row.checkOut, row.date)],
  ['Punches', (row) => row.punchCount],
  ['Late (minutes)', (row) => minutes(row.lateMinutes)],
  ['Early departure (minutes)', (row) => minutes(row.earlyMinutes)],
  ['Overtime (minutes)', (row) => minutes(row.overtimeMinutes)],
  ['Worked (minutes)', (row) => minutes(row.workMinutes)],
];

export function recordsCsv(records) {
  const { period } = records;
  const rows = [
    ['Daily attendance records', period.bsLabel],
    ['Gregorian period', `${period.from} to ${period.to}`],
    ['Counted up to', period.asOf || 'not started yet'],
    ['Rows', `${records.rows.length} (one per person per day)`],
  ];
  if (period.todayInProgress) rows.push(['Today', TODAY_NOTE]);
  rows.push([]);
  rows.push(RECORD_COLUMNS.map(([label]) => label));
  for (const row of records.rows) rows.push(RECORD_COLUMNS.map(([, read]) => read(row)));
  return toCsv(rows);
}
