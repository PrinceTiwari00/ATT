/**
 * Small XML helpers shared by the .xlsx writer. Pure functions, no DOM.
 */

export const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

/** Everything XML 1.0 allows in text: tab, LF, CR, and the printable planes (no controls, no lone surrogates). */
const NOT_ALLOWED_IN_XML = /[^\x09\x0A\x0D\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;

/**
 * Text that is safe inside an XML document. Names arrive from a fingerprint
 * terminal, which can hand over stray control bytes; one of those in a cell
 * makes Excel declare the whole file corrupt, so they are dropped. Line breaks
 * become plain LF (what a cell break is in a workbook).
 */
export function cleanText(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n').replace(NOT_ALLOWED_IN_XML, '');
}

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

export function escapeXml(value) {
  return cleanText(value).replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

/** 1 → 'A', 26 → 'Z', 27 → 'AA' */
export function columnName(column) {
  let name = '';
  for (let n = column; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

/** (row 5, column 2) → 'B5', or '$B$5' when absolute. Rows and columns are 1-based. */
export function cellRef(row, column, absolute = false) {
  return absolute ? `$${columnName(column)}$${row}` : `${columnName(column)}${row}`;
}

export function rangeRef(row1, column1, row2, column2, absolute = false) {
  return `${cellRef(row1, column1, absolute)}:${cellRef(row2, column2, absolute)}`;
}

/** A sheet name as formulas spell it: bare when plain, else 'quoted' with '' for a quote. */
export function sheetRef(name) {
  return /^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) && !/^[A-Za-z]{1,3}[0-9]+$/.test(name)
    ? name
    : `'${name.replace(/'/g, "''")}'`;
}

/** Pixels → English Metric Units, the unit drawings are placed in. */
export const emu = (pixels) => Math.round(pixels * 9525);
