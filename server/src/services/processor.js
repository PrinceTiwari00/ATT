/**
 * ─────────────────────────────────────────────────────────────────────────────
 *  LOG PROCESSING ENGINE  (spec § B.3)
 * ─────────────────────────────────────────────────────────────────────────────
 *  Groups each day's raw punches per teacher and materializes ONE row in
 *  processed_attendance: first punch → check-in, last punch → check-out,
 *  late/early metrics, and final status via the pure algorithm in
 *  utils/attendanceLogic.js.
 *
 *  Idempotent & rebuildable: rows are upserted, and recompute*() can rebuild
 *  any date/range from the raw ledger at any time.
 * ─────────────────────────────────────────────────────────────────────────────
 */
const { getDb } = require('../db/connection');
const { evaluateDay } = require('../utils/attendanceLogic');
const { todayStr } = require('../zk/deviceContract');
const { todayKey, eachDay, addDays } = require('../lib/localDate');
const { readCalendar, isWorkingDate, isTeacherExpectedDate } = require('./calendar');
const {
  getDefaultShift,
  resolveShift,
  resolveShiftDetails,
} = require('./shiftCalendar');

/**
 * Recompute one (teacher, date) — the atomic unit of the engine.
 * `calendar` may be passed in by a caller that already read it (recomputeDate
 * loops over the whole roster and must not re-read the rules per person).
 */
function recomputeTeacherDate(teacherId, workDate, calendar = readCalendar()) {
  const db = getDb();
  const teacher = db.prepare('SELECT * FROM teachers WHERE id = ?').get(teacherId);
  if (!teacher) return null;

  const punches = db
    .prepare(
      `SELECT punch_time FROM attendance_logs
       WHERE teacher_id = ? AND substr(punch_time, 1, 10) = ?
       ORDER BY punch_time ASC`
    )
    .all(teacherId, workDate)
    .map((r) => r.punch_time);

  const shiftDetails = resolveShiftDetails(db, teacher, workDate);
  const shift = shiftDetails.shift;
  /*
   * Only a day the person is actually due for is governed by the shift window.
   * Anything else — a Mon/Wed/Fri teacher who came in on a Tuesday, anyone
   * called in on a holiday — is still recorded (check-in/out, hours) but never
   * charged lateness or early departure, exactly like a profile with no shift.
   */
  const onTheirDay = isTeacherExpectedDate(teacher, workDate, calendar);
  const result = evaluateDay({ punches, shift: onTheirDay ? shift : null, workDate });

  db.prepare(
    `INSERT INTO processed_attendance
       (teacher_id, work_date, shift_id, shift_name, shift_start_time, shift_end_time,
        shift_grace_period_minutes, check_in, check_out, punch_count,
        late_minutes, early_minutes, work_minutes, status, computed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'))
     ON CONFLICT (teacher_id, work_date) DO UPDATE SET
       shift_id      = excluded.shift_id,
       shift_name    = excluded.shift_name,
       shift_start_time = excluded.shift_start_time,
       shift_end_time = excluded.shift_end_time,
       shift_grace_period_minutes = excluded.shift_grace_period_minutes,
       check_in      = excluded.check_in,
       check_out     = excluded.check_out,
       punch_count   = excluded.punch_count,
       late_minutes  = excluded.late_minutes,
       early_minutes = excluded.early_minutes,
       work_minutes  = excluded.work_minutes,
       status        = excluded.status,
       computed_at   = excluded.computed_at`
  ).run(
    teacherId,
    workDate,
    shift ? shift.id : null,
    shift ? shift.name : null,
    shift ? shift.start_time : null,
    shift ? shift.end_time : null,
    shift ? shift.grace_period_minutes : null,
    result.checkIn,
    result.checkOut,
    result.punchCount,
    result.lateMinutes,
    result.earlyMinutes,
    result.workMinutes,
    result.status
  );
  return result;
}

/**
 * Recompute only the requested teacher/date when a calendar write explicitly
 * affects it.  Unlike recomputeDate(), this never touches another teacher's
 * processed row.  Zero-punch rows outside the person's pattern are removed.
 */
function recomputeTeacherSchedule(teacherId, workDate, calendar = readCalendar()) {
  // Schedule edits are forward-looking even if a caller accidentally supplies
  // a historical date; processed attendance is never rebuilt by this helper.
  if (workDate < todayKey()) return false;
  const db = getDb();
  const teacher = db.prepare('SELECT * FROM teachers WHERE id = ?').get(teacherId);
  if (!teacher) return false;
  const punched = db.prepare(
    'SELECT 1 FROM attendance_logs WHERE teacher_id = ? AND substr(punch_time, 1, 10) = ? LIMIT 1'
  ).get(teacherId, workDate);
  const expected = teacher.status === 'active' && isTeacherExpectedDate(teacher, workDate, calendar);
  if (expected || punched) {
    recomputeTeacherDate(teacherId, workDate, calendar);
    return true;
  }
  db.prepare(
    'DELETE FROM processed_attendance WHERE teacher_id = ? AND work_date = ? AND punch_count = 0'
  ).run(teacherId, workDate);
  return false;
}

