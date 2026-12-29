/**
 * ─────────────────────────────────────────────────────────────────────────────
 *  ATTENDANCE REPORTS FOR ANY DATE RANGE
 * ─────────────────────────────────────────────────────────────────────────────
 *  A Bikram Sambat month is just the range from its first to its last day, so
 *  the "monthly" report and a custom From → To report share one code path.
 *
 *  Everything is derived from ONE classification of every (person, day):
 *
 *      present      a day the person is due AND punched
 *      absent       a day the person is due, that is over, with no punch
 *      pending      a day the person is due, TODAY, with no punch yet
 *      upcoming     a day the person is due that has not happened yet
 *      off_day_work a punch on a day the person is not due (holiday, weekend,
 *                   a weekday outside their own pattern)
 *      off          nothing expected, nothing recorded
 *
 *  The per-person totals, the school summary and the downloadable daily
 *  records are all folded out of that classification, so the numbers on screen,
 *  in the summary CSV and in the daily-records CSV reconcile exactly.
 *
 *  "Due" is each person's OWN schedule (services/calendar.js →
 *  isTeacherExpectedDate): the school week, holidays and day exceptions, then
 *  their personal weekday pattern for part-timers.
 *
 *  A day is only SETTLED once it is over. Today is still in progress, so for
 *  today a missing punch is "pending" (never an absence), and early departure /
 *  overtime — which depend on the person's LAST punch of the day — are held
 *  back until midnight (a mid-day lunch punch is not a departure). Lateness is
 *  known from the first punch, so it counts straight away.
 * ─────────────────────────────────────────────────────────────────────────────
 */
const { getDb, tx } = require('../db/connection');
const { eachDay, todayKey, parseLocalDate } = require('../lib/localDate');
const {
  BS_MONTHS,
  MIN_BS_YEAR,
  MAX_BS_YEAR,
  adToBs,
  bsMonthRange,
  wholeBsMonth,
  bsRangeLabel,
} = require('../lib/nepaliDate');
const { DEFAULT_ENSURE_DAYS, ensureProcessed } = require('./processor');
const {
  readCalendar,
  isWorkingDate,
  holidayOccurrences,
  holidayNamesForDate,
  overrideForDate,
  parseWorkingDays,
  teacherWorkingDays,
  isTeacherExpectedDate,
} = require('./calendar');
const { toMinutes } = require('../utils/attendanceLogic');

/** The longest BS year has 366 days, so a whole BS year always fits. */
const MAX_REPORT_DAYS = 366;

/** Numeric per-person metrics that are also summed into the school summary. */
const METRICS = [
  'presentDays', 'absentDays', 'pendingDays', 'lateDays', 'lateMinutes',
  'earlyDepartureDays', 'earlyMinutes', 'overtimeDays', 'overtimeMinutes',
  'nonWorkingDayPunches',
];

/** A request the report cannot serve; `status` is what the API answers with. */
class ReportRangeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ReportRangeError';
    this.status = 422;
  }
}

/** A real calendar day, written YYYY-MM-DD, inside the BS table we can convert. */
function isSupportedDateKey(value) {
  return typeof value === 'string' && adToBs(value) !== null;
}

function countDays(from, to, cap = Infinity) {
  let count = 0;
  for (const _ of eachDay(from, to)) {
    if (++count >= cap) break;
  }
  return count;
}

/**
 * Turn an API query into a validated period. Two ways in:
 *   ?from=YYYY-MM-DD&to=YYYY-MM-DD   any inclusive range
 *   ?bsYear=2083&bsMonth=1           one whole BS month (the original contract)
 * A range that happens to be exactly one BS month is reported as kind 'month'.
 */
