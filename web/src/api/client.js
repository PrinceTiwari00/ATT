/** Tiny fetch wrapper around the backend REST API (same-origin, proxied). */
import { formatDatePair } from '../lib/nepaliDate.js';

const TOKEN_KEY = 'att_token';

export function getToken() {
  return localStorage.getItem(TOKEN_KEY) || '';
}
export function setToken(t) {
  t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY);
}

/* Inside the installed Windows app the shell hands the UI a per-boot loopback
   token, so the desktop never asks for the staff password. In a plain browser
   window.att is undefined and the normal password flow applies. */
let localTokenPromise = null;
function localToken() {
  if (typeof window === 'undefined' || !window.att?.localToken) return null;
  if (!localTokenPromise) localTokenPromise = Promise.resolve(window.att.localToken()).catch(() => '');
  return localTokenPromise;
}

async function request(path, options = {}) {
  const token = getToken();
  const lt = await localToken();
  const res = await fetch(`/api${path}`, {
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { 'X-ATT-Token': token } : {}),
      ...(lt ? { 'X-ATT-Local-Token': lt } : {}),
    },
    ...options,
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (res.status === 401 && !path.startsWith('/auth/')) {
    setToken('');
    window.dispatchEvent(new Event('att:unauthorized'));
  }
  if (!res.ok) {
    // Error detail may live at body.error, body.message, or nested in
    // body.data.error / body.data.reason (device endpoints) — surface all.
    const msg =
      (body &&
        (body.error ||
          body.message ||
          (body.data && (body.data.error || body.data.reason)))) ||
      `Request failed (${res.status})`;
    const err = new Error(msg);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

export const api = {
  // auth
  authLogin: (password) => request(`/auth/login`, { method: 'POST', body: JSON.stringify({ password }) }),
  authCheck: () => request(`/auth/check`),

  // dashboard
  dashboardSummary: (date) => request(`/dashboard/summary${date ? `?date=${date}` : ''}`),

  // attendance
  daily: (params) => request(`/attendance/daily?${new URLSearchParams(params)}`),
  rawLogs: (params) => request(`/attendance/logs?${new URLSearchParams(params)}`),
  recompute: (from, to) =>
    request(`/attendance/recompute`, { method: 'POST', body: JSON.stringify({ from, to }) }),

  // teachers
  teachers: (params = {}) => request(`/teachers?${new URLSearchParams(params)}`),
  departments: () => request(`/teachers/departments`),
  createTeacher: (data) => request(`/teachers`, { method: 'POST', body: JSON.stringify(data) }),
  updateTeacher: (id, data) => request(`/teachers/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteTeacher: (id) => request(`/teachers/${id}`, { method: 'DELETE' }),
  pushTeacher: (id) => request(`/teachers/${id}/push-to-device`, { method: 'POST' }),

  // shifts
  shifts: () => request(`/shifts`),
  createShift: (data) => request(`/shifts`, { method: 'POST', body: JSON.stringify(data) }),
  updateShift: (id, data) => request(`/shifts/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteShift: (id) => request(`/shifts/${id}`, { method: 'DELETE' }),
  shiftCalendar: (from, to, teacherId) =>
    request(`/shifts/calendar?${new URLSearchParams({ from, to, teacher_id: teacherId })}`),
  previewShiftRange: (data) => request(`/shifts/range/preview`, { method: 'POST', body: JSON.stringify(data) }),
  assignShiftRange: (data) => request(`/shifts/range`, { method: 'PUT', body: JSON.stringify(data) }),
  previewShiftOverrides: (data) => request(`/shifts/overrides/preview`, { method: 'POST', body: JSON.stringify(data) }),
  setShiftOverrides: (data) => request(`/shifts/overrides`, { method: 'PUT', body: JSON.stringify(data) }),

  // school calendar
  calendar: () => request(`/calendar`),
  calendarDays: (from, to) => request(`/calendar/days?${new URLSearchParams({ from, to })}`),
  setCalendarDays: (data) => request(`/calendar/days`, { method: 'PUT', body: JSON.stringify(data) }),
  saveWorkingDays: (workingDays) => request(`/calendar/workdays`, {
    method: 'PUT', body: JSON.stringify({ workingDays }),
  }),
  createHoliday: (data) => request(`/calendar/holidays`, { method: 'POST', body: JSON.stringify(data) }),
  updateHoliday: (id, data) => request(`/calendar/holidays/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteHoliday: (id) => request(`/calendar/holidays/${id}`, { method: 'DELETE' }),

  // reports — one whole BS month, or any From → To range (Gregorian day keys)
  monthlyReport: (bsYear, bsMonth) => request(`/reports/monthly?${new URLSearchParams({ bsYear, bsMonth })}`),
  rangeReport: (from, to) => request(`/reports/monthly?${new URLSearchParams({ from, to })}`),
  // the day-by-day rows behind a range's totals (for the "daily records" download)
  reportRecords: (from, to) => request(`/reports/records?${new URLSearchParams({ from, to })}`),

  // device
  deviceStatus: () => request(`/device/status`),
  deviceTest: () => request(`/device/test`, { method: 'POST' }),
  syncNow: () => request(`/device/sync-now`, { method: 'POST' }),
  // Reading ATT's configured key is a settings-only operation by default: a
  // page load must not open a session on the terminal. Pass { device: true }
  // only for an explicit user request to compare the terminal's current key.
  commKey: ({ device = false } = {}) =>
    request(`/device/comm-key?device=${device ? 'true' : 'false'}`),
  setCommKey: (key, writeToDevice = true) =>
    request(`/device/comm-key`, {
      method: 'POST',
      body: JSON.stringify({ key, writeToDevice }),
    }),
  deviceUsers: () => request(`/device/users`),
  importDeviceUsers: (users, extra = {}) =>
    request(`/device/users/import`, { method: 'POST', body: JSON.stringify({ users, ...extra }) }),
  pushAllTeachers: () => request(`/device/users/push-all`, { method: 'POST' }),
  unknownUsers: () => request(`/device/unknown-users`),

  // system (installed Windows app + connection wizard)
  systemInfo: () => request(`/system/info`),
  systemNetwork: () => request(`/system/network`),
  systemSettings: () => request(`/system/settings`),
  saveSettings: (patch) => request(`/system/settings`, { method: 'PUT', body: JSON.stringify(patch) }),
  probeDevice: (target) => request(`/system/device/probe`, { method: 'POST', body: JSON.stringify(target) }),
  diagnose: (target) => request(`/system/diagnostics`, { method: 'POST', body: JSON.stringify(target) }),
  discover: (options) => request(`/system/discover`, { method: 'POST', body: JSON.stringify(options || {}) }),
  systemLogs: (lines = 300) => request(`/system/logs?lines=${lines}`),
  serviceStatus: () => request(`/system/service`),
  serviceControl: (action) => request(`/system/service`, { method: 'POST', body: JSON.stringify({ action }) }),
  backupNow: (label) => request(`/system/backup`, { method: 'POST', body: JSON.stringify({ label }) }),
  backups: () => request(`/system/backups`),
};

/* ── small formatting helpers ─────────────────────────────────────────── */
export function fmtTime(iso) {
  if (!iso) return '—';
  const hh = Number(iso.slice(11, 13));
  const mm = iso.slice(14, 16);
  const ampm = hh >= 12 ? 'PM' : 'AM';
  const h12 = ((hh + 11) % 12) + 1;
  return `${String(h12).padStart(2, '0')}:${mm} ${ampm}`;
}

export function fmtDate(iso, opts = {}) {
  if (!iso) return '—';
  return formatDatePair(iso.slice(0, 10), opts);
}

export function humanizeMinutes(min) {
  if (!min || min <= 0) return '0m';
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h > 0 ? (m > 0 ? `${h}h ${String(m).padStart(2, '0')}m` : `${h}h`) : `${m}m`;
}

export function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function daysAgoISO(n) {
  const d = new Date(Date.now() - n * 864e5);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
