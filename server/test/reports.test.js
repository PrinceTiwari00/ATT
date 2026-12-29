/**
 * Attendance reports for any date range (GET /api/reports/monthly + /records).
 *
 * What is pinned here:
 *   • a custom From → To range returns exactly the numbers for those days, and a
 *     range that equals a BS month is identical to the bsYear/bsMonth request;
 *   • the maths (present / absent / late / early / overtime / off-day work) with
 *     hand-computed expectations for part-time and full-time staff;
 *   • TODAY is still in progress: nobody is marked absent for it before it is
 *     over, and early departure / overtime wait for the day to finish;
 *   • ranges longer than the 62-day processing guard are fully back-filled
 *     (they used to be silently truncated, which turned punched days into
 *     absences);
 *   • request validation answers 422, never 500;
 *   • the day-by-day records add up to the per-person totals;
 *   • an independent oracle recomputes the totals from raw punches using only
 *     the documented rules, then must agree with the API.
 *
 * Gregorian reference (2026): 14 Apr = Tue (1 Baisakh 2083 BS); 20 Apr = Mon;
 * 24 Apr = Fri. Default school week Mon–Fri; shift 08:00–16:00, grace 10 min.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.ATT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'att-reports-'));
process.env.ZK_MODE = 'mock';
process.env.SEED_DEMO = 'false';
delete process.env.APP_PASSWORD;

const { bootServer } = require('../src/bootstrap');
const { getDb } = require('../src/db/connection');
const { addDays, eachDay } = require('../src/lib/localDate');
const { ensureProcessed } = require('../src/services/processor');
const { overtimeMinutes, classifyDay, MAX_REPORT_DAYS } = require('../src/services/reports');

let server;
let base;
const json = (response) => response.json();
const get = (route) => fetch(`${base}/api${route}`);
const getJson = (route) => get(route).then(json);

const weekdayOf = (dateKey) => {
  const [year, month, day] = dateKey.split('-').map(Number);
  return new Date(year, month - 1, day).getDay();
};
const days = (from, to) => [...eachDay(from, to)];
const SCHOOL_WEEK = [1, 2, 3, 4, 5];
const schoolDaysIn = (from, to) => days(from, to).filter((date) => SCHOOL_WEEK.includes(weekdayOf(date)));
const at = (year, month, day, hour = 12, minute = 0) => new Date(year, month - 1, day, hour, minute);

/** Wipe people, punches and calendar decisions so each test starts clean. */
function reset() {
  getDb().exec(`
    DELETE FROM processed_attendance;
    DELETE FROM attendance_logs;
    DELETE FROM teachers;
    DELETE FROM calendar_holidays;
    DELETE FROM calendar_day_overrides;
    UPDATE calendar_settings SET working_days = '[1,2,3,4,5]' WHERE id = 1;
  `);
}

function addTeacher({ zk, name, pattern = null, status = 'active' }) {
  const info = getDb()
    .prepare(
      `INSERT INTO teachers (zk_user_id, full_name, department, designation, status, employment_type, working_days)
       VALUES (?, ?, 'General', 'Teacher', ?, ?, ?)`
    )
    .run(zk, name, status, pattern ? 'part_time' : 'full_time', pattern ? JSON.stringify(pattern) : null);
  return { id: Number(info.lastInsertRowid), zk };
}

/** Raw punches straight into the ledger; `times` are 'HH:MM' on `date`. */
function punch(teacher, date, ...times) {
  const insert = getDb().prepare(
    `INSERT INTO attendance_logs (teacher_id, zk_user_id, punch_time, punch_type, source)
     VALUES (?, ?, ?, 0, 'device')`
  );
  for (const time of times) insert.run(teacher.id, teacher.zk, `${date}T${time}:00`);
}

function holiday(date, name = 'Test holiday') {
  getDb().prepare("INSERT INTO calendar_holidays (name, kind, date) VALUES (?, 'once', ?)").run(name, date);
}
function workDay(date) {
  getDb().prepare('INSERT INTO calendar_day_overrides (date, is_working, note) VALUES (?, 1, NULL)').run(date);
}

const rangeUrl = (from, to) => `/reports/monthly?from=${from}&to=${to}`;
const recordsUrl = (from, to) => `/reports/records?from=${from}&to=${to}`;
const personRow = (report, teacher) => report.data.staff.find((row) => row.id === teacher.id);

/** The numbers a person's report row is checked against. */
const figures = (row) => ({
  scheduled: row.scheduledWorkdays,
  elapsed: row.workingDays,
  present: row.presentDays,
  absent: row.absentDays,
  pending: row.pendingDays,
  late: [row.lateDays, row.lateMinutes],
  early: [row.earlyDepartureDays, row.earlyMinutes],
  overtime: [row.overtimeDays, row.overtimeMinutes],
  offDay: row.nonWorkingDayPunches,
});

test.before(async () => {
  server = await bootServer({ port: 0, poll: false, mode: 'test' });
  base = server.url;
  getDb()
    .prepare(
      `INSERT INTO shifts (name, start_time, end_time, grace_period_minutes, is_default)
       VALUES ('School day', '08:00', '16:00', 10, 1)`
    )
    .run();
});

