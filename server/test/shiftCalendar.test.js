const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.ATT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'att-shift-calendar-'));
process.env.ZK_MODE = 'mock';
process.env.SEED_DEMO = 'false';
delete process.env.APP_PASSWORD;

const { bootServer } = require('../src/bootstrap');
const { getDb } = require('../src/db/connection');
const { addDays, todayKey } = require('../src/lib/localDate');
const { recomputeDate } = require('../src/services/processor');

let server;
let base;
const json = (response) => response.json();
const request = (route, options = {}) => fetch(`${base}/api${route}`, {
  headers: { 'content-type': 'application/json' },
  ...options,
});
const put = (route, body) => request(route, { method: 'PUT', body: JSON.stringify(body) });
const post = (route, body) => request(route, { method: 'POST', body: JSON.stringify(body) });

test.before(async () => {
  server = await bootServer({ port: 0, poll: false, mode: 'test' });
  base = server.url;
});

test.after(async () => {
  await server?.close();
});

function makeShift(name, start, end, isDefault = 0) {
  return Number(getDb().prepare(
    `INSERT INTO shifts (name, start_time, end_time, grace_period_minutes, is_default)
     VALUES (?, ?, ?, 10, ?)`
  ).run(name, start, end, isDefault).lastInsertRowid);
}

function makeTeacher(zk, name, shiftId = null, department = 'Science') {
  return Number(getDb().prepare(
    `INSERT INTO teachers (zk_user_id, full_name, department, designation, shift_id, status)
     VALUES (?, ?, ?, 'Teacher', ?, 'active')`
  ).run(zk, name, department, shiftId).lastInsertRowid);
}

test('range preview, default/secondary precedence, overrides and holiday metadata', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 9, 10, 12, 0) });
  try {
    const db = getDb();
    const regular = makeShift('Regular', '08:00', '16:00', 1);
    const secondary = makeShift('Friday secondary', '10:00', '18:00');
    const exam = makeShift('Exam duty', '12:00', '20:00');
    const teacher = makeTeacher('scal-1', 'Calendar Teacher', regular);
    const from = todayKey();
    const to = addDays(from, 2);
    const weekday = new Date(`${from}T00:00:00`).getDay();
    const payload = {
      from,
      to,
      allTeachers: true,
      defaultShiftId: regular,
      secondaryShiftId: secondary,
      secondaryWeekdays: [weekday],
    };

    const previewResponse = await post('/shifts/range/preview', payload);
    assert.equal(previewResponse.status, 200, JSON.stringify(await previewResponse.clone().json()));
    const preview = (await previewResponse.json()).data;
    assert.equal(preview.teacherCount, 1);
    assert.equal(preview.dates.length, 3);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM teacher_daily_shifts').get().c, 0, 'preview must not write');

    const writeResponse = await put('/shifts/range', { ...payload, confirm: true });
    assert.equal(writeResponse.status, 200, JSON.stringify(await writeResponse.clone().json()));
    assert.equal(db.prepare("SELECT COUNT(*) c FROM teacher_daily_shifts WHERE shift_type = 'default'").get().c, 3);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM teacher_daily_shifts WHERE shift_type = 'secondary'").get().c, 1);

    const overrideResponse = await put('/shifts/overrides', {
      dates: [from], teacherIds: [teacher], shiftId: exam,
      reason: 'Exam Duty', note: 'Room 4', confirm: true,
    });
    assert.equal(overrideResponse.status, 200, JSON.stringify(await overrideResponse.clone().json()));

    const calendar = (await json(await request(`/shifts/calendar?from=${from}&to=${to}&teacher_id=${teacher}`))).data;
    assert.equal(calendar.days[0].shiftType, 'override');
    assert.equal(calendar.days[0].shift_id, exam);
    assert.equal(calendar.days[0].overrideReason, 'Exam Duty');
    assert.equal(calendar.days[0].note, 'Room 4');
    assert.equal(calendar.days[1].shiftType, 'default');
    assert.equal(calendar.days[1].shift_id, regular);

    // A named holiday remains visible and is not treated as an attendance
    // workday merely because a shift override exists.
    db.prepare("INSERT INTO calendar_holidays (name, kind, date) VALUES ('Exam holiday', 'once', ?)").run(from);
    const holidayCalendar = (await json(await request(`/shifts/calendar?from=${from}&to=${from}&teacher_id=${teacher}`))).data;
    assert.equal(holidayCalendar.days[0].isHoliday, true);
    assert.equal(holidayCalendar.days[0].expected, false);
    assert.equal(holidayCalendar.days[0].appliesToAttendance, false);

    const clearResponse = await put('/shifts/overrides', {
      dates: [from], teacherIds: [teacher], mode: 'clear', confirm: true,
    });
    assert.equal(clearResponse.status, 200);
    const cleared = (await json(await request(`/shifts/calendar?from=${from}&to=${from}&teacher_id=${teacher}`))).data;
    assert.equal(cleared.days[0].shiftType, 'secondary');
    assert.equal(cleared.days[0].shift_id, secondary);
  } finally {
    t.mock.timers.reset();
  }
});

