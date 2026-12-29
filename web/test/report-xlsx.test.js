/**
 * The Excel attendance report: the school's own layout on the "Attendance"
 * sheet (three title lines, one bordered table, only the columns they keep)
 * and the charts on the "Charts" sheet.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ATTENDANCE_SHEET, CHARTS_SHEET, COLUMNS, FALLBACK_TITLE, XLSX_MIME, barChartSize, buildAttendanceBook, buildAttendanceXlsx,
  niceUnit, periodNote, sheetSubtitle, sheetTitle, sortedStaff, xlsxFileName,
} from '../src/lib/reportXlsx.js';
import {
  assertWellFormed, cellsOf, readZip, sharedStrings,
} from './support/xlsx-reader.js';

const NOW = new Date('2026-12-29T10:00:00Z');

const month = {
  kind: 'month', bsYear: 2083, bsMonth: 9, bsMonthName: 'Poush', bsLabel: 'Poush 2083 BS',
  from: '2026-12-16', to: '2027-01-14', asOf: '2026-12-29', today: '2026-12-29', todayInProgress: true,
};
const range = {
  kind: 'range', bsYear: null, bsMonth: null, bsMonthName: null, bsLabel: '6–19 Poush 2083 BS',
  from: '2026-12-21', to: '2027-01-03', asOf: '2026-12-29', today: '2026-12-29', todayInProgress: false,
};

/** Every count different, so a column mix-up cannot go unnoticed; the rest are decoys that must not appear. */
const person = (fullName, extra = {}) => ({
  id: 1, zkUserId: '7777', fullName, department: 'DecoyDepartment', designation: 'Teacher', employmentType: 'full_time',
  partTime: false, followsSchoolWeek: true, workPattern: [1, 2, 3, 4, 5], scheduledWorkdays: 99, pendingDays: 88,
  workingDays: 10, presentDays: 7, absentDays: 3, lateDays: 4, lateMinutes: 65, earlyDepartureDays: 2, earlyMinutes: 31,
  overtimeDays: 6, overtimeMinutes: 63, nonWorkingDayPunches: 5,
  ...extra,
});

const reportOf = (staff, extra = {}) => ({ period: month, school: { name: 'Sunrise Secondary School' }, staff, ...extra });

/** Build and read back, so the assertions are about the file and not about the builder. */
async function open(report) {
  const archive = readZip(await buildAttendanceXlsx(report, { now: NOW }));
  for (const name of archive.names) assertWellFormed(archive.text(name), name);
  const strings = sharedStrings(archive.text('xl/sharedStrings.xml'));
  const sheet = (n) => ({ xml: archive.text(`xl/worksheets/sheet${n}.xml`), cells: cellsOf(archive.text(`xl/worksheets/sheet${n}.xml`), strings) });
  return { archive, strings, sheet };
}

/** What a cell style index means, read from styles.xml. */
function styleReader(archive) {
  const xml = archive.text('xl/styles.xml');
  const fonts = [...xml.match(/<fonts[^>]*>([\s\S]*?)<\/fonts>/)[1].matchAll(/<font>([\s\S]*?)<\/font>/g)].map((m) => m[1]);
  const fills = xml.match(/<fills[^>]*>([\s\S]*?)<\/fills>/)[1].match(/<fill>/g).length;
  const borders = [...xml.match(/<borders[^>]*>([\s\S]*?)<\/borders>/)[1].matchAll(/<border>([\s\S]*?)<\/border>/g)].map((m) => m[1]);
  const formats = [...xml.match(/<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/)[1].matchAll(/<xf ([^>]*?)(?:\/>|>([\s\S]*?)<\/xf>)/g)];
  return (index) => {
    const [, attrs, inner = ''] = formats[index];
    const get = (name, text = attrs) => new RegExp(`${name}="([^"]*)"`).exec(text)?.[1];
    const font = fonts[Number(get('fontId'))];
    return {
      size: Number(/<sz val="([^"]+)"/.exec(font)[1]),
      bold: font.includes('<b/>'),
      color: /<color rgb="([^"]+)"/.exec(font)?.[1] ?? 'theme',
      filled: Number(get('fillId')) > 0,
      border: borders[Number(get('borderId'))].includes('style="thin"'),
      align: get('horizontal', inner),
      valign: get('vertical', inner),
      wrap: get('wrapText', inner) === '1',
      format: Number(get('numFmtId')),
      fills,
    };
  };
}

