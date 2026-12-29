/**
 * Teacher shift calendar API.
 *
 * Writes are deliberately two-phase: preview returns the exact teacher/date
 * scope, then the write requires confirm:true.  Dates before today are locked
 * unless allowPast:true is supplied explicitly.
 */
const express = require('express');
const { getDb } = require('../db/connection');
const { eachDay, parseLocalDate, todayKey } = require('../lib/localDate');
const {
  readCalendar,
  describeDay,
  isTeacherExpectedDate,
} = require('../services/calendar');
const {
  normalizeDateInput,
  validDateKey,
  resolveShiftDetails,
  upsertDailyShift,
  deleteDailyShift,
} = require('../services/shiftCalendar');
const { recomputeTeacherSchedule } = require('../services/processor');

const router = express.Router();
const MAX_RANGE_DAYS = 366;
const MAX_OVERRIDE_DATES = 200;
const MAX_SCOPE_TEACHERS = 500;
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object || {}, key);
const truthy = (value) => value === true || value === 1 || value === '1' || value === 'true';

function failure(status, message, extra = {}) {
  const error = new Error(message);
  error.status = status;
  Object.assign(error, extra);
  throw error;
}

function publicTeacher(row) {
  return {
    id: row.id,
    full_name: row.full_name,
    department: row.department,
    designation: row.designation,
    status: row.status,
    zk_user_id: row.zk_user_id,
  };
}

function parseRange(fromValue, toValue) {
  const from = normalizeDateInput(fromValue);
  const to = normalizeDateInput(toValue);
  if (!validDateKey(from) || !validDateKey(to)) {
    failure(422, 'Provide from and to as valid YYYY-MM-DD dates (YYYY/MM/DD is also accepted)');
  }
  if (to < from) failure(422, 'The end date must not be before the start date');
  const dates = [...eachDay(from, to)];
  if (dates.length > MAX_RANGE_DAYS) failure(422, `Choose a range of ${MAX_RANGE_DAYS} days or fewer`);
  return { from, to, dates };
}

function parseWeekdays(value) {
  let raw = value;
  if (typeof raw === 'string') raw = raw.split(',').map((part) => part.trim()).filter(Boolean);
  if (!Array.isArray(raw)) failure(422, 'secondaryWeekdays must be an array of weekday numbers (Sunday=0 … Saturday=6)');
  const days = [...new Set(raw.map(Number))];
  if (!days.length || days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) {
    failure(422, 'Select one or more valid secondary weekdays (Sunday=0 … Saturday=6)');
  }
  return days.sort((a, b) => a - b);
}

function parseSecondaryDateList(value, rangeDates) {
  let raw = value;
  if (typeof raw === 'string') raw = raw.split(/[,\n]/).map((part) => part.trim()).filter(Boolean);
  if (!Array.isArray(raw)) failure(422, 'secondaryDates must be an array of YYYY-MM-DD dates');
  const dates = [...new Set(raw.map(normalizeDateInput))].sort();
  if (!dates.length || dates.some((date) => !validDateKey(date))) {
    failure(422, 'secondaryDates must contain valid YYYY-MM-DD dates');
  }
  const allowed = new Set(rangeDates);
  if (dates.some((date) => !allowed.has(date))) failure(422, 'Every secondary date must be inside the selected From → To range');
  return dates;
}

function scopeValues(body) {
  const nested = body?.scope && typeof body.scope === 'object' ? body.scope : {};
  const rawIds = body?.teacherIds ?? body?.teacher_ids ?? nested.teacherIds ?? nested.teacher_ids ??
    (body?.teacher_id != null ? body.teacher_id : nested.teacher_id);
  const department = body?.department ?? nested.department;
  const all = truthy(body?.allTeachers) || truthy(body?.all) || body?.scope === 'all' || nested.all === true;
  return { rawIds, department, all };
}

