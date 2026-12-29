/**
 * The generic .xlsx writer (src/lib/xlsx): XML helpers, ZIP container, styles,
 * workbook parts, charts. Everything is read back with test/support/xlsx-reader.js,
 * which shares no code with the writer.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { barChartXml, doughnutChartXml } from '../src/lib/xlsx/chartXml.js';
import { StyleBook } from '../src/lib/xlsx/styles.js';
import { Workbook } from '../src/lib/xlsx/workbook.js';
import {
  cellRef, cleanText, columnName, emu, escapeXml, rangeRef, sheetRef,
} from '../src/lib/xlsx/xml.js';
import { crc32, zip } from '../src/lib/xlsx/zip.js';
import {
  assertWellFormed, cellsOf, readZip, sharedStrings,
} from './support/xlsx-reader.js';

const STAMP = new Date('2026-12-29T10:00:00Z');

/* ─────────────────────────────── xml helpers ─────────────────────────────── */

test('column letters and cell references follow Excel', () => {
  const letters = [[1, 'A'], [26, 'Z'], [27, 'AA'], [52, 'AZ'], [53, 'BA'], [702, 'ZZ'], [703, 'AAA'], [16384, 'XFD']];
  for (const [n, name] of letters) assert.equal(columnName(n), name, String(n));
  assert.equal(cellRef(5, 2), 'B5');
  assert.equal(cellRef(5, 2, true), '$B$5');
  assert.equal(rangeRef(5, 2, 36, 4), 'B5:D36');
  assert.equal(rangeRef(5, 2, 36, 2, true), '$B$5:$B$36');
  assert.equal(emu(300), 2857500);
});

test('sheet names are quoted in formulas exactly when Excel needs it', () => {
  assert.equal(sheetRef('Attendance'), 'Attendance');
  assert.equal(sheetRef('Charts'), 'Charts');
  assert.equal(sheetRef('My Sheet'), "'My Sheet'");
  assert.equal(sheetRef("O'Brien"), "'O''Brien'");
  assert.equal(sheetRef('A1'), "'A1'", 'a name that reads as a cell reference');
  assert.equal(sheetRef('2026'), "'2026'");
  assert.equal(sheetRef('Poush-2083'), "'Poush-2083'");
});

test('text is made safe for XML: control bytes dropped, markup escaped, letters kept', () => {
  assert.equal(escapeXml(`A & B <C> "D" 'E'`), 'A &amp; B &lt;C&gt; &quot;D&quot; &apos;E&apos;');
  // Terminals pad names with NULs; one of those in a cell makes Excel declare the file corrupt.
  assert.equal(cleanText('Anita\u0000\u0001\u001F Rai\u000B'), 'Anita Rai');
  assert.equal(cleanText('tab\there\nand\r\nline'), 'tab\there\nand\nline');
  assert.equal(cleanText('सुमन श्रेष्ठ'), 'सुमन श्रेष्ठ');
  assert.equal(cleanText('Ana 😀 Rai'), 'Ana 😀 Rai', 'characters outside the BMP survive');
  assert.equal(cleanText('lone \uD83D surrogate'), 'lone  surrogate');
  assert.equal(cleanText('\uFFFE\uFFFFx'), 'x');
  assert.equal(cleanText(null), '');
  assert.equal(cleanText(undefined), '');
  assert.equal(cleanText(42), '42');
});

/* ─────────────────────────────────── zip ─────────────────────────────────── */

test('crc32 matches the published check value', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  assert.equal(crc32(new Uint8Array(0)), 0);
});

test('a zip written compressed or stored reads back byte for byte', async () => {
  const big = 'attendance '.repeat(2000);
  const files = [
    { name: '[Content_Types].xml', data: '<a/>' },
    { name: 'xl/worksheets/sheet1.xml', data: big },
    { name: 'docProps/नाम.txt', data: 'non-ASCII file name' },
    { name: 'empty.xml', data: '' },
    { name: 'binary.bin', data: Uint8Array.from({ length: 300 }, (_, i) => i % 256) },
  ];
  for (const compress of [true, false]) {
    const archive = readZip(await zip(files, { compress, date: STAMP }));
    assert.deepEqual(archive.names, files.map((f) => f.name), `order is kept (compress=${compress})`);
    assert.equal(archive.text('xl/worksheets/sheet1.xml'), big);
    assert.equal(archive.text('docProps/नाम.txt'), 'non-ASCII file name');
    assert.equal(archive.files.get('empty.xml').length, 0);
    assert.deepEqual([...archive.files.get('binary.bin')], [...files[4].data]);
    if (compress) {
      assert.equal(archive.methods.get('xl/worksheets/sheet1.xml'), 8, 'repetitive text is deflated');
      assert.equal(archive.methods.get('[Content_Types].xml'), 0, 'a tiny part is stored, not grown by deflate');
    } else {
      assert.ok([...archive.methods.values()].every((method) => method === 0), 'compress:false stores everything');
    }
  }
});

