/**
 * A small, dependency-free .xlsx writer: sheets, styled cells, merged cells,
 * column widths, row heights, frozen panes, print setup and charts.
 *
 *   const book = new Workbook({ title: 'Monthly attendance - Poush' });
 *   const sheet = book.addSheet('Attendance');
 *   sheet.set(1, 1, 'Zenith Secondary School', book.styles.add({ size: 18, align: 'center' }));
 *   sheet.merge(1, 1, 1, 12);
 *   const bytes = await book.toBytes();            // Uint8Array of the .xlsx
 *
 * Rows and columns are 1-based. Text always goes in as a TEXT cell, so a staff
 * name such as "=HYPERLINK(...)" is shown, never run. The output follows the
 * ISO/IEC 29500 element order (checked against its schemas) and the layout
 * Excel itself writes, so Excel, LibreOffice, Numbers and Google Sheets open it
 * without a repair prompt.
 */
import { StyleBook } from './styles.js';
import { OFFICE_THEME_XML } from './theme.js';
import { XML_HEADER, cellRef, cleanText, emu, escapeXml, sheetRef } from './xml.js';
import { zip } from './zip.js';

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006';
const REL_NS = `${OFFICE}/relationships`;
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';

const TYPE = {
  workbook: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
  worksheet: 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml',
  styles: 'application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml',
  strings: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml',
  theme: 'application/vnd.openxmlformats-officedocument.theme+xml',
  drawing: 'application/vnd.openxmlformats-officedocument.drawing+xml',
  chart: 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml',
  core: 'application/vnd.openxmlformats-package.core-properties+xml',
  app: 'application/vnd.openxmlformats-officedocument.extended-properties+xml',
};

/** Excel's hard limit for the text of one cell. */
const MAX_CELL_TEXT = 32767;
const IGNORABLE_ERRORS = ['formula', 'formulaRange', 'numberStoredAsText', 'unlockedFormula', 'emptyCellReference'];

/** Column width as stored: the characters shown plus Excel's 5-pixel padding, in 1/256ths. */
const storedWidth = (characters) => Math.trunc(((characters * 7 + 5) / 7) * 256) / 256;

const relationships = (items) => `${XML_HEADER}<Relationships xmlns="${PACKAGE_REL}">${items.join('')}</Relationships>`;
const relationship = (id, type, target) => `<Relationship Id="${id}" Type="${REL_NS}/${type}" Target="${target}"/>`;

/** Every distinct text in the workbook once; cells point at it by number. */
class SharedStrings {
  constructor() {
    this.list = [];
    this.index = new Map();
    this.uses = 0;
  }

  add(text) {
    const clean = cleanText(text).slice(0, MAX_CELL_TEXT);
    this.uses += 1;
    if (!this.index.has(clean)) {
      this.index.set(clean, this.list.length);
      this.list.push(clean);
    }
    return this.index.get(clean);
  }

  xml() {
    const items = this.list
      .map((text) => `<si><t${/^\s|\s$|\n/.test(text) ? ' xml:space="preserve"' : ''}>${escapeXml(text)}</t></si>`)
      .join('');
    return `${XML_HEADER}<sst xmlns="${MAIN}" count="${this.uses}" uniqueCount="${this.list.length}">${items}</sst>`;
  }
}

function cellXml(row, column, cell) {
  const ref = cellRef(row, column);
  const style = cell.style ? ` s="${cell.style}"` : '';
  switch (cell.kind) {
    case 'string':
      return `<c r="${ref}"${style} t="s"><v>${cell.index}</v></c>`;
    case 'number':
      return `<c r="${ref}"${style}><v>${cell.value}</v></c>`;
    case 'formula': {
      const text = typeof cell.value === 'string';
      const cached = cell.value === undefined || cell.value === null ? '' : `<v>${escapeXml(cell.value)}</v>`;
      return `<c r="${ref}"${style}${text ? ' t="str"' : ''}><f>${escapeXml(cell.formula)}</f>${cached}</c>`;
    }
    default:
      return `<c r="${ref}"${style}/>`;
  }
}