function resolvePeriod(query = {}) {
  const asksForRange = query.from !== undefined || query.to !== undefined;
  const asksForMonth = query.bsYear !== undefined || query.bsMonth !== undefined;
  let from;
  let to;

  if (asksForRange) {
    from = query.from;
    to = query.to;
    if (!isSupportedDateKey(from) || !isSupportedDateKey(to)) {
      throw new ReportRangeError(
        `Choose a valid start and end date (YYYY-MM-DD) inside the supported BS calendar (${MIN_BS_YEAR}–${MAX_BS_YEAR} BS)`
      );
    }
    if (to < from) throw new ReportRangeError('The end date must not be before the start date');
  } else if (asksForMonth) {
    const bsYear = Number(query.bsYear);
    const bsMonth = Number(query.bsMonth);
    if (!Number.isInteger(bsYear) || bsYear < MIN_BS_YEAR || bsYear > MAX_BS_YEAR ||
        !Number.isInteger(bsMonth) || bsMonth < 1 || bsMonth > 12) {
      throw new ReportRangeError(`Choose a BS month between ${MIN_BS_YEAR} and ${MAX_BS_YEAR}`);
    }
    try {
      ({ from, to } = bsMonthRange(bsYear, bsMonth));
    } catch (err) {
      throw new ReportRangeError(err.message);
    }
  } else {
    throw new ReportRangeError('Choose a BS month (bsYear and bsMonth) or a date range (from and to)');
  }

  const days = countDays(from, to, MAX_REPORT_DAYS + 1);
  if (days > MAX_REPORT_DAYS) {
    throw new ReportRangeError(`Choose a range of ${MAX_REPORT_DAYS} days or fewer (about one BS year)`);
  }

  const whole = wholeBsMonth(from, to);
  return {
    kind: whole ? 'month' : 'range',
    from,
    to,
    days,
    bsYear: whole ? whole.year : null,
    bsMonth: whole ? whole.month : null,
    bsMonthName: whole ? BS_MONTHS[whole.month - 1] : null,
    bsLabel: bsRangeLabel(from, to),
  };
}

/**
 * Minutes worked past the shift end for one processed day (0 when there is no
 * check-out, no shift, or an unusable shift time). Times go through the shared
 * HH:MM parser. The old hand-rolled character slicing returned NaN when the
 * shift END had a single-digit hour (e.g. "4:00"), silently dropping that
 * day's overtime; it also ignored overnight shifts.
 */
function overtimeMinutes(row) {
  if (!row.check_out || !row.shift_start || !row.shift_end) return 0;
  const start = toMinutes(row.shift_start);
  let end = toMinutes(row.shift_end);
  let out = toMinutes(row.check_out.slice(11, 16));
  if (![start, end, out].every(Number.isFinite)) return 0;
  if (end <= start) end += 24 * 60; // overnight shift
  if (row.check_out.slice(0, 10) !== row.work_date) out += 24 * 60;
  return Math.max(0, out - end);
}

/**
 * The state of one (person, day). `date` and `today` are YYYY-MM-DD keys, so
 * string order is calendar order. See the file header for the vocabulary.
 */
function classifyDay({ date, today, expected, punched }) {
  if (date > today) return expected ? 'upcoming' : 'off';
  if (expected) {
    if (punched) return 'present';
    return date === today ? 'pending' : 'absent';
  }
  return punched ? 'off_day_work' : 'off';
}

/** Why a person is NOT due on a date — the label the daily records carry. */
function dayTypeFor({ expected, fact, pattern }) {
  if (expected) return 'working';
  if (fact.override) return fact.override.is_working ? 'not_their_day' : 'day_off';
  if (fact.holidayNames.length) return 'holiday';
  return pattern ? 'not_their_day' : 'weekly_off';
}

/** What the day's late / early flags mean once the day may still be running. */
function statusFor({ late, early }) {
  if (late && early) return 'late_early';
  if (late) return 'late';
  if (early) return 'early';
  return 'on_time';
}

/**
 * Make sure every day up to `to` has been processed from the raw ledger. The
 * everyday window (≤ 62 days) behaves exactly like the attendance views; a
 * longer range is lifted past that guard and rebuilt inside one transaction.
 */
function backfill(from, to) {
  if (countDays(from, to, DEFAULT_ENSURE_DAYS + 1) <= DEFAULT_ENSURE_DAYS) {
    ensureProcessed(from, to);
    return;
  }
  tx(() => ensureProcessed(from, to, { maxDays: MAX_REPORT_DAYS }));
}

