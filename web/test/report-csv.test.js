import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TODAY_NOTE,
  clockTime,
  csvCell,
  dayTypeLabel,
  recordsCsv,
  reportFileName,
  toCsv,
} from '../src/lib/reportCsv.js';

/** Parse the CSV these builders write (every cell is quoted, rows end in CRLF). */
function parse(text) {
  return text.split('\r\n').map((line) => (line === '' ? [] : line.slice(1, -1).split('","').map((cell) => cell.replace(/""/g, '"'))));
}

const period = {
  kind: 'range', bsLabel: '2–11 Baisakh 2083 BS', from: '2026-04-15', to: '2026-04-24',
  asOf: '2026-04-24', todayInProgress: false,
};

test('file names carry the exact range', () => {
  assert.equal(reportFileName('daily_records', '2026-04-14', '2026-05-14'), 'ATT_daily_records_2026-04-14_to_2026-05-14.csv');
  assert.equal(reportFileName('daily_records', '2026-04-15', '2026-04-15'), 'ATT_daily_records_2026-04-15_to_2026-04-15.csv');
});

test('cells are quoted, quotes doubled, and spreadsheet formulas neutralised', () => {
  assert.equal(csvCell('plain'), '"plain"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell(null), '""');
  assert.equal(csvCell(undefined), '""');
  assert.equal(csvCell(0), '"0"');
  assert.equal(csvCell(36), '"36"');
  // text that a spreadsheet would execute is made inert; numbers are untouched
  assert.equal(csvCell('=HYPERLINK("http://evil")'), '"\'=HYPERLINK(""http://evil"")"');
  assert.equal(csvCell('+1 555'), '"\'+1 555"');
  assert.equal(csvCell('-cmd'), '"\'-cmd"');
  assert.equal(csvCell('@SUM(A1)'), '"\'@SUM(A1)"');
  assert.equal(csvCell(-5), '"-5"');
  assert.equal(toCsv([['a', 'b'], [], ['c']]), '"a","b"\r\n\r\n"c"');
});

test('a range that includes today says so in the file', () => {
  const rows = parse(recordsCsv({ period: { ...period, todayInProgress: true }, rows: [] }));
  assert.deepEqual(rows[4], ['Today', TODAY_NOTE]);
  const future = parse(recordsCsv({ period: { ...period, asOf: null }, rows: [] }));
  assert.deepEqual(future[2], ['Counted up to', 'not started yet']);
  const plain = parse(recordsCsv({ period, rows: [] }));
  assert.deepEqual(plain[4], [], 'no note when today is not part of the range');
});

test('check-out after midnight is marked, a same-day time is plain HH:MM', () => {
  assert.equal(clockTime('2026-04-20T08:05:30', '2026-04-20'), '08:05');
  assert.equal(clockTime('2026-04-21T06:30:00', '2026-04-20'), '06:30 (+1)');
  assert.equal(clockTime(null, '2026-04-20'), '');
});

test('day types read as words, holidays with their names', () => {
  assert.equal(dayTypeLabel({ dayType: 'working' }), 'Working day');
  assert.equal(dayTypeLabel({ dayType: 'weekly_off' }), 'Weekly off');
  assert.equal(dayTypeLabel({ dayType: 'holiday', holidayNames: ['Tihar', 'Bhai Tika'] }), 'Holiday: Tihar, Bhai Tika');
  assert.equal(dayTypeLabel({ dayType: 'day_off' }), 'Day off (school)');
  assert.equal(dayTypeLabel({ dayType: 'not_their_day' }), 'Not their day');
});

test('the daily-records CSV has one row per person per day with BS and AD dates', () => {
  const base = {
    weekday: 3, teacherId: 1, zkUserId: '8101', fullName: 'Anita Full', department: 'Science', holidayNames: [],
    shiftName: 'School day', shiftStart: '08:00', shiftEnd: '16:00', inProgress: false,
  };
  const records = {
    period: { ...period, from: '2026-04-15', to: '2026-04-17' },
    rows: [
      { ...base, date: '2026-04-15', dayType: 'working', result: 'present', status: 'late_early',
        checkIn: '2026-04-15T08:25:00', checkOut: '2026-04-15T15:30:00', punchCount: 2,
        lateMinutes: 25, earlyMinutes: 30, overtimeMinutes: 0, workMinutes: 425 },
      { ...base, date: '2026-04-16', weekday: 4, dayType: 'working', result: 'absent', status: null,
        checkIn: null, checkOut: null, punchCount: 0, lateMinutes: null, earlyMinutes: null, overtimeMinutes: null, workMinutes: null },
      { ...base, date: '2026-04-18', weekday: 6, dayType: 'weekly_off', result: 'off_day_work', status: null,
        shiftName: null, shiftStart: null, shiftEnd: null,
        checkIn: '2026-04-18T09:00:00', checkOut: '2026-04-18T12:00:00', punchCount: 2,
        lateMinutes: null, earlyMinutes: null, overtimeMinutes: null, workMinutes: 180 },
    ],
  };
  const rows = parse(recordsCsv(records));
  assert.deepEqual(rows[0], ['Daily attendance records', '2–11 Baisakh 2083 BS']);
  assert.deepEqual(rows[3], ['Rows', '3 (one per person per day)']);
  const head = rows[5];
  assert.deepEqual(head.slice(0, 3), ['Date (BS)', 'Date (AD)', 'Day']);
  const [present, absent, offDay] = rows.slice(6, 9);
  assert.deepEqual(present, [
    '02 Baisakh 2083', '2026-04-15', 'Wed', 'Anita Full', '8101', 'Science', 'Working day', 'Present',
    'Late + early departure', 'School day', '08:00', '16:00', '08:25', '15:30', '2', '25', '30', '0', '425',
  ]);
  assert.equal(absent[7], 'Absent');
  assert.deepEqual(absent.slice(12), ['', '', '0', '', '', '', ''], 'nothing applies to a day with no punches');
  assert.equal(offDay[6], 'Weekly off');
  assert.equal(offDay[7], 'Off-day work');
  assert.equal(offDay[8], '', 'off-day work is never judged late or early');
  for (const row of [present, absent, offDay]) assert.equal(row.length, head.length);
});