/** Active teachers that really have raw punches on a date. */
function punchedTeacherIds(db, workDate) {
  return db
    .prepare(
      `SELECT DISTINCT t.id
       FROM teachers t JOIN attendance_logs l ON l.teacher_id = t.id
       WHERE t.status = 'active' AND substr(l.punch_time, 1, 10) = ?`
    )
    .all(workDate)
    .map((row) => row.id);
}

/**
 * The same answer as punchedTeacherIds() for every day of from..to at once:
 * Map<'YYYY-MM-DD', Set<teacherId>>. `substr()` on the column defeats the
 * (teacher_id, punch_time) index, so asking day by day scans the whole punch
 * table once per day — ruinous for a year-long report. The date-only bounds
 * below select exactly the punches whose first 10 characters are a day in the
 * range (whatever separator follows the date), with a single index range scan.
 */
function punchedTeacherIdsByDay(db, from, to) {
  const byDay = new Map();
  if (from > to) return byDay;
  const rows = db
    .prepare(
      `SELECT DISTINCT substr(l.punch_time, 1, 10) AS day, t.id AS id
       FROM teachers t JOIN attendance_logs l ON l.teacher_id = t.id
       WHERE t.status = 'active' AND l.punch_time >= ? AND l.punch_time < ?`
    )
    .all(from, addDays(to, 1));
  for (const { day, id } of rows) {
    if (!byDay.has(day)) byDay.set(day, new Set());
    byDay.get(day).add(id);
  }
  return byDay;
}

const ACTIVE_ROSTER_SQL = `SELECT id, employment_type, working_days FROM teachers WHERE status = 'active'`;

/**
 * Recompute a full calendar date. Absence rows are materialized for everyone
 * the date is a working day FOR — i.e. the school is open that day and it is
 * one of their own weekdays — so a Mon/Wed/Fri part-timer is simply not on the
 * ledger on a Tuesday instead of being counted absent.
 *
 * A person who punches on a day they were not due for still gets a row (their
 * attendance must not vanish), and any stale zero-punch row from an older rule
 * is removed, which makes every pattern/calendar change self-healing on rebuild.
 */
function recomputeDate(workDate, { punched: knownPunched } = {}) {
  const db = getDb();
  const calendar = readCalendar();
  const teachers = db.prepare(ACTIVE_ROSTER_SQL).all();
  // `knownPunched` is an optimisation for callers that already looked the whole
  // range up in one query (ensureProcessed); it must be that day's answer.
  const punched = knownPunched || new Set(punchedTeacherIds(db, workDate));

  // Whole-school closures (weekly off, holiday) never leave an absence behind.
  // Rebuilding from scratch is safe: the loop below re-creates what the personal
  // patterns still require (e.g. a Saturday-only teacher on a school Saturday).
  if (!isWorkingDate(workDate, calendar)) {
    db.prepare('DELETE FROM processed_attendance WHERE work_date = ? AND punch_count = 0').run(workDate);
  }

  let touched = 0;
  for (const teacher of teachers) {
    if (isTeacherExpectedDate(teacher, workDate, calendar) || punched.has(teacher.id)) {
      recomputeTeacherDate(teacher.id, workDate, calendar);
      touched += 1;
    } else {
      db.prepare(
        'DELETE FROM processed_attendance WHERE teacher_id = ? AND work_date = ? AND punch_count = 0'
      ).run(teacher.id, workDate);
    }
  }
  return touched;
}

function recomputeRange(from, to) {
  const days = [];
  for (const key of eachDay(from, to)) {
    if (days.length >= 93) break;
    recomputeDate(key);
    days.push(key);
  }
  return days;
}

/**
 * Link punches that were pulled BEFORE their teacher profile existed.
 *
 * Every punch is stored immediately with its durable `zk_user_id`; `teacher_id`
 * is a derived pointer that can only be filled once a profile with that
 * enrollment ID exists. Without this pass a school that syncs the terminal
 * first and registers staff second keeps `teacher_id = NULL` rows forever — the
 * punches are in the ledger but invisible to the daily engine, so everybody
 * shows up absent for history the device already reported.
 *
 * Only the derived pointer is rewritten (raw rows are never deleted, moved or
 * given a new punch time). Returns the work dates that need recomputing.
 */
