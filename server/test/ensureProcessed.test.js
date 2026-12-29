/**
 * REGRESSION — "today" must be the local calendar day, even very early in the morning.
 *
 * Before the fix, ensureProcessed() derived today from toISOString(). In a zone
 * east of UTC, e.g. Asia/Kathmandu (UTC+05:45), at 03:00 local the UTC date is
 * still YESTERDAY, so the clamp dropped today and today's summary was never
 * rebuilt. This test pins the clock at 03:00 local on 10 Oct 2026 and asks for
 * that day.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.ATT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'att-ensure-'));
process.env.ZK_MODE = 'mock';

const { migrate } = require('../src/db/migrate');
const { getDb } = require('../src/db/connection');
const { ensureProcessed, recomputeDate, recomputeTeacherDate } = require('../src/services/processor');
const { readCalendar } = require('../src/services/calendar');
const { eachDay } = require('../src/lib/localDate');

migrate();
const db = getDb();

test('ensureProcessed rebuilds TODAY at 03:00 local, before the 05:45 Kathmandu boundary', (t) => {
  db.prepare(
    `INSERT INTO shifts (name, start_time, end_time, grace_period_minutes, is_default)
     VALUES ('School day', '08:00', '16:00', 10, 1)`
  ).run();
  const teacherId = db
    .prepare(
      `INSERT INTO teachers (zk_user_id, full_name, department, designation, status)
       VALUES ('501', 'Early Bird', 'General', 'Teacher', 'active')`
    )
    .run().lastInsertRowid;
  for (const punch of ['2026-10-10T07:55:00', '2026-10-10T16:05:00']) {
    db.prepare(
      `INSERT INTO attendance_logs (teacher_id, zk_user_id, device_sn, punch_time, punch_type, source)
       VALUES (?, '501', 'TEST-SN', ?, 0, 'device')`
    ).run(teacherId, punch);
  }

  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 9, 10, 3, 0) });
  try {
    // Nothing has been processed for 10 Oct yet.
    assert.equal(
      db.prepare('SELECT COUNT(*) c FROM processed_attendance WHERE work_date = ?').get('2026-10-10').c,
      0
    );

    ensureProcessed('2026-10-10', '2026-10-10');

    const row = db
      .prepare('SELECT * FROM processed_attendance WHERE teacher_id = ? AND work_date = ?')
      .get(teacherId, '2026-10-10');
    assert.ok(row, 'today (2026-10-10) must be processed, not clamped away to 2026-10-09');
    assert.equal(row.punch_count, 2);
    assert.equal(row.status, 'on_time');
  } finally {
    t.mock.timers.reset();
  }
});

test('ensureProcessed never materializes a day after today', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 9, 10, 3, 0) });
  try {
    ensureProcessed('2026-10-11', '2026-10-12');
    assert.equal(
      db.prepare('SELECT COUNT(*) c FROM processed_attendance WHERE work_date >= ?').get('2026-10-11').c,
      0
    );
  } finally {
    t.mock.timers.reset();
  }
});

/**
 * ensureProcessed() looks up "who punched on each day" for the whole window with
 * ONE index range scan instead of one full-table scan per day (a year-long
 * report was spending seconds there). That shortcut must change nothing: after
 * it runs, every kind of stale day it is meant to heal has to look exactly like a
 * from-scratch rebuild of the same days.
 */
