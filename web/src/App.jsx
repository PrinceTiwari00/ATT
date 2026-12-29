import { useEffect, useState } from 'react';
import { NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import {
  LayoutDashboard, CalendarClock, CalendarDays, FileText, Users, Clock3, Fingerprint, Wifi, WifiOff, Loader2,
  Radar, Settings2, MonitorSmartphone, UserCog,
} from 'lucide-react';
import { api, fmtDate, todayISO } from './api/client';
import Dashboard from './pages/Dashboard';
import Attendance from './pages/Attendance';
import MonthlyReport from './pages/MonthlyReport';
import Calendar from './pages/Calendar';
import Teachers from './pages/Teachers';
import PartTime from './pages/PartTime';
import Shifts from './pages/Shifts';
import Device from './pages/Device';
import Connect from './pages/Connect';
import Settings from './pages/Settings';
import LoginScreen from './components/LoginScreen';

const desktop = typeof window !== 'undefined' ? window.att : undefined;

const NAV = [
  { to: '/dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { to: '/attendance', label: 'Attendance Log', icon: CalendarClock },
  { to: '/reports', label: 'Monthly Reports', icon: FileText },
  { to: '/calendar', label: 'Calendar & Holidays', icon: CalendarDays },
  { to: '/teachers', label: 'Teachers & Staff', icon: Users },
  { to: '/part-time', label: 'Part-time Staff', icon: UserCog },
  { to: '/shifts', label: 'Shifts', icon: Clock3 },
  { to: '/device', label: 'Device & Sync', icon: Fingerprint },
  { to: '/connect', label: 'Connect Device', icon: Radar },
  { to: '/settings', label: 'Settings', icon: Settings2 },
];

function useDeviceStatus() {
  const [status, setStatus] = useState(null);
  useEffect(() => {
    let dead = false;
    const load = () =>
      api.deviceStatus()
        .then((r) => !dead && setStatus(r.data))
        .catch(() => !dead && setStatus({ error: true }));
    load();
    const id = setInterval(load, 30000);
    return () => {
      dead = true;
      clearInterval(id);
    };
  }, []);
  return status;
}

function DevicePill() {
  const status = useDeviceStatus();
  if (!status) {
    return (
      <span className="badge bg-slate-100 text-slate-500">
        <Loader2 size={12} className="animate-spin" /> connecting…
      </span>
    );
  }
  const bridgeOffline = status.mode === 'bridge' && !status.bridge?.online;
  if (status.error || status.circuit === 'open' || bridgeOffline) {
    return (
      <span className="badge bg-rose-100 text-rose-700" title={status.lastError?.message || (bridgeOffline ? 'School LAN agent is offline' : 'API unreachable')}>
        <WifiOff size={12} /> Device Offline
      </span>
    );
  }
  return (
    <span
      className="badge bg-emerald-100 text-emerald-700"
      title={`${status.mode === 'mock' ? 'Simulated' : status.mode === 'bridge' ? 'ZKTeco via school LAN agent' : 'ZKTeco'} @ ${status.target.ip}:${status.target.port}`}
    >
      <Wifi size={12} className="pulse-dot" />
      {status.mode === 'mock' ? 'SIM·Linked' : status.mode === 'bridge' ? 'LAN·Linked' : 'ZKTeco·Linked'} {status.target.ip}
    </span>
  );
}

const TITLES = {
  '/dashboard': ['Dashboard', 'Today at a glance'],
  '/attendance': ['Attendance Log', 'Daily punches & statuses · BS and AD dates'],
  '/reports': ['Monthly Reports', 'Attendance totals for any date range · BS and AD'],
  '/calendar': ['Calendar & Holidays', 'Working days and school holidays'],
  '/teachers': ['Teachers & Staff', 'Profiles mapped to ZKTeco enrollment IDs'],
  '/part-time': ['Part-time Staff', 'Personal working days, absences & pay-ready counts'],
  '/shifts': ['Shifts', 'Date-based rosters, overrides & grace periods'],
  '/device': ['Device & Sync', 'ZKTeco link, poller & enrollment'],
  '/connect': ['Connect Device', 'Point this computer at your ZKTeco terminal'],
  '/settings': ['Settings', 'Sync schedule, access, backups and the Windows app'],
};

export default function App() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [title, sub] = TITLES[pathname] || ['ATT', ''];

  // First launch of the installed app → straight into the connection wizard.
  useEffect(() => {
    if (!desktop?.info) return;
    desktop.info().then((i) => {
      if (i?.app?.firstRun && pathname === '/dashboard') navigate('/connect', { replace: true });
    }).catch(() => {});
    const offNav = desktop.onNavigate?.((route) => navigate(route));
    return () => offNav?.();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const today = fmtDate(todayISO(), { weekday: true });

  // Auth gate — pass-through instantly when the server has no APP_PASSWORD.
  const [auth, setAuth] = useState('checking'); // checking | need | ok
  useEffect(() => {
    const check = () =>
      api.authCheck().then(() => setAuth('ok')).catch(() => setAuth('need'));
    check();
    const onKick = () => setAuth('need');
    window.addEventListener('att:unauthorized', onKick);
    return () => window.removeEventListener('att:unauthorized', onKick);
  }, []);

  if (auth === 'checking') {
    return <div className="grid h-full place-items-center"><div className="h-10 w-10 animate-spin rounded-full border-[3px] border-indigo-200 border-t-indigo-600" /></div>;
  }
  if (auth === 'need') {
    return <LoginScreen onSuccess={() => setAuth('ok')} />;
  }

  return (
    <div className="flex h-full">
      {/* ── Sidebar ─────────────────────────────── */}
      <aside className="hidden w-60 shrink-0 flex-col bg-gradient-to-b from-slate-900 via-slate-900 to-slate-950 text-slate-300 md:flex">
        <div className="flex items-center gap-3 px-5 pb-5 pt-6">
          <div className="grid h-10 w-10 place-items-center rounded-xl bg-indigo-600 shadow-lg shadow-indigo-600/40">
            <Fingerprint size={22} className="text-white" />
          </div>
          <div>
            <div className="text-[15px] font-extrabold tracking-tight text-white">ATT</div>
            <div className="text-[10.5px] font-medium uppercase tracking-widest text-slate-400">ZKTeco Attendance</div>
          </div>
        </div>

        <nav className="mt-2 flex-1 space-y-1 px-3">
          {NAV.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              className={({ isActive }) =>
                `group flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition ${
                  isActive
                    ? 'bg-indigo-600 text-white shadow-md shadow-indigo-950/40'
                    : 'text-slate-400 hover:bg-white/5 hover:text-white'
                }`
              }
            >
              <Icon size={17} strokeWidth={2.1} />
              {label}
            </NavLink>
          ))}
        </nav>

        <div className="mx-4 mb-5 rounded-xl border border-white/10 bg-white/5 p-3 text-[11px] leading-relaxed text-slate-400">
          <div className="font-semibold text-slate-200">Biometric source</div>
          ZKTeco terminal · TCP 4370
          <br />
          Runs locally on this PC — punches never leave the school network.
          <br />
          <NavLink to="/connect" className="mt-1 inline-block font-semibold text-indigo-300 hover:text-indigo-200">
            Connect or diagnose the link →
          </NavLink>
        </div>
      </aside>

      {/* ── Main ─────────────────────────────── */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-40 flex items-center justify-between gap-4 border-b border-slate-200/70 bg-white/85 px-5 py-3.5 backdrop-blur">
          <div>
            <h1 className="text-[17px] font-bold tracking-tight text-slate-900">{title}</h1>
            <p className="text-[12.5px] text-slate-500">{sub}</p>
          </div>
          <div className="flex items-center gap-3">
            <span className="hidden text-[12.5px] font-medium text-slate-500 sm:block">{today}</span>
            {desktop && (
              <span className="badge hidden bg-slate-900 text-slate-100 lg:inline-flex" title="Installed ATT desktop app — runs and syncs locally on this computer">
                <MonitorSmartphone size={12} /> Desktop app
              </span>
            )}
            <DevicePill />
          </div>
        </header>

        <main className="min-h-0 flex-1 overflow-y-auto p-5">
          <Routes>
            <Route path="/" element={<Navigate to="/dashboard" replace />} />
            <Route path="/dashboard" element={<Dashboard />} />
            <Route path="/attendance" element={<Attendance />} />
            <Route path="/reports" element={<MonthlyReport />} />
            <Route path="/calendar" element={<Calendar />} />
            <Route path="/teachers" element={<Teachers />} />
            <Route path="/part-time" element={<PartTime />} />
            <Route path="/shifts" element={<Shifts />} />
            <Route path="/device" element={<Device />} />
            <Route path="/connect" element={<Connect />} />
            <Route path="/settings" element={<Settings />} />
            <Route path="*" element={<Navigate to="/dashboard" replace />} />
          </Routes>
        </main>
        <footer className="shrink-0 border-t border-slate-200/70 bg-white px-5 py-2 text-center text-[10.5px] text-slate-400">
          © {new Date().getFullYear()} Prince Tiwari. All rights reserved.
        </footer>
      </div>
    </div>
  );
}