function adoptOrphanPunches() {
  const db = getDb();
  const dates = db
    .prepare(
      `SELECT DISTINCT substr(punch_time, 1, 10) AS work_date
       FROM attendance_logs
       WHERE teacher_id IS NULL
         AND EXISTS (SELECT 1 FROM teachers WHERE teachers.zk_user_id = attendance_logs.zk_user_id)`
    )
    .all()
    .map((r) => r.work_date);

  if (dates.length === 0) return { linked: 0, dates: [] };

  const info = db
    .prepare(
      `UPDATE attendance_logs
          SET teacher_id = (SELECT id FROM teachers WHERE teachers.zk_user_id = attendance_logs.zk_user_id)
        WHERE teacher_id IS NULL
          AND EXISTS (SELECT 1 FROM teachers WHERE teachers.zk_user_id = attendance_logs.zk_user_id)`
    )
    .run();

  return { linked: info.changes, dates };
}

/**
 * Adopt orphans and rebuild exactly the days they touch — this is what every
 * roster write (teacher created/edited/imported) and every poll calls so the
 * daily summaries never lag behind the raw ledger.
 */
function adoptAndRecompute({ includeToday = false } = {}) {
  const { linked, dates } = adoptOrphanPunches();
  const today = todayStr();
  const days = new Set(dates.filter((d) => d && d <= today)); // never materialize future days
  if (includeToday) days.add(today);

  const recomputed = [];
  for (const day of days) {
    recomputeDate(day);
    recomputed.push(day);
  }
  return { linked, days: recomputed };
}

/** Largest window a single view may back-fill: the attendance API's 62-day maximum. */
const DEFAULT_ENSURE_DAYS = 62;

/**
 * Lazily ensure dates have been processed before serving a view (covers gap
 * days when the service was down). Only backdates ≤ today.
 *
 * `maxDays` bounds how many days are examined from `from`. The default matches
 * the attendance API (62 days — BS months can contain 32 days, so the old
 * 31-day guard was too short). Callers that legitimately serve longer windows
 * (the date-range report) must raise it: days past the guard are skipped
 * silently, which would leave their punches unprocessed — and a report would
 * then count those days as absences.
 */
function ensureProcessed(from, to, { maxDays = DEFAULT_ENSURE_DAYS } = {}) {
  const db = getDb();
  const today = todayKey();
  // day keys are zero-padded YYYY-MM-DD, so string order is calendar order
  const end = to < today ? to : today;
  if (from > end || maxDays <= 0) return;
  const calendar = readCalendar();
  const roster = db.prepare(ACTIVE_ROSTER_SQL).all();
  // Who punched on each examined day, fetched once rather than once per day.
  const cap = addDays(from, maxDays - 1);
  const punchedByDay = punchedTeacherIdsByDay(db, from, cap < end ? cap : end);
  const nobody = new Set();
  let guard = 0;
  for (const s of eachDay(from, end)) {
    if (guard++ >= maxDays) break;
    const punched = punchedByDay.get(s) || nobody;
    if (dateNeedsRebuild(db, s, calendar, roster, punched)) recomputeDate(s, { punched });
  }
}

/**
 * Does this processed date match what the roster + the calendar ask for?
 *
 *  • someone who is due on the date (school open AND their own weekday) or who
 *    actually punched must have a row;
 *  • a row that says "absent" while raw punches exist means the punches arrived
 *    after the day was last built;
 *  • an absence row on a day that is NOT part of the person's pattern — or on a
 *    closure day for a profile that has since been deactivated — must go.
 *
 * This replaces the old "one row per active profile" count check, which can
 * never be satisfied once part-timers exist (and would rebuild every view).
 */
function dateNeedsRebuild(db, dateKey, calendar, roster, knownPunched) {
  const rows = db
    .prepare(
      `SELECT p.teacher_id, p.punch_count, t.status AS teacher_status
       FROM processed_attendance p JOIN teachers t ON t.id = p.teacher_id
       WHERE p.work_date = ?`
    )
    .all(dateKey);
  const rowOf = new Map(rows.map((row) => [row.teacher_id, row]));
  const punched = knownPunched || new Set(punchedTeacherIds(db, dateKey));

  for (const teacher of roster) {
    const row = rowOf.get(teacher.id);
    if (isTeacherExpectedDate(teacher, dateKey, calendar) || punched.has(teacher.id)) {
      if (!row) return true;
      if (!row.punch_count && punched.has(teacher.id)) return true;
    } else if (row && !row.punch_count) {
      return true;
    }
  }

  // A closure day carries no absences at all, not even for people who left the
  // active roster after the day was materialized.
  const rosterIds = new Set(roster.map((teacher) => teacher.id));
  if (!isWorkingDate(dateKey, calendar) &&
      rows.some((row) => !row.punch_count && !rosterIds.has(row.teacher_id))) {
    return true;
  }
  return false;
}

module.exports = {
  DEFAULT_ENSURE_DAYS,
  recomputeTeacherDate,
  recomputeTeacherSchedule,
  recomputeDate,
  recomputeRange,
  ensureProcessed,
  adoptOrphanPunches,
  adoptAndRecompute,
  resolveShift,
  resolveShiftDetails,
  getDefaultShift,
};