/** Resolve teachers, a department, or the whole roster for a write/preview. */
function teacherScope(db, body = {}) {
  const { rawIds, department, all } = scopeValues(body);
  let rows;
  if (rawIds !== undefined && rawIds !== null && rawIds !== '') {
    const list = Array.isArray(rawIds) ? rawIds : String(rawIds).split(',').map((value) => value.trim()).filter(Boolean);
    const ids = [...new Set(list.map(Number))];
    if (!ids.length || ids.some((id) => !Number.isSafeInteger(id) || id < 1)) {
      failure(422, 'teacherIds must contain valid teacher IDs');
    }
    if (ids.length > MAX_SCOPE_TEACHERS) failure(422, `Select ${MAX_SCOPE_TEACHERS} teachers or fewer at a time`);
    rows = db.prepare(`SELECT * FROM teachers WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY full_name, id`).all(...ids);
    if (rows.length !== ids.length) failure(422, 'One or more selected teachers do not exist');
  } else if (department !== undefined && department !== null && String(department).trim()) {
    rows = db.prepare('SELECT * FROM teachers WHERE department = ? ORDER BY full_name, id').all(String(department).trim());
    if (!rows.length) failure(422, 'No teachers were found in that department');
  } else if (all) {
    rows = db.prepare('SELECT * FROM teachers ORDER BY full_name, id').all();
  } else {
    failure(422, 'Select teachers, a department, or all teachers');
  }
  if (!rows.length) failure(422, 'The selected scope contains no teachers');
  if (rows.length > MAX_SCOPE_TEACHERS) failure(422, `Select ${MAX_SCOPE_TEACHERS} teachers or fewer at a time`);
  return rows;
}

function findShift(db, raw, label, { nullable = false } = {}) {
  if (raw === null || raw === undefined) {
    if (nullable) return null;
    failure(422, `${label} is required`);
  }
  if (raw === '') failure(422, `${label} must be a valid shift ID (use null to clear)`);
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1) failure(422, `${label} must be a valid shift ID`);
  const shift = db.prepare('SELECT * FROM shifts WHERE id = ?').get(id);
  if (!shift) failure(422, `${label} does not exist`);
  return shift;
}

function rangeOperation(body) {
  const defaultKey = hasOwn(body, 'defaultShiftId') ? 'defaultShiftId'
    : hasOwn(body, 'default_shift_id') ? 'default_shift_id'
      : hasOwn(body, 'defaultShift') ? 'defaultShift' : null;
  const secondaryKey = hasOwn(body, 'secondaryShiftId') ? 'secondaryShiftId'
    : hasOwn(body, 'secondary_shift_id') ? 'secondary_shift_id'
      : hasOwn(body, 'secondaryShift') ? 'secondaryShift' : null;
  const hasDefault = Boolean(defaultKey) || truthy(body?.clearDefault);
  const hasSecondary = Boolean(secondaryKey) || truthy(body?.clearSecondary);
  if (!hasDefault && !hasSecondary) failure(422, 'Choose a default shift, a secondary shift, or a clear operation');
  return {
    hasDefault,
    hasSecondary,
    defaultRaw: defaultKey ? body[defaultKey] : (truthy(body?.clearDefault) ? null : undefined),
    secondaryRaw: secondaryKey ? body[secondaryKey] : (truthy(body?.clearSecondary) ? null : undefined),
  };
}