test.after(async () => {
  await server?.close();
});

/* ───────────────────────── exact numbers for a custom range ───────────────────────── */

test('a custom From → To range totals exactly those days (full-time and part-time staff)', async (t) => {
  reset();
  const anita = addTeacher({ zk: '8101', name: 'Anita Full' });
  const pooja = addTeacher({ zk: '8102', name: 'Pooja Mon-Wed-Fri', pattern: [1, 3, 5] });
  const newcomer = addTeacher({ zk: '8103', name: 'Newcomer No Punches' });
  const left = addTeacher({ zk: '8104', name: 'Left The School', status: 'inactive' });

  // Anita — Wed 15 … Fri 24 April.
  punch(anita, '2026-04-15', '07:58', '16:20'); // on time, 20 min overtime
  punch(anita, '2026-04-16', '08:25', '15:30'); // late 25, early 30
  //   Fri 17: nothing → absent
  punch(anita, '2026-04-18', '09:00', '12:00'); // Saturday → off-day work
  punch(anita, '2026-04-20', '08:05'); //          single punch → present, no check-out
  punch(anita, '2026-04-21', '08:11', '16:00'); // 1 min past grace → late 11, leaves exactly on time
  //   Wed 22: nothing → absent
  punch(anita, '2026-04-23', '08:10', '16:05'); // exactly at the end of grace → NOT late; 5 min overtime
  punch(anita, '2026-04-24', '08:00', '16:00');
  // Pooja — Mon/Wed/Fri only.
  punch(pooja, '2026-04-15', '08:00', '16:00');
  punch(pooja, '2026-04-16', '09:00', '10:00'); // Thursday is not her day → off-pattern, never late
  //   Fri 17, Wed 22: nothing → absent
  punch(pooja, '2026-04-20', '08:00', '12:00'); // early 240
  punch(pooja, '2026-04-24', '08:30', '16:00'); // late 30
  punch(left, '2026-04-15', '08:00', '16:00'); //  inactive staff never appear

  t.mock.timers.enable({ apis: ['Date'], now: at(2026, 5, 20) });
  try {
    const res = await get(rangeUrl('2026-04-15', '2026-04-24'));
    assert.equal(res.status, 200);
    const report = await json(res);

    assert.equal(report.data.period.kind, 'range');
    assert.equal(report.data.period.from, '2026-04-15');
    assert.equal(report.data.period.to, '2026-04-24');
    assert.equal(report.data.period.asOf, '2026-04-24');
    assert.equal(report.data.period.totalCalendarDays, 10);
    assert.equal(report.data.period.bsLabel, '2–11 Baisakh 2083 BS');
    assert.equal(report.data.period.bsYear, null);
    assert.equal(report.data.period.todayInProgress, false);

    assert.equal(personRow(report, left), undefined, 'inactive staff are not in the report');
    assert.equal(report.data.summary.staffCount, 3);

    assert.deepEqual(figures(personRow(report, anita)), {
      scheduled: 8, elapsed: 8, present: 6, absent: 2, pending: 0,
      late: [2, 36], early: [1, 30], overtime: [2, 25], offDay: 1,
    });
    assert.deepEqual(figures(personRow(report, pooja)), {
      scheduled: 5, elapsed: 5, present: 3, absent: 2, pending: 0,
      late: [1, 30], early: [1, 240], overtime: [0, 0], offDay: 1,
    });
    assert.deepEqual(figures(personRow(report, newcomer)), {
      scheduled: 8, elapsed: 8, present: 0, absent: 8, pending: 0,
      late: [0, 0], early: [0, 0], overtime: [0, 0], offDay: 0,
    });

    // The school summary is the sum of the people, and the school-day count is
    // the school's own (Mon–Fri), not anyone's personal pattern.
    const { summary } = report.data;
    assert.equal(summary.calendarWorkdays, 8);
    assert.equal(summary.completedWorkdays, 8);
    assert.equal(summary.remainingWorkdays, 0);
    assert.equal(summary.presentDays, 9);
    assert.equal(summary.absentDays, 12);
    assert.equal(summary.expectedStaffDays, 21);
    assert.equal(summary.scheduledStaffDays, 21);
    assert.equal(summary.lateMinutes, 66);
    assert.equal(summary.earlyMinutes, 270);
    assert.equal(summary.overtimeMinutes, 25);
    assert.equal(summary.nonWorkingDayPunches, 2);

    // Same answer whether the days were back-filled lazily by the report or
    // already processed by the recompute job.
    const recompute = await fetch(`${base}/api/attendance/recompute`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: '2026-04-15', to: '2026-04-24' }),
    });
    assert.equal(recompute.status, 200);
    const again = await getJson(rangeUrl('2026-04-15', '2026-04-24'));
    assert.deepEqual(again.data.staff, report.data.staff);
    assert.deepEqual(again.data.summary, report.data.summary);
  } finally {
    t.mock.timers.reset();
  }
});