test('the zip carries the timestamp it was given', async () => {
  const bytes = await zip([{ name: 'a.txt', data: 'x' }], { compress: false, date: new Date(2026, 11, 29, 10, 30, 44) });
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const time = view.getUint16(10, true);
  const date = view.getUint16(12, true);
  assert.deepEqual([time >> 11, (time >> 5) & 63, (time & 31) * 2], [10, 30, 44]);
  assert.deepEqual([(date >> 9) + 1980, (date >> 5) & 15, date & 31], [2026, 12, 29]);
});

/* ─────────────────────────────────── styles ─────────────────────────────── */

test('identical styles share one slot; fonts, borders and number formats are stored once', () => {
  const book = new StyleBook();
  const a = book.add({ bold: true, border: true, align: 'center' });
  const b = book.add({ align: 'center', border: true, bold: true }); // same, other key order
  const c = book.add({ border: true, align: 'center' });
  const d = book.add({ border: true, align: 'center', format: '0' });
  const e = book.add({ border: true, align: 'center', format: '0.0%' });
  const f = book.add({ border: true, align: 'right', format: '0.0%' });
  assert.equal(a, b);
  assert.equal(new Set([a, c, d, e, f]).size, 5);
  assert.equal(book.add({}), book.add({}));

  const xml = book.xml();
  assertWellFormed(xml, 'styles.xml');
  assert.equal((xml.match(/<border>/g) || []).length, 2, 'the empty border and ONE thin border');
  assert.match(xml, /<fonts count="2">/, 'regular and bold');
  assert.match(xml, /<numFmts count="1"><numFmt numFmtId="164" formatCode="0.0%"\/><\/numFmts>/, 'only the custom format is declared');
  assert.match(xml, new RegExp(`<cellXfs count="${book.cellFormats.length}">`));
  // '0' is Excel's built-in id 1, so it needs no custom format
  assert.match(book.cellFormats[d], /numFmtId="1"/);
  assert.match(book.cellFormats[e], /numFmtId="164"/);
});

test('a style with only what was asked for: no colours, no fills', () => {
  const book = new StyleBook();
  const plain = book.add({ border: true, align: 'left' });
  const xml = book.xml();
  assert.equal((xml.match(/<fill>/g) || []).length, 2, 'only the two fills Excel requires');
  assert.match(xml, /<fill><patternFill patternType="none"\/><\/fill><fill><patternFill patternType="gray125"\/><\/fill>/);
  assert.match(book.cellFormats[plain], /horizontal="left"/);
  assert.doesNotMatch(book.cellFormats[plain], /fillId="[1-9]/);
  assert.match(xml, /<color theme="1"\/>/, 'text uses the theme colour (black)');
});

/* ───────────────────────────────── workbook ──────────────────────────────── */

function sampleBook() {
  const book = new Workbook({ title: 'T & <U>', subject: 'S', creator: 'ATT', created: STAMP });
  const sheet = book.addSheet('Attendance');
  const text = book.styles.add({ border: true });
  sheet.set(1, 1, 'Title', book.styles.add({ size: 18, align: 'center' })).merge(1, 1, 1, 3);
  sheet.set(2, 1, 'plain', text).set(2, 2, 7, text).set(2, 3, null, text);
  sheet.set(3, 1, '=SUM(1,1)', text);
  sheet.set(3, 2, { formula: 'B2*2', value: 14 }, text);
  sheet.setWidth(1, 12).setHeight(1, 24).freeze(1, 1);
  return { book, sheet };
}

test('a workbook is a complete package: every part typed, every relationship resolvable', async () => {
  const { book } = sampleBook();
  const archive = readZip(await book.toBytes({ date: STAMP }));

  assert.equal(archive.names[0], '[Content_Types].xml', 'the content-type list comes first');
  for (const name of archive.names) assertWellFormed(archive.text(name), name);

  const types = archive.text('[Content_Types].xml');
  for (const name of archive.names) {
    if (name === '[Content_Types].xml' || name.endsWith('.rels')) continue;
    assert.ok(types.includes(`PartName="/${name}"`), `${name} has a content type`);
  }
  assert.match(types, /Extension="rels"/);

  // Every relationship target exists, and every part is reachable.
  const reachable = new Set(['[Content_Types].xml']);
  for (const rels of archive.names.filter((n) => n.endsWith('.rels'))) {
    reachable.add(rels);
    const base = rels.replace(/_rels\/[^/]+$/, '');
    for (const [, target] of archive.text(rels).matchAll(/Target="([^"]+)"/g)) {
      const parts = `${base}${target}`.split('/');
      const resolved = [];
      for (const piece of parts) { if (piece === '..') resolved.pop(); else resolved.push(piece); }
      const path = resolved.join('/');
      assert.ok(archive.files.has(path), `${rels} → ${path} exists`);
      reachable.add(path);
    }
  }
  assert.deepEqual(archive.names.filter((n) => !reachable.has(n)), [], 'no orphan parts');
});