function emptyTotals(teacher, pattern, calendar) {
  return {
    id: teacher.id,
    zkUserId: teacher.zk_user_id,
    fullName: teacher.full_name,
    department: teacher.department,
    designation: teacher.designation,
    employmentType: teacher.employment_type === 'part_time' ? 'part_time' : 'full_time',
    partTime: teacher.employment_type === 'part_time',
    // Weekdays they are expected on (their own pattern, else the school week).
    workPattern: teacherWorkingDays(teacher, calendar),
    followsSchoolWeek: pattern === null,
    scheduledWorkdays: 0,
    workingDays: 0,
    ...Object.fromEntries(METRICS.map((key) => [key, 0])),
  };
}

/** Work out the whole report for a period from resolvePeriod(). */
function compute(period, { withRecords = false } = {}) {
  const db = getDb();
  const today = todayKey();
  const asOf = period.from > today ? null : (period.to < today ? period.to : today);
  if (asOf) backfill(period.from, asOf);

  const calendar = readCalendar();
  const allDates = [...eachDay(period.from, period.to)];
  // Per-date school facts, resolved once instead of once per person.
  const facts = allDates.map((date) => ({
    date,
    weekday: parseLocalDate(date).getDay(),
    open: isWorkingDate(date, calendar),
    override: overrideForDate(date, calendar),
    holidayNames: holidayNamesForDate(date, calendar),
  }));

  const teachers = db.prepare(
    `SELECT t.id, t.zk_user_id, t.full_name, t.department, t.designation,
            t.employment_type, t.working_days
     FROM teachers t WHERE t.status = 'active'
     ORDER BY t.full_name COLLATE NOCASE, t.id`
  ).all();

  const processed = asOf ? db.prepare(
    `SELECT p.teacher_id, p.work_date, p.check_in, p.check_out, p.punch_count,
            p.late_minutes, p.early_minutes, p.work_minutes, p.status,
            COALESCE(p.shift_name, s.name) AS shift_name,
            COALESCE(p.shift_start_time, s.start_time) AS shift_start,
            COALESCE(p.shift_end_time, s.end_time) AS shift_end
     FROM processed_attendance p
     JOIN teachers t ON t.id = p.teacher_id
     LEFT JOIN shifts s ON s.id = p.shift_id
     WHERE t.status = 'active' AND p.work_date BETWEEN ? AND ?`
  ).all(period.from, asOf) : [];
  const rowsByTeacher = new Map(teachers.map((teacher) => [teacher.id, new Map()]));
  for (const row of processed) rowsByTeacher.get(row.teacher_id)?.set(row.work_date, row);

  const staff = [];
  const records = [];
  let dueToday = 0; // people scheduled for today — only then is "today" provisional
  for (const teacher of teachers) {
    const pattern = parseWorkingDays(teacher.working_days);
    // The pattern is already parsed once; the rule accepts an array as-is.
    const due = { working_days: pattern };
    const totals = emptyTotals(teacher, pattern, calendar);
    const rows = rowsByTeacher.get(teacher.id);

    for (const fact of facts) {
      const { date } = fact;
      const expected = isTeacherExpectedDate(due, date, calendar);
      const row = rows.get(date);
      const punched = Boolean(row && row.punch_count > 0);
      const result = classifyDay({ date, today, expected, punched });
      if (expected) {
        totals.scheduledWorkdays += 1;
        if (date === today) dueToday += 1;
      }

      // Daily-record fields — null means "does not apply to this day".
      let status = null;
      let late = null;
      let early = null;
      let overtime = null;

      if (result === 'present') {
        const settled = date < today;
        const isLate = row.status === 'late' || row.status === 'late_early';
        const isEarly = settled && (row.status === 'early' || row.status === 'late_early');
        const extra = settled ? overtimeMinutes(row) : 0;
        totals.presentDays += 1;
        if (isLate) {
          totals.lateDays += 1;
          totals.lateMinutes += row.late_minutes || 0;
        }
        if (isEarly) {
          totals.earlyDepartureDays += 1;
          totals.earlyMinutes += row.early_minutes || 0;
        }
        if (extra > 0) {
          totals.overtimeDays += 1;
          totals.overtimeMinutes += extra;
        }
        status = statusFor({ late: isLate, early: isEarly });
        late = isLate ? row.late_minutes || 0 : 0;
        // A day that is not over has no final departure yet.
        early = settled ? (isEarly ? row.early_minutes || 0 : 0) : null;
        overtime = settled ? extra : null;
      } else if (result === 'absent') {
        totals.absentDays += 1;
      } else if (result === 'pending') {
        totals.pendingDays += 1;
      } else if (result === 'off_day_work') {
        // Work outside this person's own schedule — a holiday, a weekend, or a
        // weekday their pattern skips. Kept visible, but it is neither a
        // scheduled present day nor a missed (absent) one.
        totals.nonWorkingDayPunches += 1;
      }

      if (withRecords && date <= today) {
        records.push({
          date,
          weekday: fact.weekday,
          teacherId: teacher.id,
          zkUserId: teacher.zk_user_id,
          fullName: teacher.full_name,
          department: teacher.department,
          dayType: dayTypeFor({ expected, fact, pattern }),
          holidayNames: fact.holidayNames,
          result,
          status,
          shiftName: row?.shift_name ?? null,
          shiftStart: row?.shift_start ?? null,
          shiftEnd: row?.shift_end ?? null,
          checkIn: punched ? row.check_in : null,
          checkOut: punched ? row.check_out : null,
          punchCount: punched ? row.punch_count : 0,
          lateMinutes: late,
          earlyMinutes: early,
          overtimeMinutes: overtime,
          workMinutes: punched ? row.work_minutes ?? null : null,
          inProgress: date === today,
        });
      }
    }

    // Scheduled days that have elapsed (present + absent). Today only joins once
    // the person has punched in; until then it is pending, not elapsed.
    totals.workingDays = totals.presentDays + totals.absentDays;
    staff.push(totals);
  }

  const sum = (key) => staff.reduce((total, row) => total + row[key], 0);
  const schoolDays = facts.filter((fact) => fact.open).map((fact) => fact.date);
  const summary = {
    staffCount: staff.length,
    partTimeStaff: staff.filter((row) => row.partTime).length,
    // School-wide figures: the school week, holidays and day exceptions only.
    calendarWorkdays: schoolDays.length,
    completedWorkdays: schoolDays.filter((date) => date < today).length,
    inProgressWorkdays: schoolDays.includes(today) ? 1 : 0,
    remainingWorkdays: schoolDays.filter((date) => date > today).length,
    // Staff-days people were due for that have elapsed (earlier days, plus today
    // for anyone already in) — the honest denominator once part-timers are on
    // the roster, because it sums each person's OWN days.
    expectedStaffDays: sum('workingDays'),
    scheduledStaffDays: sum('scheduledWorkdays'),
    ...Object.fromEntries(METRICS.map((key) => [key, sum(key)])),
  };

  return {
    period: {
      kind: period.kind,
      bsYear: period.bsYear,
      bsMonth: period.bsMonth,
      bsMonthName: period.bsMonthName,
      bsLabel: period.bsLabel,
      from: period.from,
      to: period.to,
      asOf,
      today,
      // True while today is inside the range AND somebody is scheduled for it:
      // those people's figures for today can still change before midnight.
      todayInProgress: period.from <= today && today <= period.to && dueToday > 0,
      totalCalendarDays: period.days,
      maxDays: MAX_REPORT_DAYS,
    },
    summary,
    staff,
    holidays: holidayOccurrences(period.from, period.to, calendar),
    workingDays: [...calendar.workingDays].sort((a, b) => a - b),
    records,
  };
}

/** Per-person totals for a period (what the Monthly Reports screen shows). */
function buildReport(period) {
  const { records, ...report } = compute(period);
  return report;
}

/** The day-by-day rows behind those totals, for the "daily records" download. */
function buildRecords(period) {
  const { period: meta, summary, records } = compute(period, { withRecords: true });
  return { period: meta, summary, rows: records };
}

module.exports = {
  MAX_REPORT_DAYS,
  ReportRangeError,
  resolvePeriod,
  buildReport,
  buildRecords,
  classifyDay,
  dayTypeFor,
  overtimeMinutes,
};