test('a range that is exactly one BS month is identical to the bsYear/bsMonth request', async (t) => {
  reset();
  const anita = addTeacher({ zk: '8201', name: 'Anita Month' });
  punch(anita, '2026-04-15', '08:30', '16:30');
  punch(anita, '2026-05-14', '08:00', '15:00');
  holiday('2026-04-20', 'Foundation day');

  t.mock.timers.enable({ apis: ['Date'], now: at(2026, 6, 1) });
  try {
    const month = await getJson('/reports/monthly?bsYear=2083&bsMonth=1');
    const range = await getJson(rangeUrl('2026-04-14', '2026-05-14'));

    assert.equal(month.data.period.kind, 'month');
    assert.equal(range.data.period.kind, 'month');
    assert.equal(range.data.period.bsYear, 2083);
    assert.equal(range.data.period.bsMonth, 1);
    assert.equal(range.data.period.bsMonthName, 'Baisakh');
    assert.equal(range.data.period.bsLabel, 'Baisakh 2083 BS');
    assert.deepEqual(range.data, month.data);

    // One day short of the month is a plain range.
    const almost = await getJson(rangeUrl('2026-04-14', '2026-05-13'));
    assert.equal(almost.data.period.kind, 'range');
    assert.equal(almost.data.period.bsLabel, '1–30 Baisakh 2083 BS'); // 13 May is the 30th of 31 days
  } finally {
    t.mock.timers.reset();
  }
});

test('ranges may cross BS months and years, and a single day is a valid range', async (t) => {
  reset();
  const anita = addTeacher({ zk: '8301', name: 'Anita Cross' });
  // 2083-12-30 BS → 2084-01-01 BS  =  13–15 April 2027.
  punch(anita, '2027-04-13', '08:00', '16:00');

  t.mock.timers.enable({ apis: ['Date'], now: at(2027, 5, 1) });
  try {
    const crossYear = await getJson(rangeUrl('2027-04-10', '2027-04-20'));
    assert.match(crossYear.data.period.bsLabel, /Chaitra 2083 – \d+ Baisakh 2084 BS$/);

    const one = await getJson(rangeUrl('2027-04-13', '2027-04-13'));
    assert.equal(one.data.period.totalCalendarDays, 1);
    assert.match(one.data.period.bsLabel, /^\d+ Chaitra 2083 BS$/);
    assert.equal(personRow(one, anita).presentDays, 1);
    assert.equal(personRow(one, anita).scheduledWorkdays, 1); // Tue 13 Apr 2027
  } finally {
    t.mock.timers.reset();
  }
});

/* ───────────────────────────── a day that is still in progress ───────────────────────────── */

test('today is in progress: no absence until it is over, early/overtime wait for the day to finish', async (t) => {
  reset();
  const ann = addTeacher({ zk: '8401', name: 'Ann single punch' });
  const bob = addTeacher({ zk: '8402', name: 'Bob not here yet' });
  const cara = addTeacher({ zk: '8403', name: 'Cara two punches' });
  const dan = addTeacher({ zk: '8404', name: 'Dan late today' });
  const eve = addTeacher({ zk: '8405', name: 'Eve Mon-Wed-Fri', pattern: [1, 3, 5] });

  const mondayToThursday = ['2026-04-20', '2026-04-21', '2026-04-22', '2026-04-23'];
  for (const person of [ann, bob, cara, dan]) {
    for (const date of mondayToThursday) {
      if (person === ann && date === '2026-04-21') continue; // Ann: absent on Tuesday
      punch(person, date, '08:00', '16:00');
    }
  }
  // Eve works Mon/Wed/Fri: present Mon + Wed, and also came in on a Thursday (not her day).
  punch(eve, '2026-04-20', '08:00', '16:00');
  punch(eve, '2026-04-22', '08:00', '16:00');
  punch(eve, '2026-04-23', '09:00', '12:00');
  // Fri 24 April (today).
  punch(ann, '2026-04-24', '07:55'); //           arrived, still at work
  //                                              Bob: nothing yet; Eve: nothing yet
  punch(cara, '2026-04-24', '07:55', '09:30'); // a mid-morning second punch is not a departure
  punch(dan, '2026-04-24', '08:40'); //           late is known from the first punch

  // 10:00 on Friday 24 April.
  t.mock.timers.enable({ apis: ['Date'], now: at(2026, 4, 24, 10, 0) });
  try {
    const morning = await getJson(rangeUrl('2026-04-20', '2026-04-24'));
    assert.equal(morning.data.period.todayInProgress, true);
    assert.equal(morning.data.period.asOf, '2026-04-24');

    // Ann: absent Tuesday only; today counts as present.
    assert.deepEqual(figures(personRow(morning, ann)), {
      scheduled: 5, elapsed: 5, present: 4, absent: 1, pending: 0,
      late: [0, 0], early: [0, 0], overtime: [0, 0], offDay: 0,
    });
    // Bob: today is PENDING — not an absence, and not yet counted as elapsed.
    assert.deepEqual(figures(personRow(morning, bob)), {
      scheduled: 5, elapsed: 4, present: 4, absent: 0, pending: 1,
      late: [0, 0], early: [0, 0], overtime: [0, 0], offDay: 0,
    });
    // Cara: the 09:30 punch is NOT counted as leaving 6.5 hours early.
    assert.deepEqual(figures(personRow(morning, cara)), {
      scheduled: 5, elapsed: 5, present: 5, absent: 0, pending: 0,
      late: [0, 0], early: [0, 0], overtime: [0, 0], offDay: 0,
    });
    // Dan: lateness is final once he has punched in.
    assert.deepEqual(figures(personRow(morning, dan)).late, [1, 40]);
    // Eve (Mon/Wed/Fri): Tue 21 and Thu 23 are not her days; today is pending for her too.
    assert.deepEqual(figures(personRow(morning, eve)), {
      scheduled: 3, elapsed: 2, present: 2, absent: 0, pending: 1,
      late: [0, 0], early: [0, 0], overtime: [0, 0], offDay: 1,
    });
    assert.equal(morning.data.summary.pendingDays, 2); // Bob and Eve
    assert.equal(morning.data.summary.inProgressWorkdays, 1);
    assert.equal(morning.data.summary.completedWorkdays, 4); // Mon–Thu are over
    assert.equal(morning.data.summary.remainingWorkdays, 0);

    // The daily records say the same, per day.
    const records = (await getJson(recordsUrl('2026-04-24', '2026-04-24'))).data.rows;
    const todayOf = (teacher) => records.find((row) => row.teacherId === teacher.id);
    assert.equal(todayOf(bob).result, 'pending');
    assert.equal(todayOf(bob).inProgress, true);
    assert.equal(todayOf(cara).result, 'present');
    assert.equal(todayOf(cara).earlyMinutes, null, 'departure is not known until the day is over');
    assert.equal(todayOf(cara).overtimeMinutes, null);
  } finally {
    t.mock.timers.reset();
  }

  // The same punches, once Friday is over (00:30 on Saturday).
  t.mock.timers.enable({ apis: ['Date'], now: at(2026, 4, 25, 0, 30) });
  try {
    const evening = await getJson(rangeUrl('2026-04-20', '2026-04-24'));
    assert.equal(evening.data.period.todayInProgress, false);
    assert.deepEqual(figures(personRow(evening, bob)), {
      scheduled: 5, elapsed: 5, present: 4, absent: 1, pending: 0,
      late: [0, 0], early: [0, 0], overtime: [0, 0], offDay: 0,
    });
    // Cara's last punch really was 09:30 → 390 minutes before 16:00.
    assert.deepEqual(figures(personRow(evening, cara)).early, [1, 390]);
    // Eve did not come on her Friday either: now it is final.
    assert.deepEqual(figures(personRow(evening, eve)).absent, 1);
    assert.equal(evening.data.summary.pendingDays, 0);
    assert.equal(evening.data.summary.completedWorkdays, 5);
    assert.equal(evening.data.summary.inProgressWorkdays, 0);
  } finally {
    t.mock.timers.reset();
  }
});

