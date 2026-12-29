import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_REPORT_DAYS,
  addDaysIso,
  currentMonthRange,
  daysInRange,
  lastDaysRange,
  monthRange,
  previousMonthRange,
  rangeProblem,
  sameRange,
  withFrom,
  withTo,
} from '../src/lib/reportRange.js';

test('day arithmetic stays on the calendar across month, year, leap-day and DST boundaries', () => {
  assert.equal(addDaysIso('2026-10-10', 1), '2026-10-11');
  assert.equal(addDaysIso('2026-12-31', 1), '2027-01-01');
  assert.equal(addDaysIso('2028-02-28', 1), '2028-02-29');
  assert.equal(addDaysIso('2026-03-01', -1), '2026-02-28');
  assert.equal(addDaysIso('2026-03-07', 1), '2026-03-08'); // US spring-forward
  assert.equal(addDaysIso('2026-11-01', -1), '2026-10-31'); // US fall-back
  assert.equal(daysInRange('2026-04-14', '2026-04-14'), 1);
  assert.equal(daysInRange('2026-04-14', '2026-05-14'), 31);
  assert.equal(daysInRange('2026-03-01', '2026-03-31'), 31);
  assert.equal(daysInRange('2026-01-01', '2026-12-31'), 365);
});

test('BS month presets cover the whole month, including days still to come', () => {
  // 20 Baisakh 2083 BS
  assert.deepEqual(currentMonthRange('2026-05-03'), { from: '2026-04-14', to: '2026-05-14' });
  // first and last day of a month map to the same month
  assert.deepEqual(currentMonthRange('2026-04-14'), { from: '2026-04-14', to: '2026-05-14' });
  assert.deepEqual(currentMonthRange('2026-05-14'), { from: '2026-04-14', to: '2026-05-14' });
  // Baisakh 2083 is preceded by Chaitra 2082 (30 days), i.e. the previous BS YEAR
  assert.deepEqual(previousMonthRange('2026-05-03'), { from: '2026-03-15', to: '2026-04-13' });
  // …and within the same year it is simply the month before: Jestha 2083 → Baisakh 2083
  assert.deepEqual(previousMonthRange('2026-05-20'), { from: '2026-04-14', to: '2026-05-14' });
  assert.deepEqual(monthRange(2083, 6), { from: '2026-09-17', to: '2026-10-17' });
  // outside the supported BS table → no preset rather than a wrong one
  assert.equal(currentMonthRange('1900-01-01'), null);
  assert.equal(previousMonthRange('1943-04-20'), null); // Baisakh 2000 has no month before it
  assert.equal(currentMonthRange('not a date'), null);
});

test('"last N days" ends today and includes it', () => {
  assert.deepEqual(lastDaysRange(7, '2026-05-10'), { from: '2026-05-04', to: '2026-05-10' });
  assert.equal(daysInRange(...Object.values(lastDaysRange(7, '2026-05-10'))), 7);
  assert.deepEqual(lastDaysRange(30, '2026-03-05'), { from: '2026-02-04', to: '2026-03-05' });
  assert.deepEqual(lastDaysRange(1, '2026-05-10'), { from: '2026-05-10', to: '2026-05-10' });
});

test('editing one end of the range drags the other along instead of inverting it', () => {
  const range = { from: '2026-04-14', to: '2026-05-14' };
  assert.deepEqual(withFrom(range, '2026-04-20'), { from: '2026-04-20', to: '2026-05-14' });
  assert.deepEqual(withFrom(range, '2026-06-01'), { from: '2026-06-01', to: '2026-06-01' });
  assert.deepEqual(withTo(range, '2026-05-01'), { from: '2026-04-14', to: '2026-05-01' });
  assert.deepEqual(withTo(range, '2026-03-01'), { from: '2026-03-01', to: '2026-03-01' });
  assert.equal(sameRange(range, { from: '2026-04-14', to: '2026-05-14' }), true);
  assert.equal(sameRange(range, { from: '2026-04-14', to: '2026-05-13' }), false);
  assert.equal(sameRange(null, range), false);
});

test('rangeProblem explains what cannot be reported, and accepts the limits', () => {
  assert.equal(rangeProblem('2026-04-14', '2026-05-14'), null);
  assert.equal(rangeProblem('2026-04-14', '2026-04-14'), null);
  assert.match(rangeProblem('2026-05-14', '2026-04-14'), /before the start/);
  assert.match(rangeProblem('1900-01-01', '1900-01-10'), /2000 and 2090 BS/);
  assert.match(rangeProblem('2026-04-14', 'nonsense'), /2000 and 2090 BS/);
  const longest = addDaysIso('2026-01-01', MAX_REPORT_DAYS - 1);
  assert.equal(rangeProblem('2026-01-01', longest), null);
  assert.match(rangeProblem('2026-01-01', addDaysIso(longest, 1)), /366 days or fewer/);
});
