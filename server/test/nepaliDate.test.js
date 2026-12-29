const test = require('node:test');
const assert = require('node:assert/strict');
const {
  adToBs,
  bsToAdKey,
  bsMonthRange,
  daysInBsMonth,
  formatBsDate,
  wholeBsMonth,
  bsRangeLabel,
} = require('../src/lib/nepaliDate');

test('known Gregorian dates convert to Bikram Sambat and back', () => {
  assert.deepEqual(adToBs('2026-10-11'), { year: 2083, month: 6, day: 25, weekday: 0 });
  assert.equal(bsToAdKey(2083, 1, 1), '2026-04-14');
  assert.equal(formatBsDate('2026-10-11'), '25 Aswin 2083 BS');
});

test('BS month range uses the right variable-length calendar month', () => {
  const period = bsMonthRange(2083, 6);
  assert.equal(period.monthName, 'Aswin');
  assert.equal(period.from, '2026-09-17');
  assert.equal(period.to, '2026-10-17');
  assert.equal(period.days, 31);
  assert.equal(daysInBsMonth(2083, 12), 30);
});

test('invalid BS dates and unsupported years are rejected', () => {
  assert.throws(() => bsToAdKey(2083, 6, 32), RangeError);
  assert.throws(() => bsMonthRange(2091, 1), RangeError);
  assert.equal(adToBs('not-a-date'), null);
});

test('dates outside the BS table are rejected, not converted to a wrong BS date', () => {
  // nepali-date-converter wraps around instead of failing: 1900-01-01 used to
  // come back as 8 Shrawan 2043 BS, which would let a bogus custom range "work".
  assert.equal(adToBs('1900-01-01'), null);
  assert.equal(adToBs('1943-04-13'), null); // the day before 1 Baisakh 2000
  assert.equal(adToBs('1943-04-14').year, 2000); // first supported day
  assert.equal(adToBs('1943-04-14').day, 1);
  assert.equal(adToBs('2034-04-13').year, 2090); // last supported day: 30 Chaitra 2090
  assert.equal(adToBs('2034-04-13').month, 12);
  assert.equal(adToBs('2034-04-13').day, 30);
  assert.equal(adToBs('2034-04-14'), null);
  assert.equal(adToBs('2100-01-01'), null);
});

test('every BS month is contiguous with the next one across the whole supported table', () => {
  let previousEnd = null;
  for (let year = 2000; year <= 2090; year += 1) {
    for (let month = 1; month <= 12; month += 1) {
      const range = bsMonthRange(year, month);
      if (previousEnd) {
        const [y, m, d] = previousEnd.split('-').map(Number);
        const next = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
        assert.equal(range.from, next, `${year}-${month} must start the day after the previous month ends`);
      }
      assert.equal(adToBs(range.from).day, 1);
      assert.equal(adToBs(range.to).day, range.days);
      previousEnd = range.to;
    }
  }
});

test('wholeBsMonth recognises exactly one complete BS month', () => {
  assert.deepEqual(wholeBsMonth('2026-04-14', '2026-05-14'), { year: 2083, month: 1 });
  assert.deepEqual(wholeBsMonth('2026-09-17', '2026-10-17'), { year: 2083, month: 6 });
  assert.equal(wholeBsMonth('2026-04-15', '2026-05-14'), null); // starts on the 2nd
  assert.equal(wholeBsMonth('2026-04-14', '2026-05-13'), null); // ends a day early
  assert.equal(wholeBsMonth('2026-04-14', '2026-06-14'), null); // two months
  assert.equal(wholeBsMonth('1900-01-01', '1900-01-31'), null); // outside the table
});

test('bsRangeLabel reads naturally for a month, part of a month and a longer span', () => {
  assert.equal(bsRangeLabel('2026-04-14', '2026-05-14'), 'Baisakh 2083 BS');
  assert.equal(bsRangeLabel('2026-04-18', '2026-04-25'), '5–12 Baisakh 2083 BS');
  assert.equal(bsRangeLabel('2026-04-18', '2026-04-18'), '5 Baisakh 2083 BS');
  assert.equal(bsRangeLabel('2026-10-10', '2026-10-25'), '24 Aswin – 8 Kartik 2083 BS');
  assert.equal(bsRangeLabel('2027-04-13', '2027-04-14'), '30 Chaitra 2083 – 1 Baisakh 2084 BS');
  assert.equal(bsRangeLabel('2026-04-14', '2026-06-14'), '1 Baisakh – 31 Jestha 2083 BS');
  // Never throws: an unconvertible range falls back to the Gregorian keys.
  assert.equal(bsRangeLabel('1900-01-01', '1900-01-02'), '1900-01-01 to 1900-01-02');
});