test('"today in progress" is only claimed when somebody is actually scheduled today', async (t) => {
  reset();
  const ann = addTeacher({ zk: '8451', name: 'Ann Weekdays' });
  const sam = addTeacher({ zk: '8452', name: 'Sam Saturdays', pattern: [6] });
  const week = rangeUrl('2026-04-20', '2026-04-26'); // Mon 20 … Sun 26 April

  // Saturday 25 April: the school is closed, but Sam is scheduled on Saturdays.
  t.mock.timers.enable({ apis: ['Date'], now: at(2026, 4, 25, 11, 0) });
  try {
    const saturday = await getJson(week);
    assert.equal(saturday.data.period.todayInProgress, true, 'Sam is due today and has not punched yet');
    assert.equal(personRow(saturday, sam).pendingDays, 1);
    assert.equal(saturday.data.summary.inProgressWorkdays, 0, 'but it is not a SCHOOL working day');
  } finally {
    t.mock.timers.reset();
  }

  // Sunday 26 April: nobody is scheduled, so there is nothing provisional to warn about.
  t.mock.timers.enable({ apis: ['Date'], now: at(2026, 4, 26, 11, 0) });
  try {
    const sunday = await getJson(week);
    assert.equal(sunday.data.period.todayInProgress, false);
    assert.equal(personRow(sunday, ann).pendingDays, 0);
  } finally {
    t.mock.timers.reset();
  }

  // A school holiday on a weekday behaves the same.
  holiday('2026-04-22', 'Closed');
  t.mock.timers.enable({ apis: ['Date'], now: at(2026, 4, 22, 11, 0) });
  try {
    const closed = await getJson(week);
    assert.equal(closed.data.period.todayInProgress, false);
    assert.equal(closed.data.summary.pendingDays, 0);
  } finally {
    t.mock.timers.reset();
  }
});

test('a range that has not started yet counts nothing as present or absent', async (t) => {
  reset();
  const ann = addTeacher({ zk: '8501', name: 'Ann Future' });
  t.mock.timers.enable({ apis: ['Date'], now: at(2026, 4, 14) });
  try {
    const report = await getJson(rangeUrl('2026-04-20', '2026-04-24'));
    assert.equal(report.data.period.asOf, null);
    assert.deepEqual(figures(personRow(report, ann)), {
      scheduled: 5, elapsed: 0, present: 0, absent: 0, pending: 0,
      late: [0, 0], early: [0, 0], overtime: [0, 0], offDay: 0,
    });
    assert.equal(report.data.summary.remainingWorkdays, 5);
    assert.deepEqual((await getJson(recordsUrl('2026-04-20', '2026-04-24'))).data.rows, []);
  } finally {
    t.mock.timers.reset();
  }
});

