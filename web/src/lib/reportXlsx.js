/**
 * The attendance report as an Excel workbook.
 *
 *   sheet "Attendance"  the school's own layout — the three title lines, one
 *                       bordered table with only the columns they keep (S.N.,
 *                       Full name and ten counts), one row per person, A–Z
 *   sheet "Charts"      school totals and three charts drawn from that table
 *
 * Takes the JSON of GET /api/reports/monthly unchanged. Pure functions: no DOM,
 * no network. The generic .xlsx machinery is in ./xlsx/.
 */
import { barChartXml, doughnutChartXml } from './xlsx/chartXml.js';
import { Workbook } from './xlsx/workbook.js';
import { cellRef, rangeRef, sheetRef } from './xlsx/xml.js';

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const ATTENDANCE_SHEET = 'Attendance';
export const CHARTS_SHEET = 'Charts';
/** What row 1 says until the school's name is set in Settings. */
export const FALLBACK_TITLE = 'Attendance report';

/** Download names carry the exact range: ATT_attendance_2026-12-16_to_2027-01-14.xlsx */
export function xlsxFileName(from, to) {
  return `ATT_attendance_${from}_to_${to}.xlsx`;
}

/** Row 1–3 are the title lines, row 4 the column headings, the people start on row 5. */
const HEADER_ROW = 4;
const FIRST_ROW = 5;

/**
 * The table, left to right. `key` is the field of a staff row in the report;
 * widths are in characters. "Elapsed workdays" is each person's own count
 * (present + absent), so staff with fewer scheduled days show fewer.
 */
export const COLUMNS = [
  { header: 'S.N.', width: 8.43 },
  { header: 'Full name', width: 18 },
  { header: 'Elapsed workdays', key: 'workingDays', width: 10 },
  { header: 'Present days', key: 'presentDays', width: 9.5 },
  { header: 'Absent days', key: 'absentDays', width: 9 },
  { header: 'Late arrival days', key: 'lateDays', width: 11.5 },
  { header: 'Late time (minutes)', key: 'lateMinutes', width: 10.5 },
  { header: 'Early departure days', key: 'earlyDepartureDays', width: 11 },
  { header: 'Early departure time (minutes)', key: 'earlyMinutes', width: 15 },
  { header: 'Overtime days', key: 'overtimeDays', width: 10 },
  { header: 'Overtime (minutes)', key: 'overtimeMinutes', width: 10 },
  { header: 'Off days punch', key: 'nonWorkingDayPunches', width: 9 },
];
const LAST_COLUMN = COLUMNS.length;
const columnOf = (key) => COLUMNS.findIndex((column) => column.key === key) + 1;

/** Colours that stay apart for colour-blind readers: blue / orange, purple / teal. */
const COLORS = { present: '2F80C8', absent: 'E8743B', late: '8E5BC4', early: '2CA6A4' };

const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

const count = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

/** Alphabetical by full name, as the sheet is read; people with the same name keep the report's order. */
export function sortedStaff(staff) {
  return staff
    .map((person, index) => ({ person, index }))
    .sort((a, b) => collator.compare(oneLine(a.person.fullName), oneLine(b.person.fullName)) || a.index - b.index)
    .map(({ person }) => person);
}

/** Line 1: the school; until its name is set, a plain title rather than an empty row. */
export function sheetTitle(report) {
  return oneLine(report.school?.name) || FALLBACK_TITLE;
}

/** Line 2: "Monthly attendance - Poush" for a whole BS month, else the range in BS. */
export function sheetSubtitle(period = {}) {
  if (period.kind === 'month' && period.bsMonthName) return `Monthly attendance - ${period.bsMonthName}`;
  const label = period.bsLabel || (period.from && period.to ? `${period.from} to ${period.to}` : '');
  return label ? `Attendance - ${label}` : 'Attendance';
}

/** The exact dates behind the title, for the Charts sheet. */
export function periodNote(period = {}) {
  const parts = [];
  if (period.bsLabel) parts.push(period.bsLabel);
  if (period.from && period.to) parts.push(`${period.from} to ${period.to}`);
  parts.push(period.asOf ? `counted up to ${period.asOf}` : 'not started yet');
  return parts.join(' · ') + (period.todayInProgress ? ' (today is still in progress)' : '');
}

/** A scale step that gives whole-day tick marks (null: let Excel decide for big numbers). */
export function niceUnit(max) {
  if (!(max > 0) || max <= 10) return 1;
  if (max <= 20) return 2;
  if (max <= 50) return 5;
  if (max <= 100) return 10;
  if (max <= 200) return 20;
  return null;
}

/** Height in pixels of a per-person bar chart, and how its names are shown. */
export function barChartSize(people) {
  const BAND = 22; // pixels per person: a 10 pt name plus air
  const FRAME = 120; // title, legend and the value axis
  const MAX_HEIGHT = 1500;
  const MIN_HEIGHT = 360;
  const height = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, FRAME + BAND * people));
  const band = people ? (height - FRAME) / people : BAND;
  return {
    height,
    // Every name while each still gets a readable line, else leave the choice to Excel.
    labelEvery: band >= 14 ? 1 : null,
    labelSize: band >= 18 ? 1000 : 900,
  };
}