const HEADERS = [
  'S.N.', 'Full name', 'Elapsed workdays', 'Present days', 'Absent days', 'Late arrival days', 'Late time (minutes)',
  'Early departure days', 'Early departure time (minutes)', 'Overtime days', 'Overtime (minutes)', 'Off days punch',
];

/* ───────────────────────────── the school's layout ───────────────────────────── */

test('the three title lines are merged across A:L; the school name is large, the rest plain', async () => {
  const { archive, sheet } = await open(reportOf([person('Anita Rai')]));
  const { cells, xml } = sheet(1);
  const style = styleReader(archive);

  assert.equal(cells.A1.value, 'Sunrise Secondary School');
  assert.equal(cells.A2.value, 'Monthly attendance - Poush');
  assert.equal(cells.A3.value, 'Day counts');
  assert.match(xml, /<mergeCells count="3"><mergeCell ref="A1:L1"\/><mergeCell ref="A2:L2"\/><mergeCell ref="A3:L3"\/><\/mergeCells>/);

  const [one, two, three] = [cells.A1, cells.A2, cells.A3].map((cell) => style(cell.style));
  assert.equal(one.size, 18);
  assert.equal(two.size, 11);
  assert.equal(three.size, 11);
  for (const line of [one, two, three]) {
    assert.deepEqual([line.align, line.valign], ['center', 'center']);
    assert.equal(line.bold, false);
    assert.equal(line.border, false, 'the title lines have no box');
    assert.equal(line.filled, false);
  }
});

test('the header row holds exactly the twelve headings, bold, centred, wrapped and boxed', async () => {
  const { archive, sheet } = await open(reportOf([person('Anita Rai')]));
  const { cells, xml } = sheet(1);
  const style = styleReader(archive);

  assert.deepEqual('ABCDEFGHIJKL'.split('').map((col) => cells[`${col}4`].value), HEADERS);
  assert.deepEqual(COLUMNS.map((c) => c.header), HEADERS, 'the exported column list says the same');
  for (const col of 'ABCDEFGHIJKL') {
    const s = style(cells[`${col}4`].style);
    assert.deepEqual([s.bold, s.border, s.align, s.valign, s.wrap, s.filled], [true, true, 'center', 'center', true, false], col);
    assert.equal(s.color, 'theme', 'black text');
  }
  assert.match(xml, /<row r="4" ht="48" customHeight="1">/, 'tall enough for a heading that wraps to three lines');
});

test('one boxed row per person: S.N. from 1 on the right, name on the left, counts centred whole numbers', async () => {
  const { archive, sheet } = await open(reportOf([person('Anita Rai'), person('Bimal Shah')]));
  const { cells } = sheet(1);
  const style = styleReader(archive);

  assert.deepEqual([cells.A5.value, cells.A6.value], [1, 2]);
  assert.deepEqual([cells.B5.value, cells.B6.value], ['Anita Rai', 'Bimal Shah']);
  for (const row of [5, 6]) {
    assert.deepEqual([style(cells[`A${row}`].style).align, style(cells[`A${row}`].style).border], ['right', true]);
    assert.deepEqual([style(cells[`B${row}`].style).align, style(cells[`B${row}`].style).border], ['left', true]);
    for (const col of 'CDEFGHIJKL') {
      const s = style(cells[`${col}${row}`].style);
      assert.deepEqual([s.align, s.border, s.format, s.bold, s.filled], ['center', true, 1, false, false], `${col}${row}`);
      assert.equal(cells[`${col}${row}`].type, 'n', `${col}${row} is a number, not text`);
    }
  }
});

test('each count sits in its own column, and the fields the school dropped are not exported', async () => {
  const { sheet, strings, archive } = await open(reportOf([person('Anita Rai')]));
  const { cells } = sheet(1);
  assert.deepEqual('CDEFGHIJKL'.split('').map((col) => cells[`${col}5`].value), [10, 7, 3, 4, 65, 2, 31, 6, 63, 5]);

  const everything = [...strings, ...archive.names.map((n) => archive.text(n))].join('\n');
  for (const dropped of ['DecoyDepartment', '7777', 'ZKTeco', 'Department', 'Employment', 'Scheduled', 'Pending', 'full_time']) {
    assert.ok(!everything.includes(dropped), `"${dropped}" is not in the workbook`);
  }
  assert.ok(!/<v>(99|88)<\/v>/.test(archive.text('xl/worksheets/sheet1.xml')), 'scheduled / pending counts are not exported');
});