test('past dates require explicit allowPast and a confirmation', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 9, 10, 12, 0) });
  try {
    const db = getDb();
    const shift = makeShift('Locked history shift', '08:00', '16:00', 1);
    const teacher = makeTeacher('scal-2', 'History Teacher', shift);
    const from = addDays(todayKey(), -2);
    const payload = { from, to: todayKey(), teacherIds: [teacher], defaultShiftId: shift };
    const preview = (await json(await post('/shifts/range/preview', payload))).data;
    assert.equal(preview.requiresPastConfirmation, true);
    assert.equal(preview.pastDates.length, 2);

    const before = db.prepare('SELECT COUNT(*) c FROM teacher_daily_shifts').get().c;
    const locked = await put('/shifts/range', { ...payload, confirm: true });
    assert.equal(locked.status, 409);
    const lockedBody = await locked.json();
    assert.equal(lockedBody.code, 'PAST_DATES_REQUIRED');
    assert.deepEqual(lockedBody.pastDates, preview.pastDates);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM teacher_daily_shifts').get().c, before);

    const allowed = await put('/shifts/range', { ...payload, confirm: true, allowPast: true });
    assert.equal(allowed.status, 200, JSON.stringify(await allowed.clone().json()));
    assert.ok(db.prepare('SELECT 1 FROM teacher_daily_shifts WHERE teacher_id = ? AND date = ?').get(teacher, from));
  } finally {
    t.mock.timers.reset();
  }
});

test('profile and shift-definition edits never rewrite historical attendance', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 9, 10, 12, 0) });
  try {
    const db = getDb();
    const original = makeShift('Original morning', '08:00', '16:00', 1);
    const replacement = makeShift('Replacement late', '11:00', '19:00');
    const teacher = makeTeacher('scal-3', 'Stable History', original);
    const past = '2026-10-01';
    for (const stamp of [`${past}T08:05:00`, `${past}T16:05:00`]) {
      db.prepare(
        `INSERT INTO attendance_logs (teacher_id, zk_user_id, punch_time, punch_type, source)
         VALUES (?, 'scal-3', ?, 0, 'device')`
      ).run(teacher, stamp);
    }
    recomputeDate(past);
    const before = db.prepare('SELECT * FROM processed_attendance WHERE teacher_id = ? AND work_date = ?').get(teacher, past);
    assert.equal(before.shift_id, original);
    assert.equal(before.status, 'on_time');

    const datedRowsBeforeEdit = db.prepare('SELECT COUNT(*) c FROM teacher_daily_shifts').get().c;
    const profileResponse = await put(`/teachers/${teacher}`, { shift_id: replacement });
    assert.equal(profileResponse.status, 200, JSON.stringify(await profileResponse.clone().json()));
    recomputeDate(past);
    const afterProfile = db.prepare('SELECT * FROM processed_attendance WHERE teacher_id = ? AND work_date = ?').get(teacher, past);
    assert.equal(afterProfile.shift_id, original);
    assert.equal(afterProfile.shift_start_time, '08:00');
    assert.equal(afterProfile.status, 'on_time');

    const definitionResponse = await put(`/shifts/${original}`, { start_time: '09:00', end_time: '17:00' });
    assert.equal(definitionResponse.status, 200, JSON.stringify(await definitionResponse.clone().json()));
    recomputeDate(past);
    const afterDefinition = db.prepare('SELECT * FROM processed_attendance WHERE teacher_id = ? AND work_date = ?').get(teacher, past);
    assert.equal(afterDefinition.shift_id, original);
    assert.equal(afterDefinition.shift_start_time, '08:00');
    assert.equal(afterDefinition.shift_end_time, '16:00');
    assert.equal(afterDefinition.status, 'on_time');
    assert.equal(db.prepare('SELECT COUNT(*) c FROM teacher_daily_shifts').get().c, datedRowsBeforeEdit,
      'routine edits must not backfill dated historical rows');

    const daily = (await json(await request(`/attendance/daily?date=${past}`))).data
      .find((row) => row.teacher_id === teacher);
    assert.equal(daily.shift_start, '08:00');
    assert.equal(daily.shift_name, 'Original morning');
  } finally {
    t.mock.timers.reset();
  }
});