const nameWidth = (staff) => {
  const longest = staff.reduce((most, person) => Math.max(most, [...oneLine(person.fullName)].length), 0);
  // ~1.25 digit-widths per letter covers even an ALL-CAPS name; the cap keeps a pasted paragraph from eating the page
  return Math.min(48, Math.max(COLUMNS[1].width, Math.ceil(longest * 1.25) + 2));
};

function writeAttendanceSheet(book, report, staff) {
  const { styles } = book;
  const title = styles.add({ size: 18, align: 'center', valign: 'center' });
  const line = styles.add({ align: 'center', valign: 'center' });
  const heading = styles.add({ bold: true, border: true, align: 'center', valign: 'center', wrap: true });
  const serial = styles.add({ border: true, align: 'right', format: '0' });
  const name = styles.add({ border: true, align: 'left' });
  const number = styles.add({ border: true, align: 'center', format: '0' });

  const sheet = book.addSheet(ATTENDANCE_SHEET);
  const lines = [sheetTitle(report), sheetSubtitle(report.period), 'Day counts'];
  lines.forEach((text, i) => {
    sheet.set(i + 1, 1, text, i === 0 ? title : line);
    sheet.merge(i + 1, 1, i + 1, LAST_COLUMN);
  });
  sheet.setHeight(1, 24).setHeight(HEADER_ROW, 48);

  COLUMNS.forEach((column, i) => {
    sheet.set(HEADER_ROW, i + 1, column.header, heading);
    sheet.setWidth(i + 1, i === 1 ? nameWidth(staff) : column.width);
  });
  staff.forEach((person, i) => {
    const row = FIRST_ROW + i;
    sheet.set(row, 1, i + 1, serial);
    sheet.set(row, 2, String(person.fullName ?? ''), name);
    COLUMNS.forEach((column, c) => {
      if (column.key) sheet.set(row, c + 1, count(person[column.key]), number);
    });
  });

  // Headings stay in view while scrolling a long list; a page of paper repeats them too.
  // Title and headings stay in view while a long list scrolls. Only rows are frozen: the merged title lines run
  // across every column, and Excel draws a merge oddly when a frozen column split cuts through it.
  sheet.freeze(HEADER_ROW);
  sheet.setPrint({ orientation: 'portrait', fitToWidth: true, repeatRows: [HEADER_ROW, HEADER_ROW], footer: '&CPage &P of &N' });
  return sheet;
}

/** Range of one table column on the Attendance sheet, e.g. Attendance!$D$5:$D$36 */
const tableRange = (column, lastRow) => `${sheetRef(ATTENDANCE_SHEET)}!${rangeRef(FIRST_ROW, column, lastRow, column, true)}`;