test('A–Z by full name; no totals row; the table ends with the last person', async () => {
  const shuffled = ['Rita Gurung', 'ánita Rai', 'Binod K.C.', 'anil Shah', 'Zara Khan', 'Bimal Shah'].map((n, i) => person(n, { id: i + 1 }));
  const { sheet } = await open(reportOf(shuffled));
  const { cells, xml } = sheet(1);
  // accents and capitals sort with their letter, as a person would expect
  assert.deepEqual([5, 6, 7, 8, 9, 10].map((r) => cells[`B${r}`].value),
    ['anil Shah', 'ánita Rai', 'Bimal Shah', 'Binod K.C.', 'Rita Gurung', 'Zara Khan']);
  assert.deepEqual([5, 6, 7, 8, 9, 10].map((r) => cells[`A${r}`].value), [1, 2, 3, 4, 5, 6]);
  assert.equal(cells.A11, undefined, 'nothing below the last person: no totals row');
  assert.match(xml, /<dimension ref="A1:L10"\/>/);

  // people with the same name keep the report's order, and the input is not reordered in place
  const twins = [person('Sam Rai', { id: 2, presentDays: 1 }), person('Sam Rai', { id: 1, presentDays: 2 })];
  assert.deepEqual(sortedStaff(twins).map((p) => p.presentDays), [1, 2]);
  assert.deepEqual(twins.map((p) => p.id), [2, 1]);
});

test('a name is always text: a formula-looking name is shown, never run', async () => {
  const hostile = ['=HYPERLINK("http://example.test","click")', '+1 555 0100', '-2+3', '@SUM(A1)', '=1+1'];
  const { sheet, archive } = await open(reportOf(hostile.map((n, i) => person(n, { id: i }))));
  const { cells, xml } = sheet(1);
  const found = Object.entries(cells).filter(([ref]) => /^B([5-9])$/.test(ref)).map(([, cell]) => cell);
  assert.deepEqual(found.map((c) => c.type), ['s', 's', 's', 's', 's']);
  assert.deepEqual(found.map((c) => c.value).sort(), [...hostile].sort(), 'the exact text, no apostrophe added');
  assert.ok(!/<f>/.test(xml), 'no formula anywhere on the Attendance sheet');
  assert.ok(!archive.text('xl/worksheets/sheet1.xml').includes('HYPERLINK(') || /<si><t>=HYPERLINK/.test(archive.text('xl/sharedStrings.xml')));
});

test('awkward names: padding bytes are dropped, markup is escaped, Nepali and emoji are kept', async () => {
  const { sheet } = await open(reportOf([
    person('Sunita\u0000\u0000', { id: 1 }),
    person('Ram & Sons <Staff> "A"', { id: 2 }),
    person('सुमन श्रेष्ठ', { id: 3 }),
    person('Mia 😀', { id: 4 }),
    person('  Padded  ', { id: 5 }),
  ]));
  const names = Object.entries(sheet(1).cells).filter(([ref]) => /^B\d+$/.test(ref) && ref !== 'B4').map(([, c]) => c.value);
  assert.deepEqual(names.sort(), ['  Padded  ', 'Mia 😀', 'Ram & Sons <Staff> "A"', 'Sunita', 'सुमन श्रेष्ठ'].sort());
});

test('missing or odd numbers become 0, never NaN or text', async () => {
  const { sheet, archive } = await open(reportOf([
    person('Gap', { workingDays: undefined, lateMinutes: null, earlyMinutes: '', overtimeMinutes: 'abc', presentDays: '12', absentDays: 2.5 }),
  ]));
  const { cells } = sheet(1);
  assert.deepEqual(['C', 'G', 'I', 'K', 'D', 'E'].map((col) => cells[`${col}5`].value), [0, 0, 0, 0, 12, 2.5]);
  assert.doesNotMatch(archive.text('xl/worksheets/sheet1.xml'), /NaN|undefined|null/);
});

/* ───────────────────────────── title and subtitle ───────────────────────────── */

