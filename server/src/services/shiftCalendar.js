/**
 * Date-specific teacher shifts.
 *
 * A teacher can have three independent rows for one date:
 *
 *   override  -> wins for exams, meetings, one-off events, etc.
 *   secondary -> wins on the weekdays selected for the secondary roster
 *   default   -> the regular dated roster
 *
 * The teacher profile and shifts.is_default remain as a backwards-compatible
 * fallback for dates which have not been assigned yet.  Every dated row also
 * stores a snapshot of the shift definition.  Attendance processing uses that
 * snapshot, so editing a shift definition cannot silently rewrite old reports.
 */
const { getDb } = require('../db/connection');
const { eachDay, addDays, parseLocalDate, todayKey } = require('../lib/localDate');

const SHIFT_TYPES = ['default', 'secondary', 'override'];
const RESOLUTION_ORDER = ['override', 'secondary', 'default'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function normalizeDateInput(value) {
  return typeof value === 'string' ? value.trim().replace(/\//g, '-') : '';
}

/** Strict Gregorian day-key validation (Date alone would roll invalid days over). */
function validDateKey(value) {
  const key = normalizeDateInput(value);
  if (!DATE_RE.test(key)) return false;
  try {
    const date = parseLocalDate(key);
    return date.getFullYear() === Number(key.slice(0, 4)) &&
      date.getMonth() + 1 === Number(key.slice(5, 7)) &&
      date.getDate() === Number(key.slice(8, 10));
  } catch (_) {
    return false;
  }
}

function getDefaultShift(db = getDb()) {
  return (
    db.prepare('SELECT * FROM shifts WHERE is_default = 1 ORDER BY id LIMIT 1').get() ||
    db.prepare('SELECT * FROM shifts ORDER BY id LIMIT 1').get() ||
    null
  );
}

function legacyShift(db, teacher) {
  if (teacher?.shift_id) {
    const assigned = db.prepare('SELECT * FROM shifts WHERE id = ?').get(teacher.shift_id);
    if (assigned) return assigned;
  }
  return getDefaultShift(db);
}

function snapshotValues(shift) {
  return {
    shift_id: shift?.id ?? null,
    shift_name: shift?.name ?? null,
    shift_start_time: shift?.start_time ?? null,
    shift_end_time: shift?.end_time ?? null,
    shift_grace_period_minutes: shift?.grace_period_minutes ?? null,
  };
}

function makeShift({ id, name, startTime, endTime, grace, description = null, isDefault = 0, snapshot = false }) {
  if (id == null && name == null && startTime == null && endTime == null) return null;
  return {
    id: id == null ? null : Number(id),
    name: name ?? null,
    start_time: startTime ?? null,
    end_time: endTime ?? null,
    grace_period_minutes: grace == null ? 10 : Number(grace),
    description,
    is_default: isDefault ? 1 : 0,
    snapshot,
  };
}

/**
 * Convert a dated row (or a processed attendance row) to the shift shape used
 * by attendanceLogic.  Current shift columns are aliases prefixed current_;
 * snapshot columns are the authoritative values once present.
 */
function shiftFromRow(row, db = getDb()) {
  if (!row) return null;
  const snapshotKeys = ['shift_name', 'shift_start_time', 'shift_end_time', 'shift_grace_period_minutes'];
  const hasSnapshot = snapshotKeys.some((key) => row[key] !== null && row[key] !== undefined);
  let current = null;
  if (!hasSnapshot && row.shift_id != null) {
    current = db.prepare('SELECT * FROM shifts WHERE id = ?').get(row.shift_id);
  }
  const id = row.shift_id ?? current?.id ?? null;
  const name = hasSnapshot ? row.shift_name : current?.name ?? row.current_name ?? null;
  const startTime = hasSnapshot ? row.shift_start_time : current?.start_time ?? row.current_start_time ?? null;
  const endTime = hasSnapshot ? row.shift_end_time : current?.end_time ?? row.current_end_time ?? null;
  const grace = hasSnapshot
    ? row.shift_grace_period_minutes
    : current?.grace_period_minutes ?? row.current_grace_period_minutes ?? 10;
  if (id == null && name == null && startTime == null && endTime == null) return null;
  return makeShift({
    id,
    name,
    startTime,
    endTime,
    grace,
    description: current?.description ?? row.current_description ?? null,
    isDefault: current?.is_default ?? row.current_is_default ?? 0,
    snapshot: hasSnapshot,
  });
}

function dailyRows(db, teacherId, date) {
  return db.prepare(
    `SELECT d.*,
            s.name AS current_name, s.start_time AS current_start_time,
            s.end_time AS current_end_time, s.grace_period_minutes AS current_grace_period_minutes,
            s.description AS current_description, s.is_default AS current_is_default
     FROM teacher_daily_shifts d
     LEFT JOIN shifts s ON s.id = d.shift_id
     WHERE d.teacher_id = ? AND d.date = ?`
  ).all(teacherId, date);
}

/**
 * Resolve one teacher/date and retain provenance for the calendar UI.
 * `teacher` may be a full teachers row or just { id, shift_id }.
 */
function resolveShiftDetails(db, teacher, date) {
  const key = normalizeDateInput(date);
  if (!validDateKey(key)) throw new TypeError('A valid YYYY-MM-DD date is required');
  if (!teacher?.id) return { shift: null, shiftType: 'none', source: 'none' };

  const rows = dailyRows(db, teacher.id, key);
  for (const type of RESOLUTION_ORDER) {
    const row = rows.find((candidate) => candidate.shift_type === type);
    if (!row) continue;
    return {
      shift: shiftFromRow(row, db),
      shiftType: type,
      source: 'calendar',
      assignmentId: row.id,
      overrideReason: row.override_reason || null,
      note: row.note || null,
      date: key,
      teacherId: teacher.id,
    };
  }

  // No dated row: for an already-processed past date, the attendance snapshot
  // is better evidence than a mutable profile/default.  This also keeps the
  // resolved-calendar API honest for legacy databases.
  if (key < todayKey()) {
    const previous = db.prepare(
      'SELECT * FROM processed_attendance WHERE teacher_id = ? AND work_date = ?'
    ).get(teacher.id, key);
    if (previous) {
      return {
        shift: shiftFromRow(previous, db),
        shiftType: previous.shift_id ? 'profile' : 'none',
        source: 'processed',
        overrideReason: null,
        note: null,
        date: key,
        teacherId: teacher.id,
        historical: true,
      };
    }
  }

  // No dated row: retain the old profile/default behaviour for new and
  // not-yet-materialized dates.  The one-time migration backfill pins legacy
  // history; routine profile and shift edits do not write historical rows.
  const shift = legacyShift(db, teacher);
  return {
    shift,
    shiftType: shift ? 'profile' : 'none',
    source: 'profile',
    overrideReason: null,
    note: null,
    date: key,
    teacherId: teacher.id,
  };
}

/** Backwards-compatible shift-only API; new code should use the details form. */
function resolveShift(db, teacher, date = null) {
  if (!date) {
    // Older callers only asked for the profile's current shift.  Keeping this
    // form avoids breaking integrations which used resolveShift(db, teacher).
    return legacyShift(db, teacher);
  }
  return resolveShiftDetails(db, teacher, date).shift;
}

/**
 * Keep a lower-priority fallback when a secondary/override row is introduced
 * or removed.  Without this row, clearing the last dated row on a past date
 * could make the old processed override look like the legacy shift again.
 */
function ensureDefaultFallback(db, teacherId, date) {
  const existing = db.prepare(
    "SELECT 1 FROM teacher_daily_shifts WHERE teacher_id = ? AND date = ? AND shift_type = 'default'"
  ).get(teacherId, date);
  if (existing) return;
  const teacher = db.prepare('SELECT * FROM teachers WHERE id = ?').get(teacherId);
  if (!teacher) return;
  const snapshot = snapshotValues(legacyShift(db, teacher));
  db.prepare(
    `INSERT OR IGNORE INTO teacher_daily_shifts
       (teacher_id, date, shift_id, shift_type, shift_name, shift_start_time,
        shift_end_time, shift_grace_period_minutes, created_at, updated_at)
     VALUES (?, ?, ?, 'default', ?, ?, ?, ?, datetime('now','localtime'), datetime('now','localtime'))`
  ).run(
    teacherId,
    date,
    snapshot.shift_id,
    snapshot.shift_name,
    snapshot.shift_start_time,
    snapshot.shift_end_time,
    snapshot.shift_grace_period_minutes
  );
}

function upsertDailyShift(db, { teacherId, date, shift, shiftType, overrideReason = null, note = null }) {
  if (!SHIFT_TYPES.includes(shiftType)) throw new Error(`Unsupported shift type: ${shiftType}`);
  if (!validDateKey(date)) throw new Error(`Invalid shift date: ${date}`);
  if (shift && !db.prepare('SELECT id FROM shifts WHERE id = ?').get(shift.id)) {
    throw new Error('Shift does not exist');
  }
  if (shiftType !== 'default' && date < todayKey()) ensureDefaultFallback(db, teacherId, date);
  const snapshot = snapshotValues(shift);
  db.prepare(
    `INSERT INTO teacher_daily_shifts
       (teacher_id, date, shift_id, shift_type, override_reason, note,
        shift_name, shift_start_time, shift_end_time, shift_grace_period_minutes,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'), datetime('now','localtime'))
     ON CONFLICT (teacher_id, date, shift_type) DO UPDATE SET
       shift_id = excluded.shift_id,
       override_reason = excluded.override_reason,
       note = excluded.note,
       shift_name = excluded.shift_name,
       shift_start_time = excluded.shift_start_time,
       shift_end_time = excluded.shift_end_time,
       shift_grace_period_minutes = excluded.shift_grace_period_minutes,
       updated_at = datetime('now','localtime')`
  ).run(
    teacherId,
    date,
    snapshot.shift_id,
    shiftType,
    shiftType === 'override' ? String(overrideReason || '').trim().slice(0, 100) || null : null,
    shiftType === 'override' ? String(note || '').trim().slice(0, 500) || null : null,
    snapshot.shift_name,
    snapshot.shift_start_time,
    snapshot.shift_end_time,
    snapshot.shift_grace_period_minutes
  );
}

function deleteDailyShift(db, teacherId, date, shiftType) {
  const existing = db.prepare(
    'SELECT 1 FROM teacher_daily_shifts WHERE teacher_id = ? AND date = ? AND shift_type = ?'
  ).get(teacherId, date, shiftType);
  if (!existing) return 0;
  if (shiftType !== 'default' && date < todayKey()) ensureDefaultFallback(db, teacherId, date);
  if (shiftType === 'default' && date < todayKey()) {
    // On historical dates, clearing a dated default means "use the legacy
    // fallback", not "forget which shift was used".  Pin that fallback so the
    // processed snapshot cannot resurrect the row being cleared.
    const teacher = db.prepare('SELECT * FROM teachers WHERE id = ?').get(teacherId);
    if (teacher) {
      upsertDailyShift(db, { teacherId, date, shift: legacyShift(db, teacher), shiftType: 'default' });
      return 1;
    }
  }
  return db.prepare(
    'DELETE FROM teacher_daily_shifts WHERE teacher_id = ? AND date = ? AND shift_type = ?'
  ).run(teacherId, date, shiftType).changes;
}

function teacherHistoryStart(db, teacher) {
  const candidates = [];
  const created = typeof teacher.created_at === 'string' ? teacher.created_at.slice(0, 10) : '';
  if (validDateKey(created)) candidates.push(created);
  const processed = db.prepare(
    'SELECT MIN(work_date) AS first FROM processed_attendance WHERE teacher_id = ?'
  ).get(teacher.id)?.first;
  if (validDateKey(processed)) candidates.push(processed);
  const punched = db.prepare(
    'SELECT MIN(substr(punch_time, 1, 10)) AS first FROM attendance_logs WHERE teacher_id = ?'
  ).get(teacher.id)?.first;
  if (validDateKey(punched)) candidates.push(punched);
  if (!candidates.length) return null;
  return candidates.sort()[0];
}

/**
 * Pin the old legacy fallback for every historical date which does not already
 * have a dated default row.  This is a one-time migration upgrade step, not a
 * routine edit hook. Existing dated rows are never overwritten here: an
 * administrator's explicit calendar assignment wins.
 *
 * The processed row, when present, is the best evidence of the shift actually
 * used on that date; otherwise the current legacy profile/default is used.
 */
function materializeLegacyHistory(db = getDb(), { teacherIds = null, through = null } = {}) {
  if (Array.isArray(teacherIds) && teacherIds.length === 0) return 0;
  const end = through || addDays(todayKey(), -1);
  if (!validDateKey(end)) throw new Error('Invalid history boundary');
  const teachers = teacherIds?.length
    ? db.prepare(`SELECT * FROM teachers WHERE id IN (${teacherIds.map(() => '?').join(',')})`).all(...teacherIds)
    : db.prepare('SELECT * FROM teachers ORDER BY id').all();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO teacher_daily_shifts
       (teacher_id, date, shift_id, shift_type, shift_name, shift_start_time,
        shift_end_time, shift_grace_period_minutes, created_at, updated_at)
     VALUES (?, ?, ?, 'default', ?, ?, ?, ?, datetime('now','localtime'), datetime('now','localtime'))`
  );
  let inserted = 0;
  for (const teacher of teachers) {
    const start = teacherHistoryStart(db, teacher);
    if (!start || start > end) continue;
    const existingDates = new Set(db.prepare(
      "SELECT date FROM teacher_daily_shifts WHERE teacher_id = ? AND shift_type = 'default'"
    ).all(teacher.id).map((row) => row.date));
    const processedByDate = new Map(db.prepare(
      'SELECT * FROM processed_attendance WHERE teacher_id = ? AND work_date BETWEEN ? AND ?'
    ).all(teacher.id, start, end).map((row) => [row.work_date, row]));
    const legacySnapshot = snapshotValues(legacyShift(db, teacher));
    for (const date of eachDay(start, end)) {
      if (existingDates.has(date)) continue;
      const oldProcessed = processedByDate.get(date);
      const snapshot = oldProcessed ? snapshotValues(shiftFromRow(oldProcessed, db)) : legacySnapshot;
      const result = insert.run(
        teacher.id,
        date,
        snapshot.shift_id,
        snapshot.shift_name,
        snapshot.shift_start_time,
        snapshot.shift_end_time,
        snapshot.shift_grace_period_minutes
      );
      inserted += result.changes;
    }
  }
  return inserted;
}

/** Refresh only today/future dated snapshots after a shift definition edit. */
function refreshFutureShiftSnapshots(db, shiftId, from = todayKey()) {
  const shift = db.prepare('SELECT * FROM shifts WHERE id = ?').get(shiftId);
  if (!shift) return 0;
  const snapshot = snapshotValues(shift);
  const result = db.prepare(
    `UPDATE teacher_daily_shifts
     SET shift_name = ?, shift_start_time = ?, shift_end_time = ?,
         shift_grace_period_minutes = ?, updated_at = datetime('now','localtime')
     WHERE shift_id = ? AND date >= ?`
  ).run(
    snapshot.shift_name,
    snapshot.shift_start_time,
    snapshot.shift_end_time,
    snapshot.shift_grace_period_minutes,
    shiftId,
    from
  );
  // Future/today processed rows, if any, should describe the same new
  // definition.  Past rows are intentionally absent from this update.
  db.prepare(
    `UPDATE processed_attendance
     SET shift_name = ?, shift_start_time = ?, shift_end_time = ?,
         shift_grace_period_minutes = ?
     WHERE shift_id = ? AND work_date >= ?`
  ).run(
    snapshot.shift_name,
    snapshot.shift_start_time,
    snapshot.shift_end_time,
    snapshot.shift_grace_period_minutes,
    shiftId,
    from
  );
  return result.changes;
}

module.exports = {
  SHIFT_TYPES,
  RESOLUTION_ORDER,
  normalizeDateInput,
  validDateKey,
  getDefaultShift,
  legacyShift,
  snapshotValues,
  shiftFromRow,
  resolveShiftDetails,
  resolveShift,
  ensureDefaultFallback,
  upsertDailyShift,
  deleteDailyShift,
  materializeLegacyHistory,
  refreshFutureShiftSnapshots,
};