function writeChartsSheet(book, report, staff) {
  const { styles } = book;
  const lastRow = FIRST_ROW + staff.length - 1;
  const title = styles.add({ size: 18, valign: 'center' });
  const note = styles.add({ italic: true, color: '6B7280' });
  const blockHead = styles.add({ bold: true, border: true, align: 'center', fill: 'DCE6F1' });
  const label = styles.add({ border: true, align: 'left' });
  const value = styles.add({ border: true, align: 'center', format: '0' });
  const percent = styles.add({ border: true, align: 'center', format: '0.0%' });

  const sheet = book.addSheet(CHARTS_SHEET).hideGridlines().setTabColor(COLORS.present);
  sheet.setWidth(1, 34).setWidth(2, 12).setHeight(1, 27);
  sheet.set(1, 1, sheetTitle(report), title);
  sheet.set(2, 1, sheetSubtitle(report.period));
  sheet.set(3, 1, periodNote(report.period), note);

  // School totals — formulas over the table, so they follow any edit made to it.
  const keys = ['workingDays', 'presentDays', 'absentDays', 'lateDays', 'lateMinutes', 'earlyDepartureDays',
    'earlyMinutes', 'overtimeDays', 'overtimeMinutes', 'nonWorkingDayPunches'];
  const totals = Object.fromEntries(keys.map((key) => [key, staff.reduce((sum, person) => sum + count(person[key]), 0)]));
  const headerOf = (key) => COLUMNS[columnOf(key) - 1].header;
  const blockTop = 5;
  sheet.set(blockTop, 1, 'School totals', blockHead).set(blockTop, 2, 'All staff', blockHead);

  let row = blockTop;
  const rowOf = {};
  const addTotal = (text, cell, style) => {
    row += 1;
    sheet.set(row, 1, text, label).set(row, 2, cell, style);
    return row;
  };
  addTotal('Staff counted', { formula: `COUNTA(${tableRange(2, lastRow)})`, value: staff.length }, value);
  for (const key of ['workingDays', 'presentDays', 'absentDays']) {
    rowOf[key] = addTotal(headerOf(key), { formula: `SUM(${tableRange(columnOf(key), lastRow)})`, value: totals[key] }, value);
  }
  const elapsed = cellRef(rowOf.workingDays, 2);
  const present = cellRef(rowOf.presentDays, 2);
  addTotal('Attendance rate (present ÷ elapsed)', {
    formula: `IF(${elapsed}=0,0,${present}/${elapsed})`,
    value: totals.workingDays ? totals.presentDays / totals.workingDays : 0,
  }, percent);
  for (const key of keys.slice(3)) {
    rowOf[key] = addTotal(headerOf(key), { formula: `SUM(${tableRange(columnOf(key), lastRow)})`, value: totals[key] }, value);
  }
  // Summing columns beside each other is deliberate; Excel need not flag it.
  sheet.ignoreErrors(`B${blockTop + 1}:B${row}`, ['formula', 'formulaRange']);

  const names = staff.map((person) => String(person.fullName ?? ''));
  const cells = (key) => staff.map((person) => count(person[key]));
  const series = (key, color) => {
    const column = columnOf(key);
    return {
      name: { ref: `${sheetRef(ATTENDANCE_SHEET)}!${cellRef(HEADER_ROW, column, true)}`, text: headerOf(key) },
      categories: { ref: tableRange(2, lastRow), values: names },
      values: { ref: tableRange(column, lastRow), values: cells(key) },
      color,
    };
  };

  // Overall present / absent split, beside the totals.
  const presentRow = rowOf.presentDays;
  const absentRow = rowOf.absentDays;
  sheet.addChart({
    row: blockTop,
    column: 4,
    width: 420,
    height: 300,
    description: 'Doughnut chart: share of present and absent days across all staff',
    xml: doughnutChartXml({
      title: 'Overall attendance',
      seriesName: 'Days',
      categories: { ref: `${sheetRef(CHARTS_SHEET)}!${rangeRef(presentRow, 1, absentRow, 1, true)}`, values: [headerOf('presentDays'), headerOf('absentDays')] },
      values: { ref: `${sheetRef(CHARTS_SHEET)}!${rangeRef(presentRow, 2, absentRow, 2, true)}`, values: [totals.presentDays, totals.absentDays] },
      colors: [COLORS.present, COLORS.absent],
    }),
  });

  // One band per person, in table order, tall enough for every name to keep its own line.
  // Past what a chart may reasonably span, Excel is left to show every Nth name.
  const { height, labelEvery, labelSize } = barChartSize(staff.length);
  const longestStack = staff.reduce((most, person) => Math.max(most, count(person.presentDays) + count(person.absentDays)), 0);
  const longestBar = staff.reduce((most, person) => Math.max(most, count(person.lateDays), count(person.earlyDepartureDays)), 0);
  const chartsTop = blockTop + 17;
  sheet.addChart({
    row: chartsTop,
    column: 1,
    width: 560,
    height,
    description: 'Stacked bar chart: present and absent days for each person',
    xml: barChartXml({
      title: 'Present and absent days per person',
      stacked: true,
      series: [series('presentDays', COLORS.present), series('absentDays', COLORS.absent)],
      majorUnit: niceUnit(longestStack),
      labelEvery,
      labelSize,
    }),
  });
  sheet.addChart({
    row: chartsTop,
    column: 7,
    width: 560,
    height,
    description: 'Bar chart: late arrival days and early departure days for each person',
    xml: barChartXml({
      title: 'Late arrivals and early departures (days)',
      series: [series('lateDays', COLORS.late), series('earlyDepartureDays', COLORS.early)],
      majorUnit: niceUnit(longestBar),
      labelEvery,
      labelSize,
    }),
  });

  sheet.setPrint({ orientation: 'landscape', fitToWidth: true });
  return sheet;
}

/**
 * @param {object} report  JSON of GET /api/reports/monthly (period, staff, school)
 * @param {{ now?: Date }} [options]  `now` stamps the file's properties
 * @returns {Workbook}
 */
export function buildAttendanceBook(report, { now = new Date() } = {}) {
  const staff = sortedStaff(report.staff || []);
  const book = new Workbook({
    title: sheetSubtitle(report.period),
    subject: sheetTitle(report),
    created: now,
  });
  writeAttendanceSheet(book, report, staff);
  // Nobody to draw: the table alone is the whole file.
  if (staff.length) writeChartsSheet(book, report, staff);
  return book;
}

/**
 * The .xlsx file itself.
 * @param {{ now?: Date, compress?: boolean }} [options]  compress: false stores the parts uncompressed
 * @returns {Promise<Uint8Array>}
 */
export function buildAttendanceXlsx(report, { now = new Date(), compress } = {}) {
  return buildAttendanceBook(report, { now }).toBytes({ compress, date: now });
}