test('cells: text is text, numbers are numbers, blanks keep their style, formulas carry a cached result', async () => {
  const { book } = sampleBook();
  const archive = readZip(await book.toBytes({ date: STAMP }));
  const strings = sharedStrings(archive.text('xl/sharedStrings.xml'));
  const cells = cellsOf(archive.text('xl/worksheets/sheet1.xml'), strings);

  assert.deepEqual([cells.A1.type, cells.A1.value], ['s', 'Title']);
  assert.deepEqual([cells.B2.type, cells.B2.value], ['n', 7]);
  assert.equal(cells.C2.type, 'blank');
  assert.ok(cells.C2.style > 0, 'an empty cell still draws its border');
  // A name that looks like a formula is stored as text and never evaluated.
  assert.deepEqual([cells.A3.type, cells.A3.value, cells.A3.formula], ['s', '=SUM(1,1)', undefined]);
  assert.deepEqual([cells.B3.formula, cells.B3.value], ['B2*2', 14]);
});

test('non-finite numbers never reach the file', () => {
  const book = new Workbook({ created: STAMP });
  const sheet = book.addSheet('S');
  sheet.set(1, 1, NaN).set(1, 2, Infinity).set(1, 3, -Infinity).set(1, 4, 0);
  const cells = cellsOf(sheet.xml(true, false));
  assert.deepEqual(['A1', 'B1', 'C1'].map((ref) => cells[ref].type), ['blank', 'blank', 'blank']);
  assert.deepEqual([cells.D1.type, cells.D1.value], ['n', 0]);
  assert.doesNotMatch(sheet.xml(true, false), /NaN|Infinity/);
});

test('shared strings: counted, de-duplicated, whitespace preserved, over-long text cut to Excel\'s limit', () => {
  const book = new Workbook({ created: STAMP });
  const sheet = book.addSheet('S');
  sheet.set(1, 1, 'same').set(2, 1, 'same').set(3, 1, '  padded  ').set(4, 1, 'a\nb').set(5, 1, 'x'.repeat(40000));
  const xml = book.strings.xml();
  assert.match(xml, /count="5" uniqueCount="4"/);
  assert.match(xml, /<t xml:space="preserve">  padded  <\/t>/);
  assert.match(xml, /<t xml:space="preserve">a\nb<\/t>/);
  assert.equal(sharedStrings(xml)[3].length, 32767);
  assertWellFormed(xml, 'sharedStrings.xml');
});