function rangePreview(body = {}) {
  const db = getDb();
  const { from, to, dates } = parseRange(body.from, body.to);
  const teachers = teacherScope(db, body);
  const operation = rangeOperation(body);
  const defaultShift = operation.hasDefault
    ? findShift(db, operation.defaultRaw, 'defaultShiftId', { nullable: true })
    : undefined;
  const secondaryShift = operation.hasSecondary
    ? findShift(db, operation.secondaryRaw, 'secondaryShiftId', { nullable: true })
    : undefined;
  const exactSecondary = operation.hasSecondary && secondaryShift &&
    (body.secondaryDates !== undefined || body.secondary_dates !== undefined);
  const weekdays = operation.hasSecondary && secondaryShift && !exactSecondary
    ? parseWeekdays(body.secondaryWeekdays ?? body.secondary_days ?? body.secondaryDays)
    : null;
  const secondaryDates = operation.hasSecondary
    ? (secondaryShift
      ? (exactSecondary
        ? parseSecondaryDateList(body.secondaryDates ?? body.secondary_dates, dates)
        : dates.filter((date) => weekdays.includes(parseLocalDate(date).getDay())))
      : dates)
    : [];
  // A secondary assignment also removes the old secondary pattern on the
  // other dates in the range.  Those deletions are writes too, so the preview
  // and past-date lock must cover the whole range (not just the new weekdays).
  const affectedDates = operation.hasDefault || operation.hasSecondary ? [...dates] : [];
  if (!affectedDates.length) failure(422, 'The selected secondary weekdays do not intersect this date range');
  const pastDates = affectedDates.filter((date) => date < todayKey());
  return {
    from,
    to,
    rangeDates: dates,
    dates: affectedDates,
    secondaryDates,
    teachers: teachers.map(publicTeacher),
    teacherCount: teachers.length,
    affectedCount: teachers.length * affectedDates.length,
    pastDates,
    requiresPastConfirmation: pastDates.length > 0,
    allowPast: truthy(body.allowPast),
    operation: {
      hasDefault: operation.hasDefault,
      hasSecondary: operation.hasSecondary,
      defaultShiftId: defaultShift?.id ?? null,
      secondaryShiftId: secondaryShift?.id ?? null,
      secondaryWeekdays: weekdays,
      secondaryDates: exactSecondary ? secondaryDates : null,
      clearDefault: operation.hasDefault && !defaultShift,
      clearSecondary: operation.hasSecondary && !secondaryShift,
    },
    // A normalized payload makes the preview -> confirm round trip safe and
    // prevents the browser from accidentally changing the selected scope.
    payload: {
      from,
      to,
      teacherIds: teachers.map((teacher) => teacher.id),
      ...(operation.hasDefault ? { defaultShiftId: defaultShift?.id ?? null } : {}),
      ...(operation.hasSecondary ? {
        secondaryShiftId: secondaryShift?.id ?? null,
        ...(weekdays ? { secondaryWeekdays: weekdays } : {}),
        ...(exactSecondary ? { secondaryDates } : {}),
      } : {}),
      allowPast: truthy(body.allowPast),
    },
  };
}

function overridePreview(body = {}) {
  const db = getDb();
  const rawDates = body.dates ?? (body.date ? [body.date] : []);
  if (!Array.isArray(rawDates)) failure(422, 'dates must be an array of YYYY-MM-DD dates');
  const dates = [...new Set(rawDates.map(normalizeDateInput))].sort();
  if (!dates.length) failure(422, 'Select at least one calendar date');
  if (dates.length > MAX_OVERRIDE_DATES) failure(422, `Select ${MAX_OVERRIDE_DATES} dates or fewer at a time`);
  if (dates.some((date) => !validDateKey(date))) failure(422, 'Every selected date must be a valid YYYY-MM-DD date');
  const teachers = teacherScope(db, body);
  const clear = truthy(body.clear) || body.mode === 'clear' || body.shiftId === null || body.shift_id === null;
  const rawShift = body.shiftId ?? body.shift_id ?? body.shift;
  const shift = clear ? null : findShift(db, rawShift, 'shiftId');
  const reason = String(body.reason ?? body.overrideReason ?? body.override_reason ?? '').trim();
  const note = String(body.note ?? '').trim();
  if (reason.length > 100) failure(422, 'Override reason must be 100 characters or fewer');
  if (note.length > 500) failure(422, 'Override note must be 500 characters or fewer');
  const pastDates = dates.filter((date) => date < todayKey());
  return {
    dates,
    teachers: teachers.map(publicTeacher),
    teacherCount: teachers.length,
    affectedCount: teachers.length * dates.length,
    pastDates,
    requiresPastConfirmation: pastDates.length > 0,
    allowPast: truthy(body.allowPast),
    mode: clear ? 'clear' : 'override',
    shift,
    reason,
    note,
    payload: {
      dates,
      teacherIds: teachers.map((teacher) => teacher.id),
      mode: clear ? 'clear' : 'override',
      ...(clear ? {} : { shiftId: shift.id, reason, note }),
      allowPast: truthy(body.allowPast),
    },
  };
}