test('default replacement and direct definition edits retain the old report shift', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 9, 10, 12, 0) });
  try {
    const db = getDb();
    db.prepare('UPDATE shifts SET is_default = 0').run();
    const oldDefault = makeShift('Old default', '07:30', '15:30', 1);
    const teacher = makeTeacher('scal-4', 'Default History', null);
    const past = '2026-09-15';
    for (const stamp of [`${past}T07:35:00`, `${past}T15:35:00`]) {
      db.prepare(
        `INSERT INTO attendance_logs (teacher_id, zk_user_id, punch_time, punch_type, source)
         VALUES (?, 'scal-4', ?, 0, 'device')`
      ).run(teacher, stamp);
    }
    recomputeDate(past);

    const created = await post('/shifts', {
      name: 'New default', start_time: '10:00', end_time: '18:00', grace_period_minutes: 10, is_default: true,
    });
    assert.equal(created.status, 201, JSON.stringify(await created.clone().json()));
    recomputeDate(past);
    let row = db.prepare('SELECT * FROM processed_attendance WHERE teacher_id = ? AND work_date = ?').get(teacher, past);
    assert.equal(row.shift_id, oldDefault);
    assert.equal(row.shift_start_time, '07:30');

    // Simulate a legacy/direct SQL edit as well as the API edit covered above.
    db.prepare('UPDATE shifts SET start_time = ?, end_time = ? WHERE id = ?').run('09:00', '17:00', oldDefault);
    recomputeDate(past);
    row = db.prepare('SELECT * FROM processed_attendance WHERE teacher_id = ? AND work_date = ?').get(teacher, past);
    assert.equal(row.shift_id, oldDefault);
    assert.equal(row.shift_start_time, '07:30');
    assert.equal(row.shift_end_time, '15:30');

    const calendar = (await json(await request(`/shifts/calendar?from=${past}&to=${past}&teacher_id=${teacher}`))).data;
    assert.equal(calendar.days[0].shift_name, 'Old default');
    assert.equal(calendar.days[0].shift_start, '07:30');
    const report = (await json(await request(`/reports/records?from=${past}&to=${past}`))).data;
    const record = report.rows.find((entry) => entry.teacherId === teacher);
    assert.equal(record.shiftStart, '07:30');
  } finally {
    t.mock.timers.reset();
  }
});

test('historical overrides never rewrite attendance and clearing reveals the underlying shift', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 9, 10, 12, 0) });
  try {
    const db = getDb();
    const regular = makeShift('Underlying regular', '08:00', '16:00', 1);
    const event = makeShift('Historical exam', '12:00', '20:00');
    const teacher = makeTeacher('scal-5', 'Clear History', regular);
    const past = '2026-10-02';
    for (const stamp of [`${past}T08:05:00`, `${past}T16:05:00`]) {
      db.prepare(
        `INSERT INTO attendance_logs (teacher_id, zk_user_id, punch_time, punch_type, source)
         VALUES (?, 'scal-5', ?, 0, 'device')`
      ).run(teacher, stamp);
    }
    recomputeDate(past);
    const before = db.prepare('SELECT * FROM processed_attendance WHERE teacher_id = ? AND work_date = ?').get(teacher, past);
    const override = await put('/shifts/overrides', {
      dates: [past], teacherIds: [teacher], shiftId: event, reason: 'Exam', confirm: true, allowPast: true,
    });
    assert.equal(override.status, 200, JSON.stringify(await override.clone().json()));
    let row = db.prepare('SELECT * FROM processed_attendance WHERE teacher_id = ? AND work_date = ?').get(teacher, past);
    assert.deepEqual(row, before, 'a historical schedule write must not recalculate attendance');
    const overriddenCalendar = (await json(await request(`/shifts/calendar?from=${past}&to=${past}&teacher_id=${teacher}`))).data;
    assert.equal(overriddenCalendar.days[0].shift_id, event);

    const cleared = await put('/shifts/overrides', {
      dates: [past], teacherIds: [teacher], mode: 'clear', confirm: true, allowPast: true,
    });
    assert.equal(cleared.status, 200, JSON.stringify(await cleared.clone().json()));
    row = db.prepare('SELECT * FROM processed_attendance WHERE teacher_id = ? AND work_date = ?').get(teacher, past);
    assert.deepEqual(row, before);
    assert.equal(row.shift_id, regular);
    assert.equal(row.shift_start_time, '08:00');
    const clearedCalendar = (await json(await request(`/shifts/calendar?from=${past}&to=${past}&teacher_id=${teacher}`))).data;
    assert.equal(clearedCalendar.days[0].shift_id, regular);
  } finally {
    t.mock.timers.reset();
  }
});