/* ─────────────────────── ranges longer than the 62-day processing guard ─────────────────────── */

for (const span of [62, 63, 181]) {
  test(`a ${span}-day range is fully processed (no day is silently left as an absence)`, async (t) => {
    reset();
    const larry = addTeacher({ zk: '8601', name: `Larry ${span}` });
    const to = '2026-06-30';
    const from = addDays(to, -(span - 1));
    const school = schoolDaysIn(from, to);
    for (const date of school) punch(larry, date, '08:00', '16:00');

    t.mock.timers.enable({ apis: ['Date'], now: at(2026, 6, 30, 18, 0) });
    try {
      const report = await getJson(rangeUrl(from, to));
      assert.equal(report.data.period.totalCalendarDays, span);
      const row = personRow(report, larry);
      assert.equal(row.scheduledWorkdays, school.length);
      assert.equal(row.presentDays, school.length, 'every punched day must be counted — also past day 62');
      assert.equal(row.absentDays, 0);
      assert.equal(
        getDb().prepare('SELECT MAX(work_date) AS last FROM processed_attendance WHERE teacher_id = ?').get(larry.id).last,
        school[school.length - 1],
        'the last day of the range was processed'
      );
    } finally {
      t.mock.timers.reset();
    }
  });
}

test('ensureProcessed keeps its 62-day default and honours an explicit maxDays', (t) => {
  reset();
  addTeacher({ zk: '8701', name: 'Ann Guard' });
  const lastProcessed = () => getDb().prepare('SELECT MAX(work_date) AS last FROM processed_attendance').get().last;
  t.mock.timers.enable({ apis: ['Date'], now: at(2026, 6, 30) });
  try {
    // 1 Mar is a Sunday: only school days get a row, so the last row is the last SCHOOL day examined.
    ensureProcessed('2026-03-01', '2026-06-01', { maxDays: 3 });
    assert.equal(lastProcessed(), '2026-03-03'); // examined 1, 2, 3 March
    ensureProcessed('2026-03-01', '2026-06-01');
    assert.equal(lastProcessed(), '2026-05-01'); // the 62nd day from 1 March (31 + 30 + 1)
  } finally {
    t.mock.timers.reset();
  }
});

/* ───────────────────────────────────────── validation ───────────────────────────────────────── */

test('bad report requests answer 422 with a reason — never a 500', async () => {
  const cases = [
    ['/reports/monthly', /Choose a BS month .* or a date range/],
    ['/reports/monthly?from=2026-04-14', /valid start and end date/],
    ['/reports/monthly?to=2026-04-14', /valid start and end date/],
    ['/reports/monthly?from=2026-04-14&to=2026-4-20', /valid start and end date/],
    ['/reports/monthly?from=2026-02-30&to=2026-03-02', /valid start and end date/],
    ['/reports/monthly?from=today&to=tomorrow', /valid start and end date/],
    ['/reports/monthly?from=2026-04-14&from=2026-04-15&to=2026-04-20', /valid start and end date/],
    ['/reports/monthly?from=2026-05-01&to=2026-04-01', /end date must not be before/],
    [`/reports/monthly?from=2026-01-01&to=${addDays('2026-01-01', MAX_REPORT_DAYS)}`, /366 days or fewer/],
    ['/reports/monthly?from=1900-01-01&to=1900-01-31', /supported BS calendar/],
    ['/reports/monthly?from=1943-04-13&to=1943-04-20', /supported BS calendar/],
    ['/reports/monthly?from=2034-04-13&to=2034-04-14', /supported BS calendar/],
    ['/reports/monthly?bsYear=1999&bsMonth=1', /Choose a BS month between 2000 and 2090/],
    ['/reports/monthly?bsYear=2083&bsMonth=13', /Choose a BS month between 2000 and 2090/],
    ['/reports/monthly?bsYear=2083&bsMonth=0', /Choose a BS month between 2000 and 2090/],
    ['/reports/monthly?bsYear=abc&bsMonth=1', /Choose a BS month between 2000 and 2090/],
    ['/reports/records?from=2026-04-14', /valid start and end date/],
    ['/reports/records?from=2026-05-01&to=2026-04-01', /end date must not be before/],
    ['/reports/records', /Choose a BS month .* or a date range/],
  ];
  for (const [route, pattern] of cases) {
    const res = await get(route);
    assert.equal(res.status, 422, `${route} should be rejected`);
    const body = await json(res);
    assert.match(body.error, pattern, route);
  }
});