test('merged cells, widths, heights, frozen panes and print titles are written as Excel expects', async () => {
  const { book, sheet } = sampleBook();
  sheet.setPrint({ orientation: 'landscape', repeatRows: [1, 1], footer: '&CPage &P of &N' });
  const archive = readZip(await book.toBytes({ date: STAMP }));
  const xml = archive.text('xl/worksheets/sheet1.xml');

  assert.match(xml, /<mergeCells count="1"><mergeCell ref="A1:C1"\/><\/mergeCells>/);
  assert.match(xml, /<row r="1" ht="24" customHeight="1">/);
  // 12 characters + the 5-pixel padding Excel adds
  assert.match(xml, /<col min="1" max="1" width="12\.7109375" customWidth="1"\/>/);
  assert.match(xml, /<pane xSplit="1" ySplit="1" topLeftCell="B2" activePane="bottomRight" state="frozen"\/>/);
  assert.match(xml, /<pageSetup paperSize="9" fitToHeight="0" orientation="landscape"\/>/);
  assert.match(xml, /<oddFooter>&amp;CPage &amp;P of &amp;N<\/oddFooter>/);
  assert.match(archive.text('xl/workbook.xml'), /<definedName name="_xlnm.Print_Titles" localSheetId="0">Attendance!\$1:\$1<\/definedName>/);
  assert.match(archive.text('docProps/core.xml'), /<dc:title>T &amp; &lt;U&gt;<\/dc:title>/);
  assert.match(archive.text('docProps/core.xml'), /2026-12-29T10:00:00Z/);
});

test('mistakes are refused instead of producing a file Excel would "repair"', () => {
  const book = new Workbook({ created: STAMP });
  const sheet = book.addSheet('Attendance');
  assert.throws(() => book.addSheet('attendance'), /already a sheet/, 'names are unique ignoring case');
  for (const bad of ['', 'x'.repeat(32), 'a/b', 'a\\b', 'a?b', 'a*b', 'a[b', 'a]b', 'a:b', "'quoted"]) {
    assert.throws(() => book.addSheet(bad), /not a valid sheet name/, JSON.stringify(bad));
  }
  sheet.merge(1, 1, 2, 2);
  assert.throws(() => sheet.merge(2, 2, 3, 3), /may not overlap/);
  assert.throws(() => sheet.merge(1, 1, 1, 3), /may not overlap/);
  sheet.merge(3, 1, 3, 3); // a neighbour is fine
  assert.throws(() => sheet.set(1, 1, { formula: '' }), /formula cell needs/);
  assert.throws(() => sheet.ignoreErrors('A1', ['bogus']), /Unknown error kind/);
  assert.throws(() => new Workbook().parts(), /at least one sheet/);
});

/* ─────────────────────────────────── charts ─────────────────────────────── */

const names = { ref: 'Attendance!$B$5:$B$7', values: ['A & B', 'C <D>', "E's"] };
const series = (n, color, ref, values) => ({
  name: { ref: `Attendance!$${ref[0]}$4`, text: n },
  categories: names,
  values: { ref: `Attendance!$${ref[0]}$5:$${ref[0]}$7`, values },
  color,
});

test('a stacked bar chart reads the table cells, shows the first row on top and stacks the series', () => {
  const xml = barChartXml({
    title: 'Present & absent <days>',
    stacked: true,
    majorUnit: 5,
    series: [series('Present days', '2F80C8', 'D', [8, 5, 7]), series('Absent days', 'E8743B', 'E', [0, 3, 1])],
  });
  assertWellFormed(xml, 'chart');
  assert.match(xml, /<c:barDir val="bar"\/><c:grouping val="stacked"\/>/);
  assert.match(xml, /<c:overlap val="100"\/>/, 'stacked bars overlap fully');
  assert.match(xml, /<c:catAx>[\s\S]*<c:orientation val="maxMin"\/>/, 'table order, top to bottom');
  assert.match(xml, /<c:valAx>[\s\S]*<c:crosses val="max"\/>/, 'so the scale stays along the bottom');
  assert.match(xml, /<c:majorUnit val="5"\/>/);
  assert.match(xml, /<c:f>Attendance!\$D\$5:\$D\$7<\/c:f>/);
  assert.match(xml, /<c:f>Attendance!\$B\$5:\$B\$7<\/c:f>/);
  // cached copies, so viewers that never recalculate still draw it
  assert.match(xml, /<c:numCache><c:formatCode>General<\/c:formatCode><c:ptCount val="3"\/><c:pt idx="0"><c:v>8<\/c:v><\/c:pt><c:pt idx="1"><c:v>5<\/c:v><\/c:pt><c:pt idx="2"><c:v>7<\/c:v>/);
  assert.match(xml, /<c:v>A &amp; B<\/c:v><\/c:pt><c:pt idx="1"><c:v>C &lt;D&gt;<\/c:v>/);
  assert.match(xml, /<a:t>Present &amp; absent &lt;days&gt;<\/a:t>/);
});

