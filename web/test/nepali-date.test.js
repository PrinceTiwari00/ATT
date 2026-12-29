import test from 'node:test';
import assert from 'node:assert/strict';
import {
  adToBsParts,
  formatBsDate,
  bsToAdIso,
  bsMonthRange,
  formatDatePair,
  daysInBsMonth,
  wholeBsMonth,
} from '../src/lib/nepaliDate.js';

test('the browser date helper converts and displays BS together with Gregorian dates', () => {
  assert.deepEqual(adToBsParts('2026-10-11'), { year: 2083, month: 6, day: 25, weekday: 0 });
  assert.equal(bsToAdIso(2083, 1, 1), '2026-04-14');
  assert.equal(formatDatePair('2026-10-11'), '25 Aswin 2083 BS · 11 Oct 2026 AD');
});

test('BS month helpers respect month length and reject impossible dates', () => {
  assert.equal(daysInBsMonth(2083, 6), 31);
  assert.deepEqual(bsMonthRange(2083, 6), { from: '2026-09-17', to: '2026-10-17', days: 31 });
  assert.throws(() => bsToAdIso(2083, 6, 32), RangeError);
});

test('dates outside the BS table are rejected instead of converted to a wrong BS date', () => {
  // The converter package wraps around: 1900-01-01 used to read as 8 Shrawan 2043 BS.
  assert.equal(adToBsParts('1900-01-01'), null);
  assert.equal(adToBsParts('1943-04-13'), null); // the day before 1 Baisakh 2000
  assert.equal(adToBsParts('1943-04-14').year, 2000);
  assert.equal(adToBsParts('2034-04-13').day, 30); // 30 Chaitra 2090, the last supported day
  assert.equal(adToBsParts('2034-04-14'), null);
});

test('formatBsDate prints supported dates as before and leaves unsupported ones untouched', () => {
  assert.equal(formatBsDate('2026-04-15'), '02 Baisakh 2083');
  assert.equal(formatBsDate('2026-04-15', { short: true }), '02 Bai 2083'); // short = 3-letter month, unchanged
  assert.equal(formatBsDate('2026-4-5'), '22 Chaitra 2082'); // unpadded input is still understood
  assert.equal(formatBsDate('1943-04-14'), '01 Baisakh 2000'); // first supported day
  assert.equal(formatBsDate('2034-04-13'), '30 Chaitra 2090'); // last supported day
  // not "08 Shrawan 2043" — the converter's wrap-around answer for 1900-01-01
  assert.equal(formatBsDate('1900-01-01'), '1900-01-01');
  assert.equal(formatBsDate('1943-04-13'), '1943-04-13');
  assert.equal(formatBsDate('2034-04-14'), '2034-04-14');
  assert.equal(formatBsDate(''), '');
  assert.equal(formatBsDate(null), '');
});

test('wholeBsMonth recognises exactly one complete BS month', () => {
  assert.deepEqual(wholeBsMonth('2026-04-14', '2026-05-14'), { year: 2083, month: 1 });
  assert.equal(wholeBsMonth('2026-04-15', '2026-05-14'), null);
  assert.equal(wholeBsMonth('2026-04-14', '2026-05-13'), null);
  assert.equal(wholeBsMonth('2026-04-14', '2026-06-14'), null);
  assert.equal(wholeBsMonth('1900-01-01', '1900-01-31'), null);
});