test('department scope and exact secondary dates assign only the requested roster', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 9, 10, 12, 0) });
  try {
    const db = getDb();
    const regular = makeShift('Department regular', '08:00', '16:00');
    const secondary = makeShift('Alternate secondary', '13:00', '19:00');
    const first = makeTeacher('scal-6', 'Exact One', regular, 'Exact Department');
    const second = makeTeacher('scal-7', 'Exact Two', regular, 'Exact Department');
    const other = makeTeacher('scal-8', 'Other Department', regular, 'Other Department');
    const from = '2026-11-01';
    const to = '2026-11-05';
    const secondaryDates = ['2026-11-02', '2026-11-04'];
    const payload = {
      from, to, department: 'Exact Department', defaultShiftId: regular,
      secondaryShiftId: secondary, secondaryDates,
    };
    const previewResponse = await post('/shifts/range/preview', payload);
    assert.equal(previewResponse.status, 200, JSON.stringify(await previewResponse.clone().json()));
    const preview = (await previewResponse.json()).data;
    assert.equal(preview.teacherCount, 2);
    assert.deepEqual(preview.secondaryDates, secondaryDates);
    const written = await put('/shifts/range', { ...payload, confirm: true });
    assert.equal(written.status, 200, JSON.stringify(await written.clone().json()));
    for (const teacher of [first, second]) {
      const rows = db.prepare(
        "SELECT date FROM teacher_daily_shifts WHERE teacher_id = ? AND shift_type = 'secondary' ORDER BY date"
      ).all(teacher).map((row) => row.date);
      assert.deepEqual(rows, secondaryDates);
      assert.equal(db.prepare(
        "SELECT COUNT(*) c FROM teacher_daily_shifts WHERE teacher_id = ? AND shift_type = 'default' AND date BETWEEN ? AND ?"
      ).get(teacher, from, to).c, 5);
    }
    assert.equal(db.prepare(
      "SELECT COUNT(*) c FROM teacher_daily_shifts WHERE teacher_id = ? AND date BETWEEN ? AND ?"
    ).get(other, from, to).c, 0);
  } finally {
    t.mock.timers.reset();
  }
});

test('working-pattern edits leave historical attendance rows untouched', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 9, 10, 12, 0) });
  try {
    const db = getDb();
    const regular = makeShift('Pattern regular', '08:00', '16:00', 1);
    const teacher = makeTeacher('scal-10', 'Pattern History', regular);
    const past = '2026-10-01';
    for (const stamp of [`${past}T08:05:00`, `${past}T16:05:00`]) {
      db.prepare(
        `INSERT INTO attendance_logs (teacher_id, zk_user_id, punch_time, punch_type, source)
         VALUES (?, 'scal-10', ?, 0, 'device')`
      ).run(teacher, stamp);
    }
    recomputeDate(past);
    const before = db.prepare('SELECT * FROM processed_attendance WHERE teacher_id = ? AND work_date = ?').get(teacher, past);
    assert.ok(before);
    const updated = await put(`/teachers/${teacher}`, { working_days: [1] });
    assert.equal(updated.status, 200, JSON.stringify(await updated.clone().json()));
    const after = db.prepare('SELECT * FROM processed_attendance WHERE teacher_id = ? AND work_date = ?').get(teacher, past);
    assert.deepEqual(after, before);
  } finally {
    t.mock.timers.reset();
  }
});

test('deleting an unused definition retains dated and attendance snapshots', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 9, 10, 12, 0) });
  try {
    const db = getDb();
    db.prepare('UPDATE shifts SET is_default = 0').run();
    const disposable = makeShift('Disposable history shift', '08:00', '16:00', 1);
    const teacher = makeTeacher('scal-9', 'Snapshot Only', null, 'Snapshot Department');
    const past = '2026-09-20';
    for (const stamp of [`${past}T08:05:00`, `${past}T16:05:00`]) {
      db.prepare(
        `INSERT INTO attendance_logs (teacher_id, zk_user_id, punch_time, punch_type, source)
         VALUES (?, 'scal-9', ?, 0, 'device')`
      ).run(teacher, stamp);
    }
    recomputeDate(past);
    const removed = await request(`/shifts/${disposable}`, { method: 'DELETE' });
    assert.equal(removed.status, 200, JSON.stringify(await removed.clone().json()));
    recomputeDate(past);
    const row = db.prepare('SELECT * FROM processed_attendance WHERE teacher_id = ? AND work_date = ?').get(teacher, past);
    assert.equal(row.shift_id, null);
    assert.equal(row.shift_name, 'Disposable history shift');
    assert.equal(row.shift_start_time, '08:00');
    const daily = (await json(await request(`/attendance/daily?date=${past}`))).data
      .find((entry) => entry.teacher_id === teacher);
    assert.equal(daily.shift_name, 'Disposable history shift');
    assert.equal(daily.shift_start, '08:00');
  } finally {
    t.mock.timers.reset();
  }
});
