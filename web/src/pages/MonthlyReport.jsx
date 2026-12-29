import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  CalendarDays, Clock3, Download, FileSpreadsheet, Hourglass, Loader2, LogOut, RefreshCw, Timer, UserCheck, UserX,
} from 'lucide-react';
import { api, humanizeMinutes, todayISO } from '../api/client';
import { BsDateFields, BsMonthFields } from '../components/BsDateFields';
import KpiCard from '../components/KpiCard';
import { useToast } from '../components/Toast';
import { adToBsParts, formatAdDate, formatDatePair, wholeBsMonth } from '../lib/nepaliDate';
import {
  currentMonthRange, lastDaysRange, monthRange, previousMonthRange, rangeProblem, sameRange, withFrom, withTo,
} from '../lib/reportRange';
import { TODAY_NOTE, employmentLabel, recordsCsv, reportFileName } from '../lib/reportCsv';
import { XLSX_MIME, buildAttendanceXlsx, xlsxFileName } from '../lib/reportXlsx';
import { downloadBytes, downloadTextFile } from '../lib/download';
import { patternLabel } from '../lib/workPattern';

const FALLBACK_MONTH = { year: 2083, month: 1 };

function Field({ label, children }) {
  return (
    <div>
      <span className="mb-1 block text-[10.5px] font-bold uppercase tracking-wider text-slate-400">{label}</span>
      {children}
    </div>
  );
}

/**
 * Attendance totals for any From → To range, in BS with the AD date alongside.
 * Opens on the current BS month, exactly as the page always did; the quick
 * buttons and the month jump just fill in From / To for you.
 */