/** The pane element(s) that freeze `rows` rows and `columns` columns. */
function frozenPaneXml(rows, columns) {
  if (!rows && !columns) return '';
  const first = cellRef(rows + 1, columns + 1);
  const selection = (pane, at) => `<selection pane="${pane}" activeCell="${at}" sqref="${at}"/>`;
  if (rows && columns) {
    return `<pane xSplit="${columns}" ySplit="${rows}" topLeftCell="${first}" activePane="bottomRight" state="frozen"/>`
      + selection('topRight', cellRef(1, columns + 1))
      + selection('bottomLeft', cellRef(rows + 1, 1))
      + selection('bottomRight', first);
  }
  if (rows) return `<pane ySplit="${rows}" topLeftCell="${first}" activePane="bottomLeft" state="frozen"/>${selection('bottomLeft', first)}`;
  return `<pane xSplit="${columns}" topLeftCell="${first}" activePane="topRight" state="frozen"/>${selection('topRight', first)}`;
}

const overlaps = (a, b) => a.row1 <= b.row2 && b.row1 <= a.row2 && a.column1 <= b.column2 && b.column1 <= a.column2;

class Sheet {
  constructor(book, name) {
    if (!name || name.length > 31 || /[\\/?*[\]:]/.test(name) || name.startsWith("'") || name.endsWith("'")) {
      throw new Error(`"${name}" is not a valid sheet name (1–31 characters, none of \\ / ? * [ ] :)`);
    }
    this.book = book;
    this.name = name;
    this.cells = new Map(); // row → Map(column → cell)
    this.columnWidths = new Map();
    this.rowHeights = new Map();
    this.merges = [];
    this.charts = [];
    this.ignored = [];
    this.frozen = { rows: 0, columns: 0 };
    this.print = null;
    this.gridlines = true;
    this.tabColor = null;
  }

  /**
   * @param {number} row @param {number} column
   * @param {string|number|null|{formula: string, value?: string|number}} value
   *   text → text cell; number → number cell; null/'' → empty (but styled) cell;
   *   { formula, value } → a formula with the result it has now (viewers that never recalculate show it)
   * @param {number} [style] from book.styles.add()
   */
  set(row, column, value, style = 0) {
    let cell;
    if (value === null || value === undefined || value === '') cell = { kind: 'blank' };
    else if (typeof value === 'number') cell = Number.isFinite(value) ? { kind: 'number', value } : { kind: 'blank' };
    else if (typeof value === 'object') {
      if (typeof value.formula !== 'string' || !value.formula) throw new Error('A formula cell needs { formula: "SUM(A1:A3)", value }');
      cell = { kind: 'formula', formula: value.formula, value: value.value };
    } else cell = { kind: 'string', index: this.book.strings.add(value) };
    cell.style = style;
    if (!this.cells.has(row)) this.cells.set(row, new Map());
    this.cells.get(row).set(column, cell);
    return this;
  }

  /** Width of a column in characters, as Excel shows it. */
  setWidth(column, characters) {
    this.columnWidths.set(column, characters);
    return this;
  }

  /** Height of a row in points. */
  setHeight(row, points) {
    this.rowHeights.set(row, points);
    return this;
  }

  merge(row1, column1, row2, column2) {
    const area = { row1, column1, row2, column2 };
    if (this.merges.some((other) => overlaps(other, area))) throw new Error('Merged ranges may not overlap');
    this.merges.push(area);
    return this;
  }

  freeze(rows, columns = 0) {
    this.frozen = { rows, columns };
    return this;
  }

  hideGridlines() {
    this.gridlines = false;
    return this;
  }

  setTabColor(rrggbb) {
    this.tabColor = rrggbb;
    return this;
  }