test('a clustered chart has no overlap, and nothing is invented when Excel should decide', () => {
  const xml = barChartXml({
    title: 'Late', series: [series('Late arrival days', '8E5BC4', 'F', [1, 0, 2])], majorUnit: null, labelEvery: null, legend: null,
  });
  assertWellFormed(xml, 'chart');
  assert.match(xml, /<c:grouping val="clustered"\/>/);
  assert.doesNotMatch(xml, /<c:overlap/);
  assert.doesNotMatch(xml, /<c:majorUnit/);
  assert.doesNotMatch(xml, /<c:tickLblSkip/);
  assert.doesNotMatch(xml, /<c:legend>/);
});

test('a doughnut draws one slice per category with the share printed on it', () => {
  const xml = doughnutChartXml({
    title: 'Overall attendance',
    seriesName: 'Days',
    categories: { ref: 'Charts!$A$8:$A$9', values: ['Present days', 'Absent days'] },
    values: { ref: 'Charts!$B$8:$B$9', values: [105, 55] },
    colors: ['2F80C8', 'E8743B'],
  });
  assertWellFormed(xml, 'doughnut');
  assert.match(xml, /<c:doughnutChart><c:varyColors val="1"\/>/);
  assert.equal((xml.match(/<c:dPt>/g) || []).length, 2);
  assert.match(xml, /<a:srgbClr val="2F80C8"\/>/);
  assert.match(xml, /<c:showPercent val="1"\/>/);
  assert.match(xml, /formatCode="0%;;"/, 'an empty slice shows no 0% label');
  assert.match(xml, /<c:f>Charts!\$B\$8:\$B\$9<\/c:f>/);
});

test('charts hang off their sheet through a drawing; the writer wires the relationships', async () => {
  const book = new Workbook({ created: STAMP });
  const sheet = book.addSheet('Attendance');
  sheet.set(1, 1, 'x');
  const charts = book.addSheet('Charts');
  charts.set(1, 1, 'y');
  const xml = barChartXml({ title: 'T', series: [series('S', '2F80C8', 'D', [1, 2, 3])] });
  charts.addChart({ xml, row: 3, column: 2, width: 560, height: 360, description: 'a "chart"' });
  charts.addChart({ xml, row: 30, column: 2, width: 560, height: 360 });

  const archive = readZip(await book.toBytes({ date: STAMP }));
  for (const name of archive.names) assertWellFormed(archive.text(name), name);
  assert.deepEqual(archive.names.filter((n) => n.includes('chart') || n.includes('drawing')).sort(), [
    'xl/charts/chart1.xml', 'xl/charts/chart2.xml', 'xl/drawings/_rels/drawing1.xml.rels', 'xl/drawings/drawing1.xml',
  ]);
  assert.ok(!archive.files.has('xl/worksheets/_rels/sheet1.xml.rels'), 'a sheet without charts has no drawing');
  assert.match(archive.text('xl/worksheets/_rels/sheet2.xml.rels'), /Target="\.\.\/drawings\/drawing1\.xml"/);
  assert.match(archive.text('xl/worksheets/sheet2.xml'), /<drawing r:id="rId1"\/><\/worksheet>$/);
  assert.doesNotMatch(archive.text('xl/worksheets/sheet1.xml'), /<drawing/);

  const drawing = archive.text('xl/drawings/drawing1.xml');
  assert.match(drawing, /<xdr:from><xdr:col>1<\/xdr:col><xdr:colOff>0<\/xdr:colOff><xdr:row>2<\/xdr:row>/, 'row 3, column B, zero-based');
  assert.match(drawing, /<xdr:ext cx="5334000" cy="3429000"\/>/, '560 × 360 px in EMU');
  assert.match(drawing, /descr="a &quot;chart&quot;"/);
  assert.match(archive.text('xl/drawings/_rels/drawing1.xml.rels'), /Id="rId2"[^>]*Target="\.\.\/charts\/chart2\.xml"/);
  assert.match(archive.text('[Content_Types].xml'), /PartName="\/xl\/charts\/chart2\.xml" ContentType="application\/vnd\.openxmlformats-officedocument\.drawingml\.chart\+xml"/);
});
