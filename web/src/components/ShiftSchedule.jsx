import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, CalendarDays, Check, ChevronLeft, ChevronRight, Clock3,
  Info, Layers3, RefreshCw, ShieldCheck, Users,
} from 'lucide-react';
import { api, todayISO } from '../api/client';
import Modal from './Modal';
import { useToast } from './Toast';
import { adToBsParts, formatAdDate, formatBsDate } from '../lib/nepaliDate';
import {
  WEEKDAY_NAMES, adDayLabel, bsMonthCells, bsMonthTitle, bsMonthWeeks,
  canShiftBsMonth, dateRangeSelection, shiftBsMonth,
} from '../lib/calendarGrid';

const WEEKDAYS = [
  { value: 0, label: 'Sun' }, { value: 1, label: 'Mon' }, { value: 2, label: 'Tue' },
  { value: 3, label: 'Wed' }, { value: 4, label: 'Thu' }, { value: 5, label: 'Fri' },
  { value: 6, label: 'Sat' },
];

const currentBs = () => adToBsParts(todayISO()) || { year: 2083, month: 1, day: 1 };
const isoDay = (date) => {
  const d = new Date(`${date}T00:00:00`);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const addIsoDays = (date, amount) => {
  const d = new Date(`${date}T00:00:00`);
  d.setDate(d.getDate() + amount);
  return isoDay(d);
};
const blankRange = () => ({
  from: todayISO(), to: addIsoDays(todayISO(), 30), scopeType: 'all', department: '',
  teacherIds: [], defaultShiftId: '', secondaryShiftId: '', secondaryWeekdays: [1, 2, 3, 4, 5],
  secondaryDates: '', allowPast: false,
});

function AffectedSummary({ preview }) {
  if (!preview) return null;
  return (
    <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-3">
      <div className="flex flex-wrap gap-2 text-[12px] font-semibold text-slate-700">
        <span className="badge bg-white text-indigo-700 shadow-sm">{preview.teacherCount} teacher{preview.teacherCount === 1 ? '' : 's'}</span>
        <span className="badge bg-white text-slate-700 shadow-sm">{preview.dates.length} date{preview.dates.length === 1 ? '' : 's'}</span>
        <span className="badge bg-white text-slate-700 shadow-sm">{preview.affectedCount} teacher-date change{preview.affectedCount === 1 ? '' : 's'}</span>
      </div>
      <div>
        <div className="mb-1 text-[10.5px] font-bold uppercase tracking-wider text-slate-400">Teachers affected</div>
        <div className="max-h-24 space-y-1 overflow-y-auto pr-1">
          {preview.teachers.map((teacher) => (
            <div key={teacher.id} className="text-[12px] text-slate-700">
              <span className="font-semibold">{teacher.full_name}</span>
              <span className="text-slate-400"> · {teacher.department}</span>
            </div>
          ))}
        </div>
      </div>
      <div>
        <div className="mb-1 text-[10.5px] font-bold uppercase tracking-wider text-slate-400">Dates affected</div>
        <div className="flex max-h-24 flex-wrap gap-1 overflow-y-auto pr-1">
          {preview.dates.map((date) => (
            <span key={date} className={`badge shadow-sm ${preview.pastDates.includes(date) ? 'bg-rose-100 text-rose-700' : 'bg-white text-slate-600'}`}>
              {formatAdDate(date)}
            </span>
          ))}
        </div>
      </div>
      {!!preview.pastDates.length && (
        <p className="flex items-start gap-1.5 text-[11.5px] leading-relaxed text-rose-700">
          <AlertTriangle size={13} className="mt-0.5 shrink-0" />
          {preview.pastDates.length} date{preview.pastDates.length === 1 ? '' : 's'} before today are locked unless you explicitly approve historical changes.
        </p>
      )}
    </div>
  );
}

function ShiftDayCell({ cell, status, isToday, selected, dragging, onPointerDown, onKeySelect }) {
  const type = status?.shiftType;
  const holiday = Boolean(status?.isHoliday);
  let tone = 'border-slate-200 bg-slate-50 text-slate-500';
  let badgeTone = 'bg-slate-200/80 text-slate-600';
  let badgeLabel = 'No shift';
  if (type === 'override') {
    tone = 'border-rose-300 bg-rose-50 text-rose-900'; badgeTone = 'bg-rose-200/80 text-rose-800'; badgeLabel = 'Override';
  } else if (type === 'secondary') {
    tone = 'border-emerald-300 bg-emerald-50 text-emerald-900'; badgeTone = 'bg-emerald-200/80 text-emerald-800'; badgeLabel = 'Secondary';
  } else if (type === 'default') {
    tone = 'border-indigo-300 bg-indigo-50 text-indigo-900'; badgeTone = 'bg-indigo-200/80 text-indigo-800'; badgeLabel = 'Default';
  } else if (type === 'profile') {
    tone = 'border-sky-300 bg-sky-50 text-sky-900'; badgeTone = 'bg-sky-200/80 text-sky-800'; badgeLabel = 'Profile';
  } else if (holiday) {
    tone = 'border-amber-300 bg-amber-50 text-amber-900'; badgeTone = 'bg-amber-200/80 text-amber-800'; badgeLabel = 'Holiday';
  }
  // Keep the holiday border visible even when a dated shift also applies;
  // the shift badge retains its own default/secondary/override colour.
  if (holiday) tone = 'border-amber-300 bg-amber-50 text-amber-900';
  const title = [
    `${formatBsDate(cell.date, { weekday: true })} · ${formatAdDate(cell.date, { weekday: true })}`,
    status ? `${badgeLabel}${status.shift_name ? ` · ${status.shift_name}` : ''}` : 'Loading shift…',
    status?.overrideReason && `Reason: ${status.overrideReason}`,
    status?.note && `Note: ${status.note}`,
    holiday && `Holiday: ${status.holidayNames.join(', ')}`,
    'Click to toggle · drag to select several dates',
  ].filter(Boolean).join('\n');
  return (
    <button
      type="button"
      data-date={cell.date}
      data-shift-type={type || 'loading'}
      title={title}
      aria-label={title.split('\n')[0]}
      aria-pressed={selected}
      onPointerDown={(event) => onPointerDown(event, cell.date)}
      onClick={(event) => { if (event.detail === 0) onKeySelect(cell.date); }}
      className={`relative flex h-[94px] w-full select-none flex-col rounded-xl border p-1.5 text-left transition ${tone} ${
        selected || dragging ? 'ring-2 ring-indigo-500 ring-offset-1' : 'hover:border-slate-400'
      } ${isToday ? 'shadow-[inset_0_0_0_2px_rgba(15,23,42,0.55)]' : ''}`}
    >
      <span className="flex items-start justify-between gap-1">
        <span className="text-[17px] font-extrabold leading-none">{cell.bsDay}</span>
        <span className="text-[9.5px] font-medium text-slate-500">{adDayLabel(cell)}</span>
      </span>
      <span className="mt-auto flex flex-col items-start gap-0.5">
        <span className={`badge !px-1.5 !text-[9px] ${badgeTone}`}>{status ? badgeLabel : '…'}</span>
        {holiday && <span className="badge !px-1.5 !text-[9px] bg-amber-200/80 text-amber-800">Holiday</span>}
        {!!status?.shift_name && <span className="w-full truncate text-[9.5px] font-medium">{status.shift_name}</span>}
        {!!status?.overrideReason && <span className="w-full truncate text-[9px] text-rose-700">{status.overrideReason}</span>}
        {isToday && <span className="text-[9px] font-bold uppercase tracking-wide text-slate-600">Today</span>}
      </span>
    </button>
  );
}

export default function ShiftSchedule({ shifts = [], onChanged }) {
  const toast = useToast();
  const [roster, setRoster] = useState([]);
  const [departments, setDepartments] = useState([]);
  const [loadingRoster, setLoadingRoster] = useState(true);
  const [range, setRange] = useState(blankRange);
  const [rangeBusy, setRangeBusy] = useState(false);
  const [rangePreview, setRangePreview] = useState(null);
  const [rangeConfirmOpen, setRangeConfirmOpen] = useState(false);
  const [rangeAllowPast, setRangeAllowPast] = useState(false);
  const [rangeSaving, setRangeSaving] = useState(false);

  const [calendarTeacherId, setCalendarTeacherId] = useState('');
  const [view, setView] = useState(() => {
    const bs = currentBs();
    return { year: bs.year, month: bs.month };
  });
  const [dayStatus, setDayStatus] = useState({});
  const [monthLoading, setMonthLoading] = useState(false);
  const [selectedDates, setSelectedDates] = useState([]);
  const [drag, setDrag] = useState(null);
  const dragRef = useRef(null);
  const [overrideDraft, setOverrideDraft] = useState(null);
  const [overridePreview, setOverridePreview] = useState(null);
  const [overrideAllowPast, setOverrideAllowPast] = useState(false);
  const [overrideBusy, setOverrideBusy] = useState(false);
  const [overrideSaving, setOverrideSaving] = useState(false);

  const cells = useMemo(() => bsMonthCells(view.year, view.month), [view]);
  const weeks = useMemo(() => bsMonthWeeks(view.year, view.month), [view]);
  const cellByDate = useMemo(() => new Map(cells.map((cell) => [cell.date, cell])), [cells]);
  const dragDates = useMemo(
    () => (drag ? dateRangeSelection(cells, drag.anchor, drag.focus) : []),
    [drag, cells],
  );
  const dragSet = useMemo(() => new Set(dragDates), [dragDates]);
  const selectedSet = useMemo(() => new Set(selectedDates), [selectedDates]);
  const today = todayISO();

  const loadRoster = useCallback(() => {
    setLoadingRoster(true);
    Promise.all([api.teachers(), api.departments()])
      .then(([teachers, departmentsResponse]) => {
        const rows = Array.isArray(teachers.data) ? teachers.data : [];
        setRoster(rows);
        setDepartments(departmentsResponse.data || []);
        setCalendarTeacherId((current) => current || String(rows[0]?.id || ''));
      })
      .catch((error) => toast.error(error.message || 'Unable to load teachers.'))
      .finally(() => setLoadingRoster(false));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(loadRoster, [loadRoster]);

  useEffect(() => {
    setRange((current) => {
      if (current.defaultShiftId) return current;
      const fallback = shifts.find((shift) => shift.is_default) || shifts[0];
      return fallback ? { ...current, defaultShiftId: String(fallback.id) } : current;
    });
  }, [shifts]);

  const loadMonth = useCallback((year, month, teacherId) => {
    if (!teacherId) return;
    const monthCells = bsMonthCells(year, month);
    if (!monthCells.length) return;
    setMonthLoading(true);
    api.shiftCalendar(monthCells[0].date, monthCells[monthCells.length - 1].date, teacherId)
      .then((response) => {
        const next = {};
        for (const day of response.data.days || []) next[day.date] = day;
        setDayStatus((current) => ({ ...current, ...next }));
      })
      .catch((error) => toast.error(error.message || 'Unable to load the shift calendar.'))
      .finally(() => setMonthLoading(false));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setSelectedDates([]);
    if (calendarTeacherId) loadMonth(view.year, view.month, calendarTeacherId);
  }, [view, calendarTeacherId, loadMonth]);

  const patchRange = (patch) => setRange((current) => ({ ...current, ...patch }));
  const rangePayload = () => {
    const payload = {
      from: range.from.replace(/\//g, '-'),
      to: range.to.replace(/\//g, '-'),
      defaultShiftId: Number(range.defaultShiftId),
      ...(range.secondaryDates.trim()
        ? { secondaryDates: range.secondaryDates.split(/[,\n]/).map((date) => date.trim().replace(/\//g, '-')).filter(Boolean) }
        : { secondaryWeekdays: range.secondaryWeekdays }),
      allowPast: range.allowPast,
    };
    if (range.secondaryShiftId === 'clear') payload.secondaryShiftId = null;
    else if (range.secondaryShiftId) payload.secondaryShiftId = Number(range.secondaryShiftId);
    if (range.scopeType === 'department') payload.department = range.department;
    else if (range.scopeType === 'teachers') payload.teacherIds = range.teacherIds.map(Number);
    else payload.allTeachers = true;
    return payload;
  };

  const reviewRange = async (event) => {
    event.preventDefault();
    if (!range.defaultShiftId) return toast.error('Choose a default shift.');
    if (range.scopeType === 'department' && !range.department) return toast.error('Choose a department.');
    if (range.scopeType === 'teachers' && !range.teacherIds.length) return toast.error('Select at least one teacher.');
    setRangeBusy(true);
    try {
      const response = await api.previewShiftRange(rangePayload());
      setRangePreview(response.data);
      setRangeAllowPast(range.allowPast);
      setRangeConfirmOpen(true);
    } catch (error) {
      toast.error(error.message);
    } finally {
      setRangeBusy(false);
    }
  };

  const confirmRange = async () => {
    if (!rangePreview) return;
    if (rangePreview.pastDates.length && !rangeAllowPast) return;
    setRangeSaving(true);
    try {
      const response = await api.assignShiftRange({
        ...rangePreview.payload, confirm: true, allowPast: rangeAllowPast,
      });
      toast.success(`Assigned shifts to ${response.data.teacherCount} teacher${response.data.teacherCount === 1 ? '' : 's'} across ${response.data.dates.length} date${response.data.dates.length === 1 ? '' : 's'}.`);
      setRangeConfirmOpen(false);
      setRangePreview(null);
      patchRange({ allowPast: rangeAllowPast });
      await onChanged?.();
      if (calendarTeacherId) loadMonth(view.year, view.month, calendarTeacherId);
    } catch (error) {
      toast.error(error.message);
    } finally {
      setRangeSaving(false);
    }
  };

  const toggleDate = (date) => setSelectedDates((current) => (
    current.includes(date) ? current.filter((value) => value !== date) : [...current, date].sort()
  ));

  const beginSelection = (event, date) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    dragRef.current = { anchor: date, focus: date, moved: false };
    setDrag({ anchor: date, focus: date });
  };

  const extendSelection = (event) => {
    const current = dragRef.current;
    if (!current) return;
    const element = document.elementFromPoint(event.clientX, event.clientY);
    const cell = element?.closest?.('[data-date]');
    const date = cell?.getAttribute('data-date');
    if (!date || !cellByDate.has(date) || date === current.focus) return;
    const next = { ...current, focus: date, moved: true };
    dragRef.current = next;
    setDrag({ anchor: next.anchor, focus: next.focus });
  };

  useEffect(() => {
    const finish = () => {
      const current = dragRef.current;
      if (!current) return;
      dragRef.current = null;
      setDrag(null);
      if (current.moved || current.anchor !== current.focus) {
        setSelectedDates(dateRangeSelection(cells, current.anchor, current.focus));
      } else {
        toggleDate(current.anchor);
      }
    };
    const cancel = (event) => {
      if (event.key === 'Escape' && dragRef.current) {
        dragRef.current = null;
        setDrag(null);
      }
    };
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('keydown', cancel);
    return () => {
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('keydown', cancel);
    };
  }, [cells]);

  const openOverride = (dates) => {
    if (!dates.length || !calendarTeacherId) return;
    const first = dayStatus[dates[0]];
    setOverrideDraft({
      dates,
      shiftId: first?.shiftType === 'override' && first.shift_id ? String(first.shift_id) : '',
      reason: first?.overrideReason || '',
      note: first?.note || '',
      clear: false,
    });
    setOverridePreview(null);
    setOverrideAllowPast(false);
  };

  const reviewOverride = async (event) => {
    event.preventDefault();
    if (!overrideDraft) return;
    if (!overrideDraft.clear && !overrideDraft.shiftId) return toast.error('Choose an override shift.');
    setOverrideBusy(true);
    try {
      const payload = {
        dates: overrideDraft.dates,
        teacherId: Number(calendarTeacherId),
        ...(overrideDraft.clear
          ? { mode: 'clear' }
          : { shiftId: Number(overrideDraft.shiftId), reason: overrideDraft.reason, note: overrideDraft.note }),
      };
      const response = await api.previewShiftOverrides(payload);
      setOverridePreview(response.data);
    } catch (error) {
      toast.error(error.message);
    } finally {
      setOverrideBusy(false);
    }
  };

  const confirmOverride = async () => {
    if (!overridePreview) return;
    if (overridePreview.pastDates.length && !overrideAllowPast) return;
    setOverrideSaving(true);
    try {
      await api.setShiftOverrides({ ...overridePreview.payload, confirm: true, allowPast: overrideAllowPast });
      toast.success(`${overridePreview.mode === 'clear' ? 'Cleared' : 'Saved'} ${overridePreview.dates.length} shift override${overridePreview.dates.length === 1 ? '' : 's'}.`);
      setOverrideDraft(null);
      setOverridePreview(null);
      await onChanged?.();
      if (calendarTeacherId) loadMonth(view.year, view.month, calendarTeacherId);
    } catch (error) {
      toast.error(error.message);
    } finally {
      setOverrideSaving(false);
    }
  };

  const closeOverride = () => {
    setOverrideDraft(null);
    setOverridePreview(null);
  };
  const goToToday = () => {
    const bs = currentBs();
    setView({ year: bs.year, month: bs.month });
  };
  const monthSummary = useMemo(() => {
    const statuses = cells.map((cell) => dayStatus[cell.date]).filter(Boolean);
    return {
      default: statuses.filter((day) => day.shiftType === 'default').length,
      secondary: statuses.filter((day) => day.shiftType === 'secondary').length,
      override: statuses.filter((day) => day.shiftType === 'override').length,
      holidays: statuses.filter((day) => day.isHoliday).length,
    };
  }, [cells, dayStatus]);

  return (
    <div className="space-y-5">
      {/* Date-range bulk assignment */}
      <section className="card overflow-hidden">
        <header className="flex items-start gap-3 border-b border-slate-100 px-5 py-4">
          <div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-indigo-50 text-indigo-600"><Layers3 size={18} /></div>
          <div>
            <h2 className="text-[14px] font-bold text-slate-800">Date-based shift roster</h2>
            <p className="mt-0.5 text-[12px] leading-relaxed text-slate-500">
              Assign a continuous range, then fine-tune individual dates below. Past dates are locked by default.
            </p>
          </div>
        </header>
        <form onSubmit={reviewRange} className="space-y-4 p-5">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <label>
              <span className="form-label">From (YYYY/MM/DD) *</span>
              <input type="date" required className="input" value={range.from} onChange={(event) => patchRange({ from: event.target.value })} />
            </label>
            <label>
              <span className="form-label">To (YYYY/MM/DD) *</span>
              <input type="date" required className="input" value={range.to} onChange={(event) => patchRange({ to: event.target.value })} />
            </label>
            <label>
              <span className="form-label">Apply to *</span>
              <select className="input" value={range.scopeType} onChange={(event) => patchRange({ scopeType: event.target.value })}>
                <option value="all">All teachers</option>
                <option value="department">A department</option>
                <option value="teachers">Selected teachers</option>
              </select>
            </label>
            {range.scopeType === 'department' ? (
              <label>
                <span className="form-label">Department *</span>
                <select required className="input" value={range.department} onChange={(event) => patchRange({ department: event.target.value })}>
                  <option value="">Choose department</option>
                  {departments.map((department) => <option key={department} value={department}>{department}</option>)}
                </select>
              </label>
            ) : range.scopeType === 'teachers' ? (
              <label>
                <span className="form-label">Teachers * (Ctrl/Cmd to multi-select)</span>
                <select multiple required className="input min-h-20" value={range.teacherIds}
                  onChange={(event) => patchRange({ teacherIds: [...event.target.selectedOptions].map((option) => option.value) })}>
                  {roster.map((teacher) => <option key={teacher.id} value={String(teacher.id)}>{teacher.full_name} · {teacher.department}</option>)}
                </select>
              </label>
            ) : (
              <div className="flex items-end pb-2 text-[12px] text-slate-500"><Users size={14} className="mr-1.5" /> Everyone on the roster</div>
            )}
            <label>
              <span className="form-label">Default shift *</span>
              <select required className="input" value={range.defaultShiftId} onChange={(event) => patchRange({ defaultShiftId: event.target.value })}>
                <option value="">Choose default shift</option>
                {shifts.map((shift) => <option key={shift.id} value={String(shift.id)}>{shift.name} · {shift.start_time}–{shift.end_time}</option>)}
              </select>
            </label>
            <label>
              <span className="form-label">Secondary shift</span>
              <select className="input" value={range.secondaryShiftId} onChange={(event) => patchRange({ secondaryShiftId: event.target.value })}>
                <option value="">Keep existing secondary</option>
                <option value="clear">Clear secondary in this range</option>
                {shifts.map((shift) => <option key={shift.id} value={String(shift.id)}>{shift.name} · {shift.start_time}–{shift.end_time}</option>)}
              </select>
            </label>
          </div>

          {!!range.secondaryShiftId && range.secondaryShiftId !== 'clear' && (
            <div className="space-y-3 rounded-xl border border-emerald-200 bg-emerald-50/60 p-3">
              <label className="block">
                <span className="form-label !text-emerald-700">Exact secondary dates (optional)</span>
                <input className="input" value={range.secondaryDates}
                  onChange={(event) => patchRange({ secondaryDates: event.target.value })}
                  placeholder="YYYY/MM/DD, YYYY/MM/DD — for alternating or split-duty days" />
                <span className="mt-1 block text-[11px] text-emerald-700">When supplied, these exact dates replace the weekday selection below.</span>
              </label>
              {!range.secondaryDates.trim() && (
                <div>
                  <div className="mb-2 text-[10.5px] font-bold uppercase tracking-wider text-emerald-700">Secondary weekdays</div>
                  <div className="flex flex-wrap gap-2">
                    {WEEKDAYS.map((day) => (
                      <label key={day.value} className={`flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[12px] font-semibold ${range.secondaryWeekdays.includes(day.value) ? 'border-emerald-300 bg-white text-emerald-800' : 'border-slate-200 bg-white/60 text-slate-500'}`}>
                        <input type="checkbox" className="h-3.5 w-3.5 accent-emerald-600" checked={range.secondaryWeekdays.includes(day.value)}
                          onChange={() => patchRange({ secondaryWeekdays: range.secondaryWeekdays.includes(day.value)
                            ? range.secondaryWeekdays.filter((value) => value !== day.value)
                            : [...range.secondaryWeekdays, day.value].sort((a, b) => a - b) })} />
                        {day.label}
                      </label>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3">
            <label className="flex cursor-pointer items-center gap-2 text-[12px] font-medium text-slate-600">
              <input type="checkbox" className="h-4 w-4 accent-rose-600" checked={range.allowPast}
                onChange={(event) => patchRange({ allowPast: event.target.checked })} />
              Include historical dates (explicit approval required)
            </label>
            <button type="submit" className="btn-primary" disabled={rangeBusy || loadingRoster || !shifts.length}>
              {rangeBusy ? <RefreshCw size={15} className="animate-spin" /> : <ShieldCheck size={15} />}
              Review & assign
            </button>
          </div>
        </form>
      </section>

      {/* Interactive multi-date calendar */}
      <section className="card overflow-hidden">
        <header className="flex flex-wrap items-center gap-3 border-b border-slate-100 px-5 py-4">
          <div className="grid h-9 w-9 place-items-center rounded-xl bg-rose-50 text-rose-600"><CalendarDays size={18} /></div>
          <div className="min-w-0 flex-1">
            <h2 className="text-[14px] font-bold text-slate-800">Teacher shift calendar</h2>
            <p className="text-[12px] text-slate-500">Click dates to toggle them, or drag across a range. Overrides outrank secondary and default shifts.</p>
          </div>
          <select className="input w-52" aria-label="Calendar teacher" value={calendarTeacherId} onChange={(event) => setCalendarTeacherId(event.target.value)}>
            <option value="">Choose teacher</option>
            {roster.map((teacher) => <option key={teacher.id} value={String(teacher.id)}>{teacher.full_name} · {teacher.department}</option>)}
          </select>
          <div className="flex items-center gap-1.5">
            <button className="btn-ghost !px-2.5" title="Previous month" disabled={!canShiftBsMonth(view.year, view.month, -1)}
              onClick={() => setView(shiftBsMonth(view.year, view.month, -1))}><ChevronLeft size={16} /></button>
            <div className="min-w-[152px] text-center">
              <div className="text-[13.5px] font-bold text-slate-800">{bsMonthTitle(view.year, view.month)}</div>
              <div className="text-[10.5px] text-slate-400">{cells.length ? `${formatAdDate(cells[0].date)} – ${formatAdDate(cells[cells.length - 1].date)}` : '—'}</div>
            </div>
            <button className="btn-ghost !px-2.5" title="Next month" disabled={!canShiftBsMonth(view.year, view.month, 1)}
              onClick={() => setView(shiftBsMonth(view.year, view.month, 1))}><ChevronRight size={16} /></button>
            <button className="btn-ghost" onClick={goToToday}>Today</button>
          </div>
        </header>

        <div className="p-4 sm:p-5">
          {!calendarTeacherId ? (
            <div className="py-12 text-center text-sm text-slate-500">Add a teacher to start managing dated shifts.</div>
          ) : (
            <>
              <div className="grid grid-cols-7 gap-1.5 pb-1.5">
                {WEEKDAY_NAMES.map((name) => <div key={name} className="text-center text-[10.5px] font-bold uppercase tracking-wider text-slate-400">{name.slice(0, 3)}</div>)}
              </div>
              <div className="grid grid-cols-7 gap-1.5" style={{ touchAction: 'pan-y' }} onPointerMove={extendSelection}>
                {weeks.flatMap((week, weekIndex) => week.map((cell, dayIndex) => cell ? (
                  <ShiftDayCell key={cell.date} cell={cell} status={dayStatus[cell.date]} isToday={cell.date === today}
                    selected={selectedSet.has(cell.date)} dragging={dragSet.has(cell.date)}
                    onPointerDown={beginSelection} onKeySelect={toggleDate} />
                ) : <div key={`empty-${weekIndex}-${dayIndex}`} className="h-[94px] rounded-xl bg-slate-50/60" />)) }
              </div>
              <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-slate-100 pt-3 text-[11px] text-slate-500">
                <span className="inline-flex items-center gap-1.5"><span className="h-3 w-3 rounded border border-indigo-300 bg-indigo-50" /> Default</span>
                <span className="inline-flex items-center gap-1.5"><span className="h-3 w-3 rounded border border-emerald-300 bg-emerald-50" /> Secondary</span>
                <span className="inline-flex items-center gap-1.5"><span className="h-3 w-3 rounded border border-rose-300 bg-rose-50" /> Override</span>
                <span className="inline-flex items-center gap-1.5"><span className="h-3 w-3 rounded border border-amber-300 bg-amber-50" /> Holiday</span>
                <span className="ml-auto flex items-center gap-2">
                  {monthLoading && <span className="text-slate-400">loading…</span>}
                  <span className="badge bg-indigo-100 text-indigo-700">{monthSummary.default} default</span>
                  <span className="badge bg-emerald-100 text-emerald-700">{monthSummary.secondary} secondary</span>
                  <span className="badge bg-rose-100 text-rose-700">{monthSummary.override} overrides</span>
                  <span className="badge bg-amber-100 text-amber-700">{monthSummary.holidays} holidays</span>
                </span>
              </div>
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-slate-50 px-3 py-2.5">
                <span className="text-[12px] font-medium text-slate-600">{selectedDates.length ? `${selectedDates.length} date${selectedDates.length === 1 ? '' : 's'} selected` : 'No dates selected'}</span>
                <div className="flex gap-2">
                  {selectedDates.length > 0 && <button type="button" className="btn-ghost !py-1.5" onClick={() => setSelectedDates([])}>Clear selection</button>}
                  <button type="button" className="btn-primary !py-1.5" disabled={!selectedDates.length} onClick={() => openOverride(selectedDates)}>
                    <Clock3 size={14} /> Override selected dates
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </section>

      {/* Range review / confirmation */}
      <Modal open={rangeConfirmOpen} onClose={() => { if (!rangeSaving) { setRangeConfirmOpen(false); setRangePreview(null); } }}
        title="Confirm date-range assignment" subtitle="Review the exact scope before anything is written">
        {rangePreview && (
          <div className="space-y-4">
            <AffectedSummary preview={rangePreview} />
            <div className="rounded-xl border border-indigo-100 bg-indigo-50/60 p-3 text-[12px] leading-relaxed text-indigo-900">
              Default and secondary assignments will be written independently. Existing calendar overrides stay in place and continue to have highest priority.
            </div>
            {!!rangePreview.pastDates.length && (
              <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 p-3 text-[12.5px] font-medium text-rose-900">
                <input type="checkbox" className="mt-0.5 h-4 w-4 accent-rose-600" checked={rangeAllowPast}
                  onChange={(event) => setRangeAllowPast(event.target.checked)} />
                I explicitly approve changing these historical calendar assignments; existing attendance records will not be recalculated.
              </label>
            )}
            <div className="flex justify-end gap-2 border-t border-slate-100 pt-3">
              <button type="button" className="btn-ghost" onClick={() => { setRangeConfirmOpen(false); setRangePreview(null); }}>Cancel</button>
              <button type="button" className="btn-primary" disabled={rangeSaving || (!!rangePreview.pastDates.length && !rangeAllowPast)} onClick={confirmRange}>
                {rangeSaving ? <RefreshCw size={15} className="animate-spin" /> : <Check size={15} />}
                Confirm assignment
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* Override form and review */}
      <Modal open={Boolean(overrideDraft)} onClose={closeOverride}
        title={overridePreview ? 'Confirm shift overrides' : overrideDraft?.dates.length > 1 ? `Override ${overrideDraft.dates.length} dates` : 'Override this date'}
        subtitle={overrideDraft ? `${formatAdDate(overrideDraft.dates[0])}${overrideDraft.dates.length > 1 ? ` → ${formatAdDate(overrideDraft.dates[overrideDraft.dates.length - 1])}` : ''}` : ''}>
        {overrideDraft && !overridePreview && (
          <form onSubmit={reviewOverride} className="space-y-4">
            <div className="flex flex-wrap gap-1.5 rounded-xl border border-slate-200 bg-slate-50 p-2.5">
              {overrideDraft.dates.slice(0, 16).map((date) => <span key={date} className="badge bg-white text-slate-600 shadow-sm">{formatAdDate(date)}</span>)}
              {overrideDraft.dates.length > 16 && <span className="badge bg-white text-slate-500">+{overrideDraft.dates.length - 16} more</span>}
            </div>
            <label className="block">
              <span className="form-label">Override shift *</span>
              <select className="input" value={overrideDraft.clear ? 'clear' : overrideDraft.shiftId}
                onChange={(event) => setOverrideDraft((current) => ({ ...current, clear: event.target.value === 'clear', shiftId: event.target.value === 'clear' ? '' : event.target.value }))}>
                <option value="">Choose shift</option>
                <option value="clear">Clear override — use secondary/default</option>
                {shifts.map((shift) => <option key={shift.id} value={String(shift.id)}>{shift.name} · {shift.start_time}–{shift.end_time}</option>)}
              </select>
            </label>
            {!overrideDraft.clear && (
              <div className="grid gap-3 sm:grid-cols-2">
                <label>
                  <span className="form-label">Event / reason (optional)</span>
                  <input className="input" maxLength={100} value={overrideDraft.reason} list="override-reason-presets"
                    onChange={(event) => setOverrideDraft((current) => ({ ...current, reason: event.target.value }))} placeholder="Exam Duty, Staff Meeting, Annual Program" />
                  <datalist id="override-reason-presets">
                    {['Exam', 'Meeting', 'Program', 'Half-day', 'Exam Duty', 'Staff Meeting', 'Annual Program'].map((reason) => <option key={reason} value={reason} />)}
                  </datalist>
                </label>
                <label>
                  <span className="form-label">Note (optional)</span>
                  <input className="input" maxLength={500} value={overrideDraft.note}
                    onChange={(event) => setOverrideDraft((current) => ({ ...current, note: event.target.value }))} placeholder="Room, supervisor, or other detail" />
                </label>
              </div>
            )}
            {overrideDraft.dates.some((date) => date < today) && (
              <p className="flex items-start gap-1.5 rounded-xl bg-rose-50 p-3 text-[12px] text-rose-700"><Info size={14} className="mt-0.5 shrink-0" /> These include past dates. You will need to explicitly approve historical changes after reviewing the scope.</p>
            )}
            <div className="flex justify-end gap-2 border-t border-slate-100 pt-3">
              <button type="button" className="btn-ghost" onClick={closeOverride}>Cancel</button>
              <button type="submit" className="btn-primary" disabled={overrideBusy}>{overrideBusy ? <RefreshCw size={15} className="animate-spin" /> : <ShieldCheck size={15} />} Review override</button>
            </div>
          </form>
        )}
        {overrideDraft && overridePreview && (
          <div className="space-y-4">
            <AffectedSummary preview={overridePreview} />
            <div className="rounded-xl border border-rose-100 bg-rose-50/60 p-3 text-[12px] text-rose-900">
              {overridePreview.mode === 'clear' ? 'The override will be removed; secondary then default precedence applies.' : `${overridePreview.shift?.name || 'The selected shift'} will override the other dated layers.`}
              {overridePreview.reason ? ` Reason: ${overridePreview.reason}.` : ''}
            </div>
            {!!overridePreview.pastDates.length && (
              <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 p-3 text-[12.5px] font-medium text-rose-900">
                <input type="checkbox" className="mt-0.5 h-4 w-4 accent-rose-600" checked={overrideAllowPast}
                  onChange={(event) => setOverrideAllowPast(event.target.checked)} />
                I explicitly approve changing these historical calendar assignments; existing attendance records will not be recalculated.
              </label>
            )}
            <div className="flex justify-end gap-2 border-t border-slate-100 pt-3">
              <button type="button" className="btn-ghost" onClick={() => setOverridePreview(null)}>Back</button>
              <button type="button" className="btn-primary" disabled={overrideSaving || (!!overridePreview.pastDates.length && !overrideAllowPast)} onClick={confirmOverride}>
                {overrideSaving ? <RefreshCw size={15} className="animate-spin" /> : <Check size={15} />} Confirm overrides
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
