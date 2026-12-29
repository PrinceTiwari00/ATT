/**
 * Hand a file to the browser as a download.
 *
 * The anchor is attached to the page while it is clicked and the object URL is
 * released a moment later — revoking it synchronously can cancel the download
 * in some browsers.
 */
export function downloadBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  const anchor = Object.assign(document.createElement('a'), { href: url, download: filename });
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * A text file (CSV by default). A UTF-8 byte-order mark is written first so
 * Excel reads Nepali / accented names correctly.
 */
export function downloadTextFile(filename, text, type = 'text/csv;charset=utf-8') {
  downloadBlob(filename, new Blob(['\uFEFF', text], { type }));
}

/** Binary bytes — an .xlsx workbook, say. No byte-order mark: it would corrupt the file. */
export function downloadBytes(filename, bytes, type) {
  downloadBlob(filename, new Blob([bytes], { type }));
}