test('line 2 reads "Monthly attendance - <BS month>" for a whole month and names the dates for any other range', () => {
  assert.equal(sheetSubtitle(month), 'Monthly attendance - Poush');
  assert.equal(sheetSubtitle(range), 'Attendance - 6–19 Poush 2083 BS');
  assert.equal(sheetSubtitle({ kind: 'range', from: '2026-12-21', to: '2026-12-29' }), 'Attendance - 2026-12-21 to 2026-12-29');
  assert.equal(sheetSubtitle({ kind: 'month', bsLabel: 'Poush 2083 BS' }), 'Attendance - Poush 2083 BS', 'no month name to quote');
  assert.equal(sheetSubtitle(), 'Attendance', 'no period at all: never prints "undefined"');
  assert.equal(periodNote(), 'not started yet');
});

test('line 1 is the school name from Settings; until it is set, a plain title instead of an empty row', () => {
  assert.equal(sheetTitle({ school: { name: '  Sunrise   Secondary  School ' } }), 'Sunrise Secondary School');
  for (const school of [undefined, null, {}, { name: '' }, { name: '   ' }, { name: null }]) {
    assert.equal(sheetTitle({ school }), FALLBACK_TITLE, JSON.stringify(school));
  }
  assert.equal(FALLBACK_TITLE, 'Attendance report');
});

test('the note on the Charts sheet carries the exact dates and says whether today is still open', () => {
  assert.equal(periodNote(month), 'Poush 2083 BS · 2026-12-16 to 2027-01-14 · counted up to 2026-12-29 (today is still in progress)');
  assert.equal(periodNote(range), '6–19 Poush 2083 BS · 2026-12-21 to 2027-01-03 · counted up to 2026-12-29');
  assert.equal(periodNote({ ...range, asOf: null }), '6–19 Poush 2083 BS · 2026-12-21 to 2027-01-03 · not started yet');
});

/* ───────────────────────────── look and print ───────────────────────────── */

test('the sheet looks like the school\'s own: no fills or colours, gridlines on, sized columns, headings stay in view', async () => {
  const { archive, sheet } = await open(reportOf([person('Anita Rai')]));
  const { xml } = sheet(1);
  const style = styleReader(archive);

  // Every cell on this sheet — titles, headings, names, counts — is black on white.
  const used = new Set(Object.values(sheet(1).cells).map((cell) => cell.style));
  assert.ok(used.size >= 5, 'title, subtitle, heading, S.N., name and count styles');
  for (const index of used) {
    assert.equal(style(index).filled, false, `style ${index} has no fill`);
    assert.equal(style(index).color, 'theme', `style ${index} is black text`);
  }
  assert.doesNotMatch(xml, /showGridLines="0"/, 'gridlines stay on, as on the school\'s sheet');
  assert.doesNotMatch(xml, /<autoFilter/, 'no filter buttons on the headings');
  assert.doesNotMatch(xml, /<conditionalFormatting/);
  assert.match(xml, /<pane ySplit="4" topLeftCell="A5" activePane="bottomLeft" state="frozen"\/>/, 'title + headings frozen, no column split through the merged titles');
  assert.doesNotMatch(xml, /xSplit/);
  assert.match(xml, /<row r="1" ht="24" customHeight="1">/);

  const widths = [...xml.matchAll(/<col min="(\d+)" max="\d+" width="([\d.]+)"/g)].map((m) => Number(m[2]));
  assert.equal(widths.length, 12, 'every column has its own width');
  assert.ok(new Set(widths).size > 6, 'sized to the headings, not uniform');
  assert.ok(widths.every((w) => w >= 9 && w <= 25));
});

test('the name column grows to fit the longest name, within reason', async () => {
  const width = async (name) => {
    const { sheet } = await open(reportOf([person(name)]));
    return Number(/<col min="2" max="2" width="([\d.]+)"/.exec(sheet(1).xml)[1]);
  };
  const short = await width('Anita Rai');
  const long = await width('Ramchandra Bahadur Shrestha-Adhikari Magar');
  const absurd = await width('x'.repeat(300));
  assert.ok(short < long, `${short} < ${long}`);
  assert.ok(short >= 18, 'never narrower than the school\'s own column');
  assert.ok(absurd <= 49, 'capped');
});

