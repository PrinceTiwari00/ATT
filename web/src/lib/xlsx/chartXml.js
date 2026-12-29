/**
 * Chart parts (xl/charts/chartN.xml) for the .xlsx writer.
 *
 * Two shapes cover the attendance report:
 *   barChartXml       horizontal bars, stacked or side by side (one row per person)
 *   doughnutChartXml  one ring split into slices (school-wide share)
 *
 * Every series points at worksheet cells (so the chart follows edits to the
 * table) and carries a cached copy of those values (so previews, phones and
 * other viewers that never recalculate still draw it).
 */
import { XML_HEADER, escapeXml } from './xml.js';

const NS = 'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" '
  + 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
  + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

const INK = '1F2937';
const MUTED = '374151';
const GRID = 'D9D9D9';
const AXIS = 'BFBFBF';

/** @typedef {{ ref: string, values: string[] }} TextCells   a cell range and the text it holds now */
/** @typedef {{ ref: string, values: number[] }} NumberCells  a cell range and the numbers it holds now */
/** @typedef {{ name: { ref: string, text: string }, categories: TextCells, values: NumberCells, color: string }} Series */

const solid = (color) => `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>`;
const line = (color, width = 9525) => `<a:ln w="${width}">${solid(color)}</a:ln>`;

function textRef(ref, values) {
  const points = values.map((value, i) => `<c:pt idx="${i}"><c:v>${escapeXml(value)}</c:v></c:pt>`).join('');
  return `<c:strRef><c:f>${escapeXml(ref)}</c:f><c:strCache><c:ptCount val="${values.length}"/>${points}</c:strCache></c:strRef>`;
}

function numberRef(ref, values) {
  const points = values
    .map((value, i) => (Number.isFinite(value) ? `<c:pt idx="${i}"><c:v>${value}</c:v></c:pt>` : ''))
    .join('');
  return `<c:numRef><c:f>${escapeXml(ref)}</c:f><c:numCache><c:formatCode>General</c:formatCode>`
    + `<c:ptCount val="${values.length}"/>${points}</c:numCache></c:numRef>`;
}

function titleXml(text) {
  return '<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p>'
    + `<a:pPr><a:defRPr sz="1300" b="1">${solid(INK)}</a:defRPr></a:pPr>`
    + `<a:r><a:rPr lang="en-US" sz="1300" b="1">${solid(INK)}</a:rPr><a:t>${escapeXml(text)}</a:t></a:r>`
    + '</a:p></c:rich></c:tx><c:layout/><c:overlay val="0"/></c:title>';
}

const textProps = (size) => '<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr>'
  + `<a:defRPr sz="${size}"/></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`;

function legendXml(position) {
  return position ? `<c:legend><c:legendPos val="${position}"/><c:overlay val="0"/></c:legend>` : '';
}

/** The frame every chart shares: white card, thin border, grey 10 pt text. */
function chartSpace({ title, plotArea, legend }) {
  return `${XML_HEADER}<c:chartSpace ${NS}>`
    + '<c:date1904 val="0"/><c:lang val="en-US"/><c:roundedCorners val="0"/>'
    + `<c:chart>${titleXml(title)}<c:autoTitleDeleted val="0"/>`
    + `<c:plotArea><c:layout/>${plotArea}</c:plotArea>`
    + `${legendXml(legend)}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart>`
    + `<c:spPr>${solid('FFFFFF')}${line('D0D5DD')}</c:spPr>`
    + `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1000">${solid(MUTED)}</a:defRPr></a:pPr>`
    + '<a:endParaRPr lang="en-US"/></a:p></c:txPr>'
    + '</c:chartSpace>';
}

/* ───────────────────────────── horizontal bars ───────────────────────────── */

function barSeries(series, index) {
  return `<c:ser><c:idx val="${index}"/><c:order val="${index}"/>`
    + `<c:tx>${textRef(series.name.ref, [series.name.text])}</c:tx>`
    + `<c:spPr>${solid(series.color)}</c:spPr><c:invertIfNegative val="0"/>`
    + `<c:cat>${textRef(series.categories.ref, series.categories.values)}</c:cat>`
    + `<c:val>${numberRef(series.values.ref, series.values.values)}</c:val></c:ser>`;
}

/**
 * Horizontal bar chart, one band per category (person).
 *
 * @param {object} options
 * @param {string} options.title
 * @param {Series[]} options.series
 * @param {boolean} [options.stacked]      stack the series in one bar (else side by side)
 * @param {boolean} [options.reverse]      first category at the TOP, as the table reads (default)
 * @param {number|null} [options.majorUnit] spacing of the scale; null lets Excel choose
 * @param {number|null} [options.labelEvery] show every Nth name; null lets Excel choose
 * @param {number} [options.labelSize]     name font size in 1/100 pt
 * @param {number} [options.gapWidth]      space between bands, % of a bar
 * @param {'b'|'t'|'r'|'l'|null} [options.legend]
 */