  /**
   * @param {object} [options]
   * @param {'portrait'|'landscape'} [options.orientation]
   * @param {boolean} [options.fitToWidth]  shrink to one page wide, any number of pages tall
   * @param {boolean} [options.centerHorizontally]
   * @param {[number, number]|null} [options.repeatRows]  first and last row printed on every page
   * @param {string|null} [options.footer]  Excel footer code, e.g. '&CPage &P of &N'
   */
  setPrint({ orientation = 'portrait', fitToWidth = true, centerHorizontally = true, repeatRows = null, footer = null } = {}) {
    this.print = { orientation, fitToWidth, centerHorizontally, repeatRows, footer };
    return this;
  }

  /** Stop Excel flagging `range` (e.g. 'B6:B14') with green "inconsistent formula" corners. */
  ignoreErrors(range, kinds) {
    for (const kind of kinds) if (!IGNORABLE_ERRORS.includes(kind)) throw new Error(`Unknown error kind "${kind}"`);
    this.ignored.push({ range, kinds });
    return this;
  }

  /**
   * Place a chart whose top-left corner is cell (row, column).
   * @param {{ xml: string, row: number, column: number, width: number, height: number, description?: string }} chart
   *   width and height in pixels; `xml` from barChartXml() / doughnutChartXml()
   */
  addChart(chart) {
    this.charts.push(chart);
    return this;
  }

  dimension() {
    let row1 = Infinity; let row2 = 0; let column1 = Infinity; let column2 = 0;
    for (const [row, cells] of this.cells) {
      row1 = Math.min(row1, row);
      row2 = Math.max(row2, row);
      for (const column of cells.keys()) {
        column1 = Math.min(column1, column);
        column2 = Math.max(column2, column);
      }
    }
    if (row2 === 0) return 'A1';
    return row1 === row2 && column1 === column2 ? cellRef(row1, column1) : `${cellRef(row1, column1)}:${cellRef(row2, column2)}`;
  }

  rowsXml() {
    const rows = [...new Set([...this.cells.keys(), ...this.rowHeights.keys()])].sort((a, b) => a - b);
    return rows.map((row) => {
      const height = this.rowHeights.get(row);
      const attributes = `r="${row}"${height ? ` ht="${height}" customHeight="1"` : ''}`;
      const cells = this.cells.get(row);
      if (!cells) return `<row ${attributes}/>`;
      const body = [...cells.keys()].sort((a, b) => a - b).map((column) => cellXml(row, column, cells.get(column))).join('');
      return `<row ${attributes}>${body}</row>`;
    }).join('');
  }

  /** @param {boolean} selected  the tab Excel opens on */
  xml(selected, hasDrawing) {
    const fit = this.print?.fitToWidth ? '<pageSetUpPr fitToPage="1"/>' : '';
    const tab = this.tabColor ? `<tabColor rgb="FF${this.tabColor}"/>` : '';
    const sheetPr = tab || fit ? `<sheetPr>${tab}${fit}</sheetPr>` : '';
    const view = `<sheetView${this.gridlines ? '' : ' showGridLines="0"'}${selected ? ' tabSelected="1"' : ''} workbookViewId="0">`
      + `${frozenPaneXml(this.frozen.rows, this.frozen.columns)}</sheetView>`;
    const columns = [...this.columnWidths.keys()].sort((a, b) => a - b)
      .map((column) => `<col min="${column}" max="${column}" width="${storedWidth(this.columnWidths.get(column))}" customWidth="1"/>`)
      .join('');
    const merges = this.merges.length
      ? `<mergeCells count="${this.merges.length}">${this.merges
        .map(({ row1, column1, row2, column2 }) => `<mergeCell ref="${cellRef(row1, column1)}:${cellRef(row2, column2)}"/>`).join('')}</mergeCells>`
      : '';

    const print = this.print;
    const printOptions = print?.centerHorizontally ? '<printOptions horizontalCentered="1"/>' : '';
    const margins = print
      ? '<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>'
      : '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>';
    const setup = print
      ? `<pageSetup paperSize="9"${print.fitToWidth ? ' fitToHeight="0"' : ''} orientation="${print.orientation}"/>`
      : '';
    const footer = print?.footer ? `<headerFooter><oddFooter>${escapeXml(print.footer)}</oddFooter></headerFooter>` : '';
    const ignored = this.ignored.length
      ? `<ignoredErrors>${this.ignored
        .map(({ range, kinds }) => `<ignoredError sqref="${range}" ${kinds.map((kind) => `${kind}="1"`).join(' ')}/>`).join('')}</ignoredErrors>`
      : '';

    return `${XML_HEADER}<worksheet xmlns="${MAIN}" xmlns:r="${REL_NS}">${sheetPr}`
      + `<dimension ref="${this.dimension()}"/><sheetViews>${view}</sheetViews><sheetFormatPr defaultRowHeight="15"/>`
      + `${columns ? `<cols>${columns}</cols>` : ''}<sheetData>${this.rowsXml()}</sheetData>${merges}`
      + `${printOptions}${margins}${setup}${footer}${ignored}${hasDrawing ? '<drawing r:id="rId1"/>' : ''}</worksheet>`;
  }
}