test('printing: one page wide on A4, the headings repeat on every page, page numbers in the footer', async () => {
  const { archive, sheet } = await open(reportOf([person('Anita Rai')]));
  const { xml } = sheet(1);
  assert.match(xml, /<pageSetUpPr fitToPage="1"\/>/);
  assert.match(xml, /<pageSetup paperSize="9" fitToHeight="0" orientation="portrait"\/>/);
  assert.match(xml, /<printOptions horizontalCentered="1"\/>/);
  assert.match(xml, /<oddFooter>&amp;CPage &amp;P of &amp;N<\/oddFooter>/);
  assert.match(archive.text('xl/workbook.xml'), /_xlnm\.Print_Titles" localSheetId="0">Attendance!\$4:\$4</);
});

/* ───────────────────────────────── charts ───────────────────────────────── */

test('the Charts sheet totals are formulas over the table, with the same numbers cached beside them', async () => {
  const staff = [person('Anita Rai'), person('Bimal Shah', { workingDays: 8, presentDays: 6, absentDays: 2, lateDays: 0, lateMinutes: 0 })];
  const { sheet, archive } = await open(reportOf(staff));
  const { cells } = sheet(2);
  const rowFor = (label) => Object.entries(cells).find(([ref, c]) => ref.startsWith('A') && c.value === label)[0].slice(1);
  const total = (label) => cells[`B${rowFor(label)}`];

  assert.equal(total('Staff counted').formula, 'COUNTA(Attendance!$B$5:$B$6)');
  assert.equal(total('Staff counted').value, 2);
  assert.deepEqual([total('Present days').formula, total('Present days').value], ['SUM(Attendance!$D$5:$D$6)', 13]);
  assert.deepEqual([total('Absent days').formula, total('Absent days').value], ['SUM(Attendance!$E$5:$E$6)', 5]);
  assert.deepEqual([total('Late time (minutes)').formula, total('Late time (minutes)').value], ['SUM(Attendance!$G$5:$G$6)', 65]);
  assert.deepEqual([total('Off days punch').formula, total('Off days punch').value], ['SUM(Attendance!$L$5:$L$6)', 10]);
  const rate = total('Attendance rate (present ÷ elapsed)');
  assert.match(rate.formula, /^IF\(B\d+=0,0,B\d+\/B\d+\)$/);
  assert.ok(Math.abs(rate.value - 13 / 18) < 1e-12);

  // the percentage cell is formatted as a percentage, whole-number totals as whole numbers
  const style = styleReader(archive);
  assert.equal(style(rate.style).format, 164);
  assert.match(archive.text('xl/styles.xml'), /<numFmt numFmtId="164" formatCode="0\.0%"\/>/);
  assert.equal(style(total('Present days').style).format, 1);
  assert.match(archive.text('xl/worksheets/sheet2.xml'), /<ignoredError sqref="B6:B17" formula="1" formulaRange="1"\/>/);
});

test('three charts read the table: present vs absent, late and early per person, and the overall share', async () => {
  const staff = [
    person('Bimal Shah', { presentDays: 6, absentDays: 2, lateDays: 1, earlyDepartureDays: 0 }),
    person('Anita Rai', { presentDays: 8, absentDays: 0, lateDays: 3, earlyDepartureDays: 2 }),
  ];
  const { archive } = await open(reportOf(staff));
  assert.deepEqual(archive.names.filter((n) => /charts\/chart\d\.xml$/.test(n)).sort(), ['xl/charts/chart1.xml', 'xl/charts/chart2.xml', 'xl/charts/chart3.xml']);
  const [doughnut, stacked, clustered] = ['1', '2', '3'].map((n) => archive.text(`xl/charts/chart${n}.xml`));

  // stacked: present + absent, names in the table's (sorted) order
  assert.match(stacked, /<c:grouping val="stacked"\/>/);
  assert.match(stacked, /<c:f>Attendance!\$B\$5:\$B\$6<\/c:f><c:strCache><c:ptCount val="2"\/><c:pt idx="0"><c:v>Anita Rai<\/c:v><\/c:pt><c:pt idx="1"><c:v>Bimal Shah<\/c:v>/);
  assert.match(stacked, /<c:f>Attendance!\$D\$4<\/c:f>[\s\S]*<c:f>Attendance!\$D\$5:\$D\$6<\/c:f><c:numCache>[\s\S]*<c:v>8<\/c:v>[\s\S]*<c:v>6<\/c:v>/);
  assert.match(stacked, /<c:f>Attendance!\$E\$5:\$E\$6<\/c:f>/);

  // clustered: late arrival days and early departure days
  assert.match(clustered, /<c:grouping val="clustered"\/>/);
  assert.match(clustered, /<c:f>Attendance!\$F\$5:\$F\$6<\/c:f>/);
  assert.match(clustered, /<c:f>Attendance!\$H\$5:\$H\$6<\/c:f>/);

  // doughnut: the two total cells on the Charts sheet
  assert.match(doughnut, /<c:doughnutChart>/);
  assert.match(doughnut, /<c:f>Charts!\$A\$\d+:\$A\$\d+<\/c:f><c:strCache><c:ptCount val="2"\/><c:pt idx="0"><c:v>Present days<\/c:v><\/c:pt><c:pt idx="1"><c:v>Absent days<\/c:v>/);
  assert.match(doughnut, /<c:ptCount val="2"\/><c:pt idx="0"><c:v>14<\/c:v><\/c:pt><c:pt idx="1"><c:v>2<\/c:v>/);

  // the doughnut's cells really are the present / absent totals on the Charts sheet
  const cells = cellsOf(archive.text('xl/worksheets/sheet2.xml'), sharedStrings(archive.text('xl/sharedStrings.xml')));
  const [first, last] = /<c:f>Charts!\$A\$(\d+):\$A\$(\d+)<\/c:f>/.exec(doughnut).slice(1);
  assert.deepEqual([cells[`A${first}`].value, cells[`A${last}`].value], ['Present days', 'Absent days']);
  assert.deepEqual([cells[`B${first}`].value, cells[`B${last}`].value], [14, 2]);
});

test('the charts never overlap each other or the totals block', async () => {
  for (const people of [1, 17, 32, 120]) {
    const staff = Array.from({ length: people }, (_, i) => person(`Person ${String(i).padStart(3, '0')}`, { id: i }));
    const { archive, sheet } = await open(reportOf(staff));
    const drawing = archive.text('xl/drawings/drawing1.xml');
    const anchors = [...drawing.matchAll(/<xdr:col>(\d+)<\/xdr:col><xdr:colOff>0<\/xdr:colOff><xdr:row>(\d+)<\/xdr:row>[\s\S]*?<xdr:ext cx="(\d+)" cy="(\d+)"\/>/g)]
      .map((m) => ({ col: +m[1], row: +m[2], width: +m[3] / 9525, height: +m[4] / 9525 }));
    assert.equal(anchors.length, 3);
    const [donut, left, right] = anchors;
    const totalsRows = Object.keys(sheet(2).cells).map((ref) => Number(ref.replace(/\D/g, ''))).reduce((a, b) => Math.max(a, b), 0);

    assert.ok(left.row > totalsRows, `${people}: the bar charts start below the totals (row ${left.row + 1} > ${totalsRows})`);
    assert.ok(left.row >= donut.row + Math.ceil(donut.height / 20), `${people}: below the doughnut (20 px rows)`);
    assert.equal(left.row, right.row);
    assert.ok(left.height <= 1500 && left.height >= 360, `${people}: height ${left.height} within chart limits`);
    // widths: column A is 34.71 chars ≈ 248 px, B ≈ 94 px, the rest 64 px each → the second chart starts at column G
    const startOfRight = 248 + 94 + 64 * (right.col - 2);
    assert.ok(left.width <= startOfRight, `${people}: left chart (${left.width} px) ends before the right one starts (${startOfRight} px)`);
  }
});

test('chart height and name labels scale with the list and stay inside what Excel draws well', () => {
  assert.deepEqual(barChartSize(0), { height: 360, labelEvery: 1, labelSize: 1000 });
  assert.deepEqual(barChartSize(1), { height: 360, labelEvery: 1, labelSize: 1000 });
  assert.deepEqual(barChartSize(17), { height: 494, labelEvery: 1, labelSize: 1000 });
  assert.deepEqual(barChartSize(32), { height: 824, labelEvery: 1, labelSize: 1000 });
  assert.equal(barChartSize(62).height, 1484);
  assert.equal(barChartSize(63).height, 1500, 'capped');
  assert.equal(barChartSize(98).labelEvery, 1, 'every name while each keeps 14 px');
  assert.equal(barChartSize(99).labelEvery, null, 'then Excel thins the names out itself');
  assert.equal(barChartSize(500).labelEvery, null);
  assert.equal(barChartSize(500).labelSize, 900);
  assert.ok(Array.from({ length: 600 }, (_, n) => barChartSize(n).height).every((h) => h >= 360 && h <= 1500));
});

test('scale steps give whole-day tick marks', () => {
  assert.deepEqual([0, 1, 8, 10, 11, 20, 21, 31, 50, 51, 100, 101, 200].map(niceUnit), [1, 1, 1, 1, 2, 2, 5, 5, 5, 10, 10, 20, 20]);
  assert.equal(niceUnit(201), null, 'huge ranges: Excel chooses');
  assert.equal(niceUnit(NaN), 1);
  assert.equal(niceUnit(undefined), 1);
});

test('with nobody to report, the file is just the table\'s title and headings — no empty charts', async () => {
  const { archive, sheet } = await open(reportOf([]));
  assert.ok(!archive.names.some((n) => n.includes('chart') || n.includes('drawing')));
  assert.match(archive.text('xl/workbook.xml'), /<sheet name="Attendance" sheetId="1" r:id="rId1"\/><\/sheets>/);
  assert.match(sheet(1).xml, /<dimension ref="A1:L4"\/>/);
});

test('a long list stays well-formed and complete', async () => {
  const staff = Array.from({ length: 300 }, (_, i) => person(`Teacher ${String(300 - i).padStart(3, '0')}`, { id: i, presentDays: i % 11 }));
  const { sheet, archive } = await open(reportOf(staff));
  const { cells } = sheet(1);
  assert.equal(cells.B5.value, 'Teacher 001');
  assert.equal(cells.B304.value, 'Teacher 300');
  assert.equal(cells.A304.value, 300);
  assert.equal(cells.A305, undefined);
  const chart = archive.text('xl/charts/chart2.xml');
  assert.match(chart, /<c:f>Attendance!\$B\$5:\$B\$304<\/c:f>/);
  assert.match(chart, /<c:ptCount val="300"\/>/);
  assert.doesNotMatch(chart, /<c:tickLblSkip/, 'too many names to force every one');
});

/* ───────────────────────────── the file itself ───────────────────────────── */

test('the download is a real .xlsx: right name, right type, both sheets, properties set', async () => {
  const book = buildAttendanceBook(reportOf([person('Anita Rai')]), { now: NOW });
  assert.deepEqual(book.sheets.map((s) => s.name), [ATTENDANCE_SHEET, CHARTS_SHEET]);
  assert.deepEqual([ATTENDANCE_SHEET, CHARTS_SHEET], ['Attendance', 'Charts']);

  assert.equal(xlsxFileName('2026-12-16', '2027-01-14'), 'ATT_attendance_2026-12-16_to_2027-01-14.xlsx');
  assert.equal(XLSX_MIME, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');

  const bytes = await buildAttendanceXlsx(reportOf([person('Anita Rai')]), { now: NOW });
  assert.ok(bytes instanceof Uint8Array);
  assert.deepEqual([...bytes.slice(0, 4)], [0x50, 0x4b, 0x03, 0x04], 'starts with the ZIP signature');
  const archive = readZip(bytes);
  assert.match(archive.text('docProps/core.xml'), /<dc:title>Monthly attendance - Poush<\/dc:title>/);
  assert.match(archive.text('docProps/core.xml'), /<dc:subject>Sunrise Secondary School<\/dc:subject>/);
  assert.match(archive.text('xl/workbook.xml'), /<sheet name="Attendance" sheetId="1" r:id="rId1"\/><sheet name="Charts" sheetId="2" r:id="rId2"\/>/);
  assert.match(archive.text('xl/worksheets/sheet1.xml'), /tabSelected="1"/, 'opens on the table');
  assert.doesNotMatch(archive.text('xl/worksheets/sheet2.xml'), /tabSelected/);

  // stored or deflated, the content is the same
  const stored = readZip(await buildAttendanceXlsx(reportOf([person('Anita Rai')]), { now: NOW, compress: false }));
  assert.deepEqual(stored.names, archive.names);
  for (const name of archive.names) assert.equal(stored.text(name), archive.text(name), name);
});

test('building a report never changes the report it was given', async () => {
  const report = reportOf([person('Zed'), person('Abe')]);
  const before = JSON.stringify(report);
  await buildAttendanceXlsx(report, { now: NOW });
  assert.equal(JSON.stringify(report), before);
});