export function barChartXml({
  title, series, stacked = false, reverse = true, majorUnit = null, labelEvery = 1, labelSize = 1000, gapWidth = 60, legend = 'b',
}) {
  const catAxisId = 50010001;
  const valAxisId = 50010002;
  const plot = '<c:barChart><c:barDir val="bar"/>'
    + `<c:grouping val="${stacked ? 'stacked' : 'clustered'}"/><c:varyColors val="0"/>`
    + series.map(barSeries).join('')
    + `<c:gapWidth val="${gapWidth}"/>${stacked ? '<c:overlap val="100"/>' : ''}`
    + `<c:axId val="${catAxisId}"/><c:axId val="${valAxisId}"/></c:barChart>`
    // Category axis: the names. Reversed, so the first row of the table is the top bar.
    + `<c:catAx><c:axId val="${catAxisId}"/>`
    + `<c:scaling><c:orientation val="${reverse ? 'maxMin' : 'minMax'}"/></c:scaling><c:delete val="0"/>`
    + '<c:axPos val="l"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/>'
    + `<c:spPr>${line(AXIS)}</c:spPr>${textProps(labelSize)}`
    + `<c:crossAx val="${valAxisId}"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/>`
    + `${labelEvery ? `<c:tickLblSkip val="${labelEvery}"/>` : ''}</c:catAx>`
    // Value axis: whole days. With the names reversed it crosses at the last name, i.e. along the bottom.
    + `<c:valAx><c:axId val="${valAxisId}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/>`
    + `<c:axPos val="b"/><c:majorGridlines><c:spPr>${line(GRID)}</c:spPr></c:majorGridlines>`
    + '<c:numFmt formatCode="0" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/>'
    + '<c:tickLblPos val="nextTo"/><c:spPr><a:ln><a:noFill/></a:ln></c:spPr>'
    + `<c:crossAx val="${catAxisId}"/><c:crosses val="${reverse ? 'max' : 'autoZero'}"/><c:crossBetween val="between"/>`
    + `${majorUnit ? `<c:majorUnit val="${majorUnit}"/>` : ''}</c:valAx>`;
  return chartSpace({ title, plotArea: plot, legend });
}

/* ─────────────────────────────── doughnut ─────────────────────────────── */

/**
 * One ring split into slices, each labelled with its share.
 *
 * @param {object} options
 * @param {string} options.title
 * @param {string} options.seriesName   shown in tooltips
 * @param {TextCells} options.categories  slice names (cells)
 * @param {NumberCells} options.values    slice sizes (cells)
 * @param {string[]} options.colors       one RRGGBB per slice
 * @param {number} [options.holeSize]     % of the radius left empty (10–90)
 */
export function doughnutChartXml({ title, seriesName, categories, values, colors, holeSize = 58 }) {
  const slices = colors
    .map((color, i) => `<c:dPt><c:idx val="${i}"/><c:bubble3D val="0"/><c:spPr>${solid(color)}${line('FFFFFF', 19050)}</c:spPr></c:dPt>`)
    .join('');
  // Shares only, in bold white on the slice; "0%;;" hides the label of an empty slice.
  const labels = '<c:dLbls><c:numFmt formatCode="0%;;" sourceLinked="0"/><c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>'
    + `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1100" b="1">${solid('FFFFFF')}</a:defRPr></a:pPr>`
    + '<a:endParaRPr lang="en-US"/></a:p></c:txPr>'
    + '<c:showLegendKey val="0"/><c:showVal val="0"/><c:showCatName val="0"/><c:showSerName val="0"/>'
    + '<c:showPercent val="1"/><c:showBubbleSize val="0"/><c:showLeaderLines val="0"/></c:dLbls>';
  const plot = '<c:doughnutChart><c:varyColors val="1"/>'
    + `<c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:v>${escapeXml(seriesName)}</c:v></c:tx>${slices}${labels}`
    + `<c:cat>${textRef(categories.ref, categories.values)}</c:cat>`
    + `<c:val>${numberRef(values.ref, values.values)}</c:val></c:ser>`
    + `<c:firstSliceAng val="0"/><c:holeSize val="${holeSize}"/></c:doughnutChart>`;
  return chartSpace({ title, plotArea: plot, legend: 'b' });
}