/** The drawing part that places a sheet's charts (each anchored to a cell, sized in pixels). */
function drawingXml(charts) {
  const anchors = charts.map((chart, i) => {
    const description = chart.description ? ` descr="${escapeXml(chart.description)}"` : '';
    return '<xdr:oneCellAnchor>'
      + `<xdr:from><xdr:col>${chart.column - 1}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${chart.row - 1}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>`
      + `<xdr:ext cx="${emu(chart.width)}" cy="${emu(chart.height)}"/>`
      + '<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr>'
      + `<xdr:cNvPr id="${i + 2}" name="Chart ${i + 1}"${description}/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>`
      + '<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>'
      + '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">'
      + `<c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="${REL_NS}" r:id="rId${i + 1}"/>`
      + '</a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:oneCellAnchor>';
  });
  return `${XML_HEADER}<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" `
    + `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">${anchors.join('')}</xdr:wsDr>`;
}

export class Workbook {
  /**
   * @param {object} [properties]
   * @param {string} [properties.title]   document title (File → Info)
   * @param {string} [properties.subject]
   * @param {string} [properties.creator]
   * @param {Date} [properties.created]
   */
  constructor({ title = '', subject = '', creator = 'ATT', created = new Date() } = {}) {
    this.properties = { title, subject, creator, created };
    this.styles = new StyleBook();
    this.strings = new SharedStrings();
    this.sheets = [];
  }

  addSheet(name) {
    if (this.sheets.some((sheet) => sheet.name.toLowerCase() === String(name).toLowerCase())) {
      throw new Error(`There is already a sheet called "${name}"`);
    }
    const sheet = new Sheet(this, name);
    this.sheets.push(sheet);
    return sheet;
  }