test('the one-query punch lookup heals every kind of stale day exactly like a rebuild from scratch', (t) => {
  if (!db.prepare('SELECT 1 FROM shifts WHERE is_default = 1').get()) {
    db.prepare(
      `INSERT INTO shifts (name, start_time, end_time, grace_period_minutes, is_default)
       VALUES ('School day', '08:00', '16:00', 10, 1)`
    ).run();
  }
  const addTeacher = (zk, name, pattern) =>
    Number(
      db
        .prepare(
          `INSERT INTO teachers (zk_user_id, full_name, department, designation, status, employment_type, working_days)
           VALUES (?, ?, 'General', 'Teacher', 'active', ?, ?)`
        )
        .run(zk, name, pattern ? 'part_time' : 'full_time', pattern ? JSON.stringify(pattern) : null).lastInsertRowid
    );
  const full = addTeacher('601', 'Batch Full', null);
  const mwf = addTeacher('602', 'Batch Mon-Wed-Fri', [1, 3, 5]);
  const left = addTeacher('603', 'Batch Left The School', null);
  const zkOf = { [full]: '601', [mwf]: '602', [left]: '603' };
  const punch = (id, stamp) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO attendance_logs (teacher_id, zk_user_id, device_sn, punch_time, punch_type, source)
         VALUES (?, ?, 'TEST-SN', ?, 0, 'device')`
      )
      .run(id, zkOf[id], stamp);
  const weekday = (key) => new Date(`${key}T00:00:00`).getDay();
  const FROM = '2026-09-01'; // Tuesday
  const TO = '2026-09-30';
  const days = [...eachDay(FROM, TO)];

  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 9, 10, 3, 0) });
  try {
    // Ordinary attendance for September.
    for (const day of days) {
      const dow = weekday(day);
      if (dow >= 1 && dow <= 5 && day !== '2026-09-08' && day !== '2026-09-09') {
        punch(full, `${day}T08:00:00`);
        punch(full, `${day}T16:00:00`);
      }
      if ([1, 3, 5].includes(dow) && day !== '2026-09-14') {
        punch(mwf, `${day}T08:05:00`);
        punch(mwf, `${day}T16:00:00`);
      }
    }
    punch(full, '2026-09-05T08:30:00'); // Saturday: work on a weekly off
    punch(mwf, '2026-09-15T09:00:00'); // Tuesday: not one of their days
    punch(full, '2026-09-10T23:59:59'); // last second of a day…
    punch(full, '2026-09-11T00:00:00'); // …and the first second of the next
    punch(left, '2026-09-02T08:00:00');
    punch(left, '2026-09-03T08:00:00');
    punch(mwf, `${FROM}T00:00:00`); // the very first second of the window, on a day that is not theirs

    // Days built BEFORE some of their punches existed ("absent" rows that are now wrong).
    for (const day of ['2026-09-08', '2026-09-09', '2026-09-12']) recomputeDate(day);
    for (const stamp of ['2026-09-09T08:00:00', '2026-09-09T16:00:00']) punch(full, stamp);
    // A zero-punch row left by an older rule on a day that is not their weekday…
    recomputeTeacherDate(mwf, '2026-09-22', readCalendar()); // Tuesday
    // …and an absence on a closure day for someone who has since left.
    recomputeTeacherDate(left, '2026-09-12', readCalendar()); // Saturday
    db.prepare("UPDATE teachers SET status = 'inactive' WHERE id = ?").run(left);

    ensureProcessed(FROM, TO);

    const snapshot = () =>
      db
        .prepare(
          `SELECT p.teacher_id, p.work_date, p.check_in, p.check_out, p.punch_count, p.late_minutes,
                  p.early_minutes, p.work_minutes, p.status, p.shift_id
           FROM processed_attendance p JOIN teachers t ON t.id = p.teacher_id
           WHERE t.status = 'active' AND p.work_date BETWEEN ? AND ?
           ORDER BY p.teacher_id, p.work_date`
        )
        .all(FROM, TO)
        .map((row) => ({ ...row }));
    const healed = snapshot();
    const rowOf = (id, day) => healed.find((row) => row.teacher_id === id && row.work_date === day);

    // Spot checks: each kind of staleness was repaired.
    assert.equal(rowOf(full, '2026-09-09').punch_count, 2, 'punches that arrived after the day was built');
    assert.equal(rowOf(full, '2026-09-09').status, 'on_time');
    assert.equal(rowOf(full, '2026-09-08').status, 'absent');
    assert.equal(rowOf(full, '2026-09-05').punch_count, 1, 'work on a weekly off keeps its row');
    assert.equal(rowOf(full, '2026-09-10').check_out, '2026-09-10T23:59:59');
    assert.equal(rowOf(full, '2026-09-11').check_in, '2026-09-11T00:00:00');
    assert.equal(rowOf(mwf, '2026-09-22'), undefined, 'a stale absence on a day outside their pattern is removed');
    assert.equal(rowOf(mwf, '2026-09-15').punch_count, 1, 'an off-pattern punch is kept');
    assert.equal(rowOf(mwf, FROM).check_in, `${FROM}T00:00:00`, 'a punch at 00:00:00 on the first day of the window counts');
    assert.equal(rowOf(mwf, '2026-09-14').status, 'absent');
    assert.equal(
      db.prepare('SELECT COUNT(*) c FROM processed_attendance WHERE teacher_id = ? AND work_date = ?').get(left, '2026-09-12').c,
      0,
      'a closure-day absence of a deactivated profile is removed'
    );

    // The whole window equals what rebuilding every day from the raw ledger gives.
    db.prepare(
      `DELETE FROM processed_attendance
       WHERE work_date BETWEEN ? AND ? AND teacher_id IN (SELECT id FROM teachers WHERE status = 'active')`
    ).run(FROM, TO);
    for (const day of days) recomputeDate(day);
    assert.deepEqual(healed, snapshot());
  } finally {
    t.mock.timers.reset();
  }
});