test('the monthly report carries the school name from Settings for the Excel title', async (t) => {
  const setSchoolName = (name) => fetch(`${base}/api/system/settings`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ 'school.name': name }),
  });
  t.after(() => setSchoolName(''));
  delete process.env.ATT_SCHOOL_NAME;
  await setSchoolName('');

  // Nothing is invented: an unset name is an empty string, never a made-up title.
  const unset = await getJson('/reports/monthly?bsYear=2083&bsMonth=9');
  assert.deepEqual(unset.data.school, { name: '' });

  const saved = await setSchoolName('  Zenith Secondary School ');
  assert.equal(saved.status, 200);

  // Both ways of asking for a period carry it …
  assert.deepEqual((await getJson('/reports/monthly?bsYear=2083&bsMonth=9')).data.school, { name: 'Zenith Secondary School' });
  assert.deepEqual((await getJson(rangeUrl('2026-12-21', '2026-12-29'))).data.school, { name: 'Zenith Secondary School' });
  // … the rest of the payload is untouched, and the records feed has no use for it.
  const report = (await getJson(rangeUrl('2026-12-21', '2026-12-29'))).data;
  assert.deepEqual(Object.keys(report).sort(), ['holidays', 'period', 'school', 'staff', 'summary', 'workingDays']);
  assert.equal('school' in (await getJson(recordsUrl('2026-12-21', '2026-12-29'))).data, false);

  // An over-long name is a 422 from the settings API, not a broken title.
  assert.equal((await setSchoolName('x'.repeat(121))).status, 422);
  assert.equal((await getJson(rangeUrl('2026-12-21', '2026-12-29'))).data.school.name, 'Zenith Secondary School');
});

test('the longest allowed range (366 days) is accepted, the first supported BS day included', async (t) => {
  reset();
  addTeacher({ zk: '8801', name: 'Ann Longest' });
  t.mock.timers.enable({ apis: ['Date'], now: at(2026, 6, 30) });
  try {
    const last = addDays('2026-01-01', MAX_REPORT_DAYS - 1);
    const res = await get(rangeUrl('2026-01-01', last));
    assert.equal(res.status, 200);
    assert.equal((await json(res)).data.period.totalCalendarDays, MAX_REPORT_DAYS);
    // First supported BS day (1 Baisakh 2000 BS) is a valid start.
    assert.equal((await get(rangeUrl('1943-04-14', '1943-04-14'))).status, 200);
  } finally {
    t.mock.timers.reset();
  }
});

/* ────────────────────────────── day-by-day records ↔ totals ────────────────────────────── */

test('daily records add up to the per-person totals and explain every day', async (t) => {
  reset();
  const anita = addTeacher({ zk: '8901', name: 'Anita Records' });
  const pooja = addTeacher({ zk: '8902', name: 'Pooja Records', pattern: [1, 3, 5] });
  holiday('2026-04-21', 'Test holiday');
  workDay('2026-04-18'); // make-up Saturday

  punch(anita, '2026-04-15', '08:20', '16:30'); // late 20, overtime 30
  punch(anita, '2026-04-18', '08:00', '16:00'); // the make-up Saturday
  punch(anita, '2026-04-21', '09:00', '10:00'); // on the holiday → off-day work
  punch(anita, '2026-04-22', '08:00', '14:00'); // early 120
  punch(pooja, '2026-04-15', '08:00', '16:00');
  punch(pooja, '2026-04-17', '08:12', '12:00'); // late 12, early 240
  punch(pooja, '2026-04-18', '08:00', '16:00'); // make-up Saturday is not her day → off-pattern

  t.mock.timers.enable({ apis: ['Date'], now: at(2026, 5, 3) });
  try {
    const from = '2026-04-14';
    const to = '2026-04-24';
    const totals = await getJson(rangeUrl(from, to));
    const records = await getJson(recordsUrl(from, to));
    assert.deepEqual(records.data.summary, totals.data.summary);
    assert.equal(records.data.rows.length, 2 * days(from, to).length);

    for (const teacher of [anita, pooja]) {
      const mine = records.data.rows.filter((row) => row.teacherId === teacher.id);
      assert.deepEqual(mine.map((row) => row.date), days(from, to), 'one row per day, in date order');
      const count = (result) => mine.filter((row) => row.result === result).length;
      const sum = (key) => mine.reduce((total, row) => total + (row[key] || 0), 0);
      const row = personRow(totals, teacher);

      assert.equal(count('present'), row.presentDays);
      assert.equal(count('absent'), row.absentDays);
      assert.equal(count('pending'), row.pendingDays);
      assert.equal(count('off_day_work'), row.nonWorkingDayPunches);
      assert.equal(count('present') + count('absent') + count('pending'), row.scheduledWorkdays);
      assert.equal(sum('lateMinutes'), row.lateMinutes);
      assert.equal(sum('earlyMinutes'), row.earlyMinutes);
      assert.equal(sum('overtimeMinutes'), row.overtimeMinutes);
      assert.equal(mine.filter((r) => r.status === 'late' || r.status === 'late_early').length, row.lateDays);
      assert.equal(mine.filter((r) => r.status === 'early' || r.status === 'late_early').length, row.earlyDepartureDays);
      assert.equal(mine.filter((r) => r.overtimeMinutes > 0).length, row.overtimeDays);
    }

    const rowFor = (teacher, date) => records.data.rows.find((r) => r.teacherId === teacher.id && r.date === date);
    assert.equal(rowFor(anita, '2026-04-15').status, 'late');
    assert.equal(rowFor(anita, '2026-04-15').lateMinutes, 20);
    assert.equal(rowFor(anita, '2026-04-15').overtimeMinutes, 30);
    assert.equal(rowFor(anita, '2026-04-15').checkIn, '2026-04-15T08:20:00');
    assert.equal(rowFor(anita, '2026-04-15').dayType, 'working');
    assert.equal(rowFor(anita, '2026-04-16').result, 'absent');
    assert.equal(rowFor(anita, '2026-04-18').dayType, 'working', 'a make-up Saturday is a working day');
    assert.equal(rowFor(anita, '2026-04-19').dayType, 'weekly_off');
    assert.equal(rowFor(anita, '2026-04-19').result, 'off');
    assert.equal(rowFor(anita, '2026-04-21').dayType, 'holiday');
    assert.deepEqual(rowFor(anita, '2026-04-21').holidayNames, ['Test holiday']);
    assert.equal(rowFor(anita, '2026-04-21').result, 'off_day_work');
    assert.equal(rowFor(pooja, '2026-04-17').status, 'late_early');
    assert.equal(rowFor(pooja, '2026-04-16').dayType, 'not_their_day');
    assert.equal(rowFor(pooja, '2026-04-18').dayType, 'not_their_day');
    assert.equal(rowFor(pooja, '2026-04-18').result, 'off_day_work');
    assert.equal(rowFor(pooja, '2026-04-18').lateMinutes, null, 'off-pattern days are never judged late');
    assert.equal(records.data.period.todayInProgress, false);
  } finally {
    t.mock.timers.reset();
  }
});

