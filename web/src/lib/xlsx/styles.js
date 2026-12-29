/**
 * Cell styles for the .xlsx writer.
 *
 * A style is described once, in words ({ bold: true, border: true, align: 'center' }),
 * and the book hands back the index the cell XML refers to. Identical fonts,
 * fills, borders and formats are stored once, like Excel does.
 */
import { XML_HEADER, escapeXml } from './xml.js';

const FONT_NAME = 'Calibri';
const BASE_SIZE = 11;

/** Excel's built-in number formats; anything else becomes a custom format (id 164 up). */
const BUILT_IN_FORMATS = { General: 0, '0': 1, '0.00': 2, '#,##0': 3, '#,##0.00': 4, '0%': 9, '0.00%': 10 };

const THIN = '<border><left style="thin"><color auto="1"/></left><right style="thin"><color auto="1"/></right>'
  + '<top style="thin"><color auto="1"/></top><bottom style="thin"><color auto="1"/></bottom><diagonal/></border>';
const NO_BORDER = '<border><left/><right/><top/><bottom/><diagonal/></border>';

function fontXml({ bold = false, italic = false, size = BASE_SIZE, color = null } = {}) {
  return `<font>${bold ? '<b/>' : ''}${italic ? '<i/>' : ''}<sz val="${size}"/>`
    + `<color ${color ? `rgb="FF${color}"` : 'theme="1"'}/><name val="${FONT_NAME}"/><family val="2"/><scheme val="minor"/></font>`;
}

const fillXml = (color) => `<fill><patternFill patternType="solid"><fgColor rgb="FF${color}"/><bgColor indexed="64"/></patternFill></fill>`;

export class StyleBook {
  constructor() {
    this.fonts = [fontXml()];
    // Excel insists on the first two fills being "none" and "gray125".
    this.fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>'];
    this.borders = [NO_BORDER];
    this.formats = []; // custom number formats, in id order
    this.cellFormats = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'];
    this.byKey = new Map();
  }

  /** Index of `item` in `list`, appended when it is new. */
  static slot(list, item) {
    const found = list.indexOf(item);
    if (found >= 0) return found;
    list.push(item);
    return list.length - 1;
  }

  /**
   * @param {object} style
   * @param {boolean} [style.bold] @param {boolean} [style.italic]
   * @param {number} [style.size] points @param {string} [style.color] RRGGBB text colour
   * @param {string} [style.fill] RRGGBB background
   * @param {boolean} [style.border] thin black box around the cell
   * @param {'left'|'center'|'right'} [style.align] @param {'top'|'center'|'bottom'} [style.valign]
   * @param {boolean} [style.wrap]
   * @param {string} [style.format] number format, e.g. '0' or '0.0%'
   * @returns {number} style index for a cell
   */
  add(style = {}) {
    const key = JSON.stringify(style, Object.keys(style).sort());
    if (this.byKey.has(key)) return this.byKey.get(key);

    const fontId = StyleBook.slot(this.fonts, fontXml(style));
    const fillId = style.fill ? StyleBook.slot(this.fills, fillXml(style.fill)) : 0;
    const borderId = style.border ? StyleBook.slot(this.borders, THIN) : 0;

    let formatId = 0;
    if (style.format) {
      if (style.format in BUILT_IN_FORMATS) formatId = BUILT_IN_FORMATS[style.format];
      else formatId = 164 + StyleBook.slot(this.formats, style.format);
    }

    const alignment = style.align || style.valign || style.wrap
      ? `<alignment${style.align ? ` horizontal="${style.align}"` : ''}${style.valign ? ` vertical="${style.valign}"` : ''}${style.wrap ? ' wrapText="1"' : ''}/>`
      : '';
    const applied = [
      fontId ? ' applyFont="1"' : '',
      fillId ? ' applyFill="1"' : '',
      borderId ? ' applyBorder="1"' : '',
      formatId ? ' applyNumberFormat="1"' : '',
      alignment ? ' applyAlignment="1"' : '',
    ].join('');
    const open = `<xf numFmtId="${formatId}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0"${applied}`;
    this.cellFormats.push(alignment ? `${open}>${alignment}</xf>` : `${open}/>`);

    const index = this.cellFormats.length - 1;
    this.byKey.set(key, index);
    return index;
  }

  xml() {
    const formats = this.formats.length
      ? `<numFmts count="${this.formats.length}">${this.formats
        .map((code, i) => `<numFmt numFmtId="${164 + i}" formatCode="${escapeXml(code)}"/>`).join('')}</numFmts>`
      : '';
    return `${XML_HEADER}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
      + formats
      + `<fonts count="${this.fonts.length}">${this.fonts.join('')}</fonts>`
      + `<fills count="${this.fills.length}">${this.fills.join('')}</fills>`
      + `<borders count="${this.borders.length}">${this.borders.join('')}</borders>`
      + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
      + `<cellXfs count="${this.cellFormats.length}">${this.cellFormats.join('')}</cellXfs>`
      + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
      + '<dxfs count="0"/>'
      + '<tableStyles count="0" defaultTableStyle="TableStyleMedium9" defaultPivotStyle="PivotStyleLight16"/>'
      + '</styleSheet>';
  }
}