  /** @returns {{ name: string, data: string }[]} every part of the package, [Content_Types].xml first */
  parts() {
    if (!this.sheets.length) throw new Error('A workbook needs at least one sheet');
    const parts = [];
    const overrides = [];
    const add = (name, data, contentType) => {
      parts.push({ name, data });
      if (contentType) overrides.push(`<Override PartName="/${name}" ContentType="${contentType}"/>`);
    };

    const { title, subject, creator, created } = this.properties;
    const stamp = created.toISOString().replace(/\.\d{3}Z$/, 'Z');

    add('_rels/.rels', relationships([
      relationship('rId1', 'officeDocument', 'xl/workbook.xml'),
      `<Relationship Id="rId2" Type="${PACKAGE_REL}/metadata/core-properties" Target="docProps/core.xml"/>`,
      relationship('rId3', 'extended-properties', 'docProps/app.xml'),
    ]));
    add('docProps/app.xml', `${XML_HEADER}<Properties xmlns="${OFFICE}/extended-properties" `
      + `xmlns:vt="${OFFICE}/docPropsVTypes"><Application>ATT</Application></Properties>`, TYPE.app);
    add('docProps/core.xml', `${XML_HEADER}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" `
      + 'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" '
      + 'xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
      + `${title ? `<dc:title>${escapeXml(title)}</dc:title>` : ''}${subject ? `<dc:subject>${escapeXml(subject)}</dc:subject>` : ''}`
      + `<dc:creator>${escapeXml(creator)}</dc:creator><cp:lastModifiedBy>${escapeXml(creator)}</cp:lastModifiedBy>`
      + `<dcterms:created xsi:type="dcterms:W3CDTF">${stamp}</dcterms:created>`
      + `<dcterms:modified xsi:type="dcterms:W3CDTF">${stamp}</dcterms:modified></cp:coreProperties>`, TYPE.core);

    // Worksheets, with the drawing and chart parts they own.
    let chartNumber = 0;
    let drawingNumber = 0;
    this.sheets.forEach((sheet, i) => {
      const hasDrawing = sheet.charts.length > 0;
      if (hasDrawing) {
        drawingNumber += 1;
        const links = sheet.charts.map((chart, c) => {
          chartNumber += 1;
          add(`xl/charts/chart${chartNumber}.xml`, chart.xml, TYPE.chart);
          return relationship(`rId${c + 1}`, 'chart', `../charts/chart${chartNumber}.xml`);
        });
        add(`xl/drawings/drawing${drawingNumber}.xml`, drawingXml(sheet.charts), TYPE.drawing);
        add(`xl/drawings/_rels/drawing${drawingNumber}.xml.rels`, relationships(links));
        add(`xl/worksheets/_rels/sheet${i + 1}.xml.rels`, relationships([relationship('rId1', 'drawing', `../drawings/drawing${drawingNumber}.xml`)]));
      }
      add(`xl/worksheets/sheet${i + 1}.xml`, sheet.xml(i === 0, hasDrawing), TYPE.worksheet);
    });

    const names = this.sheets.flatMap((sheet, i) => (sheet.print?.repeatRows
      ? [`<definedName name="_xlnm.Print_Titles" localSheetId="${i}">${escapeXml(sheetRef(sheet.name))}!$${sheet.print.repeatRows[0]}:$${sheet.print.repeatRows[1]}</definedName>`]
      : []));
    add('xl/workbook.xml', `${XML_HEADER}<workbook xmlns="${MAIN}" xmlns:r="${REL_NS}"><workbookPr defaultThemeVersion="124226"/>`
      + '<bookViews><workbookView xWindow="240" yWindow="15" windowWidth="16095" windowHeight="9660" activeTab="0"/></bookViews>'
      + `<sheets>${this.sheets.map((sheet, i) => `<sheet name="${escapeXml(sheet.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>`
      + `${names.length ? `<definedNames>${names.join('')}</definedNames>` : ''}<calcPr calcId="124519" fullCalcOnLoad="1"/></workbook>`, TYPE.workbook);

    const count = this.sheets.length;
    add('xl/_rels/workbook.xml.rels', relationships([
      ...this.sheets.map((_, i) => relationship(`rId${i + 1}`, 'worksheet', `worksheets/sheet${i + 1}.xml`)),
      relationship(`rId${count + 1}`, 'theme', 'theme/theme1.xml'),
      relationship(`rId${count + 2}`, 'styles', 'styles.xml'),
      relationship(`rId${count + 3}`, 'sharedStrings', 'sharedStrings.xml'),
    ]));
    add('xl/styles.xml', this.styles.xml(), TYPE.styles);
    add('xl/theme/theme1.xml', `${XML_HEADER}${OFFICE_THEME_XML}`, TYPE.theme);
    add('xl/sharedStrings.xml', this.strings.xml(), TYPE.strings);

    const contentTypes = `${XML_HEADER}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + `<Default Extension="xml" ContentType="application/xml"/>${overrides.join('')}</Types>`;
    return [{ name: '[Content_Types].xml', data: contentTypes }, ...parts];
  }

  /** @param {{ compress?: boolean, date?: Date }} [options] @returns {Promise<Uint8Array>} */
  toBytes(options) {
    return zip(this.parts(), options);
  }
}