/* ───────────────────────────────────── helper units ───────────────────────────────────── */

test('overtimeMinutes copes with unpadded shift times and overnight shifts', () => {
  const row = (shiftStart, shiftEnd, checkOut, workDate = '2026-04-20') => ({
    shift_start: shiftStart, shift_end: shiftEnd, check_out: checkOut, work_date: workDate,
  });
  assert.equal(overtimeMinutes(row('08:00', '16:00', '2026-04-20T17:00:00')), 60);
  assert.equal(overtimeMinutes(row('08:00', '16:00', '2026-04-20T16:00:00')), 0);
  assert.equal(overtimeMinutes(row('08:00', '16:00', '2026-04-20T15:30:00')), 0);
  assert.equal(overtimeMinutes(row('8:00', '16:00', '2026-04-20T17:00:00')), 60);
  assert.equal(overtimeMinutes(row('9:00', '5:00', '2026-04-20T17:30:00')), 0, '5:00 is 05:00 → overnight shift');
  // Night shift 22:00 → 06:00 that ends the next morning.
  assert.equal(overtimeMinutes(row('22:00', '6:00', '2026-04-21T06:30:00')), 30);
  assert.equal(overtimeMinutes(row('22:00', '06:00', '2026-04-21T05:30:00')), 0);
  // Nothing to compare against.
  assert.equal(overtimeMinutes(row('08:00', '16:00', null)), 0);
  assert.equal(overtimeMinutes(row(null, null, '2026-04-20T17:00:00')), 0);
});

test('classifyDay separates settled days from the day in progress', () => {
  const today = '2026-04-24';
  const check = (date, expected, punched) => classifyDay({ date, today, expected, punched });
  assert.equal(check('2026-04-23', true, true), 'present');
  assert.equal(check('2026-04-23', true, false), 'absent');
  assert.equal(check('2026-04-24', true, true), 'present');
  assert.equal(check('2026-04-24', true, false), 'pending');
  assert.equal(check('2026-04-25', true, false), 'upcoming');
  assert.equal(check('2026-04-23', false, true), 'off_day_work');
  assert.equal(check('2026-04-23', false, false), 'off');
  assert.equal(check('2026-04-25', false, false), 'off');
});

/* ───────────────────────────── independent oracle (differential) ─────────────────────────────
 *
 * Recomputes every figure from RAW punches with a few lines per README rule —
 * no processed_attendance, no services/calendar.js, no attendanceLogic.js —
 * and demands the API agrees, for several seeded random months, with the clock
 * both after the range and in the middle of it.
 */