function assertConfirmed(body, preview) {
  if (!truthy(body.confirm)) failure(409, 'Review the affected teachers and dates, then confirm this change');
  if (preview.pastDates.length && !truthy(body.allowPast)) {
    failure(409, 'Past dates are locked. Explicitly select allowPast to change historical schedules.', {
      code: 'PAST_DATES_REQUIRED',
      pastDates: preview.pastDates,
    });
  }
}

function recomputeWritten(teacherIds, dates) {
  const today = todayKey();
  const calendar = readCalendar();
  const recomputed = [];
  const seen = new Set();
  for (const teacherId of teacherIds) {
    for (const date of [...new Set(dates)].filter((day) => day <= today).sort()) {
      if (date < today) {
        // Historical attendance belongs to the processed snapshot.  Schedule
        // edits update future/today resolutions; never rebuild past attendance.
        continue;
      }
      recomputeTeacherSchedule(teacherId, date, calendar);
      recomputed.push({ teacherId, date });
      seen.add(date);
    }
  }
  return { dates: [...seen], recomputed };
}

function rangeWrite(body = {}) {
  const preview = rangePreview(body);
  assertConfirmed(body, preview);
  const db = getDb();
  const teacherIds = preview.payload.teacherIds;
  const operation = preview.operation;
  const dates = preview.rangeDates;
  const secondarySet = new Set(preview.secondaryDates);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const teacherId of teacherIds) {
      for (const date of dates) {
        if (operation.hasDefault) {
          if (operation.defaultShiftId) {
            const shift = db.prepare('SELECT * FROM shifts WHERE id = ?').get(operation.defaultShiftId);
            upsertDailyShift(db, { teacherId, date, shift, shiftType: 'default' });
          } else {
            deleteDailyShift(db, teacherId, date, 'default');
          }
        }
        if (operation.hasSecondary) {
          if (operation.secondaryShiftId && secondarySet.has(date)) {
            const shift = db.prepare('SELECT * FROM shifts WHERE id = ?').get(operation.secondaryShiftId);
            upsertDailyShift(db, { teacherId, date, shift, shiftType: 'secondary' });
          } else {
            // Assigning a new secondary roster replaces the old secondary
            // pattern inside this range, but never touches an override.
            deleteDailyShift(db, teacherId, date, 'secondary');
          }
        }
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  const recomputation = recomputeWritten(teacherIds, preview.dates);
  return { ...preview, written: true, recomputedDates: recomputation.dates, recomputed: recomputation.recomputed };
}

function overrideWrite(body = {}) {
  const preview = overridePreview(body);
  assertConfirmed(body, preview);
  const db = getDb();
  const teacherIds = preview.payload.teacherIds;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const teacherId of teacherIds) {
      for (const date of preview.dates) {
        if (preview.mode === 'clear') {
          deleteDailyShift(db, teacherId, date, 'override');
        } else {
          upsertDailyShift(db, {
            teacherId,
            date,
            shift: preview.shift,
            shiftType: 'override',
            overrideReason: preview.reason,
            note: preview.note,
          });
        }
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  const recomputation = recomputeWritten(teacherIds, preview.dates);
  return { ...preview, written: true, recomputedDates: recomputation.dates, recomputed: recomputation.recomputed };
}

function assignmentPayload(row) {
  return {
    id: row.id,
    shiftId: row.shift_id,
    shiftType: row.shift_type,
    overrideReason: row.override_reason || null,
    note: row.note || null,
    shiftName: row.shift_name || row.current_name || null,
    startTime: row.shift_start_time || row.current_start_time || null,
    endTime: row.shift_end_time || row.current_end_time || null,
  };
}

function resolvedCalendar(query = {}) {
  const db = getDb();
  const { from, to, dates } = parseRange(query.from, query.to);
  if (dates.length > 93) failure(422, 'Choose a calendar window of 93 days or fewer');
  let teachers;
  const rawTeacher = query.teacher_id ?? query.teacherId;
  if (rawTeacher !== undefined && rawTeacher !== null && rawTeacher !== '') {
    const id = Number(rawTeacher);
    if (!Number.isSafeInteger(id) || id < 1) failure(422, 'Invalid teacher ID');
    const teacher = db.prepare('SELECT * FROM teachers WHERE id = ?').get(id);
    if (!teacher) failure(404, 'Teacher not found');
    teachers = [teacher];
  } else {
    // Scope support is useful for API consumers; the web grid uses one teacher
    // at a time so its colour legend remains unambiguous.
    teachers = teacherScope(db, query);
  }
  const calendar = readCalendar();
  const records = [];
  for (const teacher of teachers) {
    for (const date of dates) {
      const details = resolveShiftDetails(db, teacher, date);
      const day = describeDay(date, calendar);
      const expected = isTeacherExpectedDate(teacher, date, calendar);
      const assignments = db.prepare(
        `SELECT d.*, s.name AS current_name, s.start_time AS current_start_time,
                s.end_time AS current_end_time
         FROM teacher_daily_shifts d LEFT JOIN shifts s ON s.id = d.shift_id
         WHERE d.teacher_id = ? AND d.date = ?`
      ).all(teacher.id, date).map(assignmentPayload);
      const shift = details.shift;
      records.push({
        date,
        teacher_id: teacher.id,
        teacher_name: teacher.full_name,
        department: teacher.department,
        shift_id: shift?.id ?? null,
        shift_name: shift?.name ?? null,
        shift_start: shift?.start_time ?? null,
        shift_end: shift?.end_time ?? null,
        shiftType: details.shiftType,
        source: details.source,
        override_reason: details.overrideReason,
        overrideReason: details.overrideReason,
        note: details.note,
        assignments,
        shift: shift ? { ...shift } : null,
        isHoliday: day.isHoliday,
        holidayNames: day.holidayNames,
        isWorkingDay: day.isWorkingDay,
        expected,
        appliesToAttendance: expected,
        bs: day.bs,
      });
    }
  }
  return {
    from,
    to,
    teacher: teachers.length === 1 ? publicTeacher(teachers[0]) : null,
    teachers: teachers.map(publicTeacher),
    days: records,
    records,
  };
}

router.get('/calendar', (req, res) => res.json({ data: resolvedCalendar(req.query) }));
router.get('/days', (req, res) => res.json({ data: resolvedCalendar(req.query) }));

router.post('/range/preview', (req, res) => res.json({ data: rangePreview(req.body) }));
router.put('/range', (req, res) => res.json({ data: rangeWrite(req.body) }));
router.post('/range', (req, res) => res.json({ data: rangeWrite(req.body) }));
router.post('/assign-range', (req, res) => res.json({ data: rangeWrite(req.body) }));

router.post('/overrides/preview', (req, res) => res.json({ data: overridePreview(req.body) }));
router.put('/overrides', (req, res) => res.json({ data: overrideWrite(req.body) }));
router.post('/overrides', (req, res) => res.json({ data: overrideWrite(req.body) }));

module.exports = router;
module.exports.rangePreview = rangePreview;
module.exports.overridePreview = overridePreview;
module.exports.resolvedCalendar = resolvedCalendar;