export default function MonthlyReport() {
  const toast = useToast();
  const [range, setRange] = useState(() => {
    const today = todayISO();
    return currentMonthRange(today) || monthRange(FALLBACK_MONTH.year, FALLBACK_MONTH.month);
  });
  const [monthPick, setMonthPick] = useState(() => adToBsParts(todayISO()) || FALLBACK_MONTH);
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(true);
  const [downloading, setDownloading] = useState(null); // 'excel' | 'records' | null
  const [reloadKey, setReloadKey] = useState(0);

  const problem = rangeProblem(range.from, range.to);

  useEffect(() => {
    if (problem) {
      setReport(null);
      setLoading(false);
      return undefined;
    }
    let current = true; // a slower, older request must never overwrite a newer one
    setLoading(true);
    api.rangeReport(range.from, range.to)
      .then((r) => { if (current) setReport(r.data); })
      .catch((err) => {
        if (!current) return;
        setReport(null);
        toast.error(err.message);
      })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [range.from, range.to, problem, reloadKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const today = todayISO();
  const presets = useMemo(() => [
    ['This month', currentMonthRange(today)],
    ['Last month', previousMonthRange(today)],
    ['Last 7 days', lastDaysRange(7, today)],
    ['Last 30 days', lastDaysRange(30, today)],
  ], [today]);

  const jumpToMonth = ({ year, month }) => {
    setMonthPick({ year, month });
    setRange(monthRange(year, month));
  };
  // When the range is exactly one BS month, the month selector shows it.
  const shownMonth = wholeBsMonth(range.from, range.to) || monthPick;

  // The Excel report is built from the report already on screen: same numbers, no second request.
  const downloadExcel = async () => {
    if (!report) return;
    setDownloading('excel');
    try {
      const bytes = await buildAttendanceXlsx(report);
      downloadBytes(xlsxFileName(report.period.from, report.period.to), bytes, XLSX_MIME);
    } catch (err) {
      toast.error(`The Excel file could not be created: ${err.message}`);
    } finally {
      setDownloading(null);
    }
  };

  const downloadRecords = async () => {
    if (!report) return;
    setDownloading('records');
    try {
      const { from, to } = report.period;
      const { data } = await api.reportRecords(from, to);
      downloadTextFile(reportFileName('daily_records', from, to), recordsCsv(data));
    } catch (err) {
      toast.error(err.message);
    } finally {
      setDownloading(null);
    }
  };

  const summary = report?.summary;
  const period = report?.period;
  const busy = loading || Boolean(downloading);

  return (
    <div className="anim-in space-y-5">
      <section className="card space-y-4 p-4">
        <div className="flex flex-wrap items-end gap-4">
          <Field label="From (BS date)">
            <div className="w-[235px] max-w-full">
              <BsDateFields value={range.from} onChange={(from) => setRange((r) => withFrom(r, from))} disabled={busy} />
            </div>
          </Field>
          <Field label="To (BS date)">
            <div className="w-[235px] max-w-full">
              <BsDateFields value={range.to} onChange={(to) => setRange((r) => withTo(r, to))} disabled={busy} />
            </div>
          </Field>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <button className="btn-ghost" onClick={() => setReloadKey((k) => k + 1)} disabled={busy || Boolean(problem)}
              title="Reload with the latest punches">
              <RefreshCw size={15} className={loading ? 'animate-spin' : ''} /> Refresh
            </button>
            <button className="btn-ghost" onClick={downloadRecords} disabled={!report || busy}
              title="One row per person per day — shows how every total is made up">
              {downloading === 'records' ? <Loader2 size={15} className="animate-spin" /> : <FileSpreadsheet size={15} />} Daily records CSV
            </button>
            <button className="btn-primary" onClick={downloadExcel} disabled={!report || busy}
              title="Excel workbook for exactly this date range: the attendance table, ready to print, plus a Charts sheet">
              {downloading === 'excel' ? <Loader2 size={15} className="animate-spin" /> : <Download size={15} />} Download Excel
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-end gap-x-6 gap-y-3 border-t border-slate-100 pt-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[10.5px] font-bold uppercase tracking-wider text-slate-400">Quick range</span>
            {presets.map(([label, preset]) => {
              const active = sameRange(preset, range);
              return (
                <button
                  key={label}
                  disabled={!preset || busy}
                  onClick={() => preset && setRange(preset)}
                  className={`cursor-pointer rounded-lg px-2.5 py-1.5 text-xs font-semibold transition disabled:pointer-events-none disabled:opacity-50 ${
                    active ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}
                >
                  {label}
                </button>
              );
            })}
          </div>
          <div className="w-[270px] max-w-full">
            <Field label="Or jump to a whole BS month">
              <BsMonthFields year={shownMonth.year} month={shownMonth.month} onChange={jumpToMonth} disabled={busy} />
            </Field>
          </div>
        </div>

        {problem ? (
          <p className="rounded-xl bg-rose-50 px-3 py-2 text-[12.5px] font-medium text-rose-700">{problem}</p>
        ) : period && (
          <p className="text-[11.5px] text-slate-500">
            <b className="text-slate-700">{period.bsLabel}</b>
            <span className="text-slate-400"> · Gregorian {formatAdDate(period.from)} to {formatAdDate(period.to)}
              {' '}· {period.totalCalendarDays} {period.totalCalendarDays === 1 ? 'day' : 'days'}
              {period.asOf ? ` · counted up to ${formatAdDate(period.asOf)}` : ' · not started yet'}</span>
          </p>
        )}
        {report && !problem && !report.school?.name && (
          <p className="text-[11.5px] text-slate-500">
            The Excel file is headed “Attendance report” because no school name is set.{' '}
            <Link to="/settings" className="font-semibold text-indigo-600 hover:underline">Add your school name</Link>
            {' '}and it is printed there every time.
          </p>
        )}
        {period?.todayInProgress && !problem && (
          <p className="flex items-start gap-2 rounded-xl bg-amber-50 px-3 py-2 text-[12px] leading-relaxed text-amber-800">
            <Hourglass size={14} className="mt-0.5 shrink-0" /> {TODAY_NOTE}
          </p>
        )}
      </section>

      {loading ? (
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-3 xl:grid-cols-6">
          {Array.from({ length: 6 }, (_, index) => <div key={index} className="h-28 animate-pulse rounded-2xl bg-slate-200/70" />)}
        </div>
      ) : report && summary ? (
        <>
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-3 xl:grid-cols-6">
            <KpiCard icon={CalendarDays} label="Working days" value={summary.calendarWorkdays}
              sub={[
                `${summary.completedWorkdays} completed`,
                summary.inProgressWorkdays ? 'today in progress' : null,
                `${summary.remainingWorkdays} to come`,
              ].filter(Boolean).join(' · ')}
              tone="indigo" />
            <KpiCard icon={UserCheck} label="Present days" value={summary.presentDays} sub="staff-days with a punch" tone="emerald" />
            <KpiCard icon={UserX} label="Absent days" value={summary.absentDays}
              sub={`of ${summary.expectedStaffDays} expected staff-days${summary.pendingDays ? ` · ${summary.pendingDays} pending today` : ''}`}
              tone="slate" />
            <KpiCard icon={Clock3} label="Late arrivals" value={summary.lateDays} sub={humanizeMinutes(summary.lateMinutes)} tone="rose" />
            <KpiCard icon={LogOut} label="Early departures" value={summary.earlyDepartureDays} sub={humanizeMinutes(summary.earlyMinutes)} tone="purple" />
            <KpiCard icon={Timer} label="Overtime" value={summary.overtimeDays} sub={humanizeMinutes(summary.overtimeMinutes)} tone="amber" />
          </div>

          <section className="card overflow-hidden">
            <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-5 py-4">
              <div>
                <h2 className="text-[14px] font-bold text-slate-800">Staff totals for {period.bsLabel}</h2>
                <p className="text-[12px] text-slate-500">Totals are per person; summary cards add the staff-days together.</p>
              </div>
              <span className="badge bg-slate-100 text-slate-600">{summary.staffCount} active staff</span>
            </header>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/80">
                    <th className="th-table">Teacher / Staff</th>
                    <th className="th-table text-right">Elapsed / scheduled</th>
                    <th className="th-table text-right">Present</th>
                    <th className="th-table text-right">Absent</th>
                    <th className="th-table text-right">Late days · time</th>
                    <th className="th-table text-right">Early depart. · time</th>
                    <th className="th-table text-right">Overtime · time</th>
                    <th className="th-table text-right">Off-day / off-pattern punches</th>
                  </tr>
                </thead>
                <tbody>
                  {report.staff.length === 0 ? (
                    <tr><td colSpan={8} className="px-4 py-12 text-center text-sm text-slate-400">No active teachers or staff are registered.</td></tr>
                  ) : report.staff.map((person) => (
                    <tr key={person.id} className="border-b border-slate-100 transition hover:bg-slate-50">
                      <td className="td-table">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-slate-900">{person.fullName}</span>
                          {(person.partTime || person.followsSchoolWeek === false) && (
                            <span className="badge bg-amber-100 text-amber-700"
                              title="Counted against their own working days, not the school week">
                              {employmentLabel(person)} · {patternLabel(person.workPattern)}
                            </span>
                          )}
                        </div>
                        <div className="text-[11.5px] text-slate-400">ZK #{person.zkUserId} · {person.department}</div>
                      </td>
                      <td className="td-table text-right tabular-nums">
                        {person.workingDays} / {person.scheduledWorkdays}
                        {person.followsSchoolWeek === false && (
                          <div className="text-[11px] text-slate-400">their own days</div>
                        )}
                        {person.pendingDays > 0 && (
                          <div className="text-[11px] text-amber-600" title="Not counted as absent until the day is over">
                            {person.pendingDays} pending today
                          </div>
                        )}
                      </td>
                      <td className="td-table text-right font-semibold tabular-nums text-emerald-700">{person.presentDays}</td>
                      <td className="td-table text-right font-semibold tabular-nums text-slate-700">{person.absentDays}</td>
                      <td className="td-table text-right tabular-nums"><span className="font-semibold text-rose-700">{person.lateDays}</span><span className="text-slate-400"> · {humanizeMinutes(person.lateMinutes)}</span></td>
                      <td className="td-table text-right tabular-nums"><span className="font-semibold text-purple-700">{person.earlyDepartureDays}</span><span className="text-slate-400"> · {humanizeMinutes(person.earlyMinutes)}</span></td>
                      <td className="td-table text-right tabular-nums"><span className="font-semibold text-amber-700">{person.overtimeDays}</span><span className="text-slate-400"> · {humanizeMinutes(person.overtimeMinutes)}</span></td>
                      <td className="td-table text-right tabular-nums">{person.nonWorkingDayPunches}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <div className="grid gap-4 lg:grid-cols-2">
            <section className="card p-5">
              <h2 className="text-sm font-bold text-slate-800">Holidays in this period</h2>
              {report.holidays.length ? (
                <ul className="mt-3 divide-y divide-slate-100">
                  {report.holidays.map((holiday) => (
                    <li key={holiday.date} className="flex items-start justify-between gap-3 py-2 text-[12.5px]">
                      <span className="font-medium text-slate-700">{holiday.names.join(', ')}</span>
                      <span className="shrink-0 text-right text-slate-500">{formatDatePair(holiday.date)}</span>
                    </li>
                  ))}
                </ul>
              ) : <p className="mt-2 text-[12.5px] text-slate-400">No named holidays in this period.</p>}
            </section>
            <section className="card p-5">
              <h2 className="text-sm font-bold text-slate-800">How totals are counted</h2>
              <ul className="mt-3 space-y-2 text-[12.5px] leading-relaxed text-slate-500">
                <li><b className="text-slate-700">Present:</b> at least one punch on a day this person is scheduled for.</li>
                <li><b className="text-slate-700">Absent:</b> a completed scheduled day with no punches. Each person is measured
                  against their own working days — a part-timer set to Mon/Wed/Fri is never absent on a Tuesday. Weekends,
                  configured days off and holidays are excluded for everyone, and future days are never counted absent.
                  {summary.partTimeStaff > 0 && <> {summary.partTimeStaff} of {summary.staffCount} staff carry a personal pattern.</>}</li>
                <li><b className="text-slate-700">Today</b> is still in progress: someone who has not punched in yet is <i>pending</i>,
                  not absent, until the day is over. Late arrival counts as soon as they punch in; early departure and
                  overtime are counted once the day is over (a mid-day punch is not a departure).</li>
                <li><b className="text-slate-700">Late:</b> on one of their own days, after the assigned shift’s grace period; total
                  late minutes are measured from the scheduled start time. Off-pattern arrivals are never marked late.</li>
                <li><b className="text-slate-700">Early departure:</b> last punch before the scheduled shift end. <b className="text-slate-700">Overtime:</b> last punch after shift end.
                  A day with a single punch counts as present with no departure.</li>
                <li>Punches on a day off — or on a weekday outside the person&rsquo;s own pattern — are listed separately and do
                  not change the scheduled-day totals.</li>
                <li>The <b className="text-slate-700">Excel download</b> holds this table in print layout (S.N., full name and the
                  day counts, A–Z) and a <b className="text-slate-700">Charts</b> sheet. The{' '}
                  <b className="text-slate-700">Daily records CSV</b> lists every person for every day of the range, so each
                  total above can be checked day by day.</li>
              </ul>
            </section>
          </div>
        </>
      ) : (
        <div className="card p-8 text-center text-sm text-slate-500">
          {problem || 'The report could not be loaded. Choose another date range or refresh.'}
        </div>
      )}
    </div>
  );
}