function seeded(seed) {
  let state = seed >>> 0 || 1;
  const next = () => ((state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  return { pick: (list) => list[Math.floor(next() * list.length)], chance: (p) => next() < p };
}
const hhmm = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const minutesOf = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

function oracle({ staff, from, to, today, closed, makeup, schoolWeek }) {
  const open = (date) => (makeup.has(date) ? true : closed.has(date) ? false : schoolWeek.includes(weekdayOf(date)));
  const out = new Map();
  for (const person of staff) {
    const due = (date) => {
      if (!person.pattern) return open(date);
      if (makeup.has(date)) return person.pattern.includes(weekdayOf(date));
      if (closed.has(date)) return false;
      return person.pattern.includes(weekdayOf(date));
    };
    const total = {
      scheduled: 0, elapsed: 0, present: 0, absent: 0, pending: 0, upcoming: 0, lateDays: 0, lateMin: 0,
      earlyDays: 0, earlyMin: 0, otDays: 0, otMin: 0, offDay: 0,
    };
    for (const date of days(from, to)) {
      const stamps = (person.punches.get(date) || []).slice().sort();
      const isDue = due(date);
      if (isDue) total.scheduled += 1;
      if (date > today) {
        if (isDue) total.upcoming += 1;
        continue;
      }
      if (!isDue) {
        if (stamps.length) total.offDay += 1;
        continue;
      }
      if (!stamps.length) {
        if (date === today) total.pending += 1;
        else { total.absent += 1; total.elapsed += 1; }
        continue;
      }
      total.present += 1;
      total.elapsed += 1;
      const first = minutesOf(stamps[0]);
      const last = stamps.length > 1 ? minutesOf(stamps[stamps.length - 1]) : null;
      const start = minutesOf(person.shift.start);
      const end = minutesOf(person.shift.end);
      if (first > start + person.shift.grace) { total.lateDays += 1; total.lateMin += first - start; }
      if (date === today) continue; // departure unknown until the day is over
      if (last !== null && last > first && last < end) { total.earlyDays += 1; total.earlyMin += end - last; }
      if (last !== null && last > end) { total.otDays += 1; total.otMin += last - end; }
    }
    out.set(person.id, total);
  }
  return out;
}

for (const seed of [11, 12, 13, 14]) {
  for (const clock of ['after', 'during']) {
    test(`oracle agrees with the API — seed ${seed}, clock ${clock} the range`, async (t) => {
      reset();
      const random = seeded(seed);
      const schoolWeek = seed % 2 ? [0, 1, 2, 3, 4, 5] : SCHOOL_WEEK;
      getDb().prepare('UPDATE calendar_settings SET working_days = ? WHERE id = 1').run(JSON.stringify(schoolWeek));

      // 2026-04-24 … 2026-05-23: crosses a BS month boundary (Baisakh → Jestha).
      const from = '2026-04-24';
      const to = '2026-05-23';
      const all = days(from, to);
      const closed = new Set();
      const makeup = new Set();
      for (let i = 0; i < 3; i += 1) {
        const date = random.pick(all);
        if (closed.has(date)) continue;
        closed.add(date);
        holiday(date, `Holiday ${date}`);
      }
      const makeupDate = random.pick(all.filter((date) => !closed.has(date) && !schoolWeek.includes(weekdayOf(date))));
      workDay(makeupDate);
      makeup.add(makeupDate);

      const shift = { start: '08:00', end: '16:00', grace: 10 };
      const staff = [
        { zk: '9301', name: 'Oracle Full', pattern: null },
        { zk: '9302', name: 'Oracle MWF', pattern: [1, 3, 5] },
        { zk: '9303', name: 'Oracle Saturday', pattern: [6] },
        { zk: '9304', name: 'Oracle Never', pattern: null },
      ].map((spec) => ({ ...spec, ...addTeacher(spec), shift, punches: new Map() }));

      const today = clock === 'after' ? addDays(to, 10) : '2026-05-08';
      for (const person of staff) {
        if (person.zk === '9304') continue;
        for (const date of days(addDays(from, -2), addDays(to, 2))) {
          if (date > today || !random.chance(0.8)) continue;
          const arrive = minutesOf('08:00') + random.pick([-20, -5, 0, 5, 10, 11, 25, 60]);
          const leave = minutesOf('16:00') + random.pick([-90, -30, -1, 0, 0, 1, 20, 75]);
          const stamps = [hhmm(arrive)];
          if (!random.chance(0.1)) stamps.push(hhmm(Math.max(leave, arrive + 1)));
          if (stamps.length > 1 && random.chance(0.3)) stamps.push('12:00'); // a lunch-time punch
          person.punches.set(date, stamps);
          punch(person, date, ...stamps);
        }
      }

      t.mock.timers.enable({ apis: ['Date'], now: at(...today.split('-').map(Number), 11, 0) });
      try {
        const report = await getJson(rangeUrl(from, to));
        const expected = oracle({ staff, from, to, today, closed, makeup, schoolWeek });

        // The scenario must actually exercise every figure it claims to check.
        const seen = (key) => [...expected.values()].reduce((total, row) => total + row[key], 0);
        for (const key of ['present', 'absent', 'lateDays', 'earlyDays', 'otDays', 'offDay']) {
          assert.ok(seen(key) > 0, `seed ${seed} (${clock}) never produces any "${key}" — pick another seed`);
        }
        if (clock === 'after') {
          assert.equal(seen('pending') + seen('upcoming'), 0, 'every day of the range is over');
        } else {
          assert.ok(seen('pending') > 0 && seen('upcoming') > 0, 'the range contains today and days still to come');
        }
        for (const person of staff) {
          const want = expected.get(person.id);
          const row = personRow(report, person);
          assert.deepEqual(
            figures(row),
            {
              scheduled: want.scheduled, elapsed: want.elapsed, present: want.present, absent: want.absent,
              pending: want.pending, late: [want.lateDays, want.lateMin], early: [want.earlyDays, want.earlyMin],
              overtime: [want.otDays, want.otMin], offDay: want.offDay,
            },
            `${person.name} (seed ${seed}, today ${today})`
          );
          // Every scheduled day is accounted for exactly once.
          assert.equal(
            row.presentDays + row.absentDays + row.pendingDays + want.upcoming,
            row.scheduledWorkdays,
            `${person.name}: present + absent + pending + upcoming = scheduled`
          );
        }
      } finally {
        t.mock.timers.reset();
      }
    });
  }
}
