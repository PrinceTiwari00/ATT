# ATT — ZKTeco·Integrated Attendance Tracking System

A complete attendance tracker for schools: it polls a **ZKTeco biometric
terminal** over TCP/IP, turns raw fingerprint punches into daily check-in /
check-out summaries, and flags **late arrivals** and **early departures
("fast going")** against configurable shifts — with a live dashboard, teacher
management, enrollment sync, and Excel / CSV reporting.

Ships as an **installable Windows application**: one installer puts the sync
engine, the database and the dashboard on any Windows 10/11 PC, connects that PC
to the terminal (with a guided wizard that scans your LAN for it), and keeps
pulling punches in the background — even as a Windows service before anyone
signs in. See **[docs/WINDOWS_APP.md](docs/WINDOWS_APP.md)**.

**This repository is production-configured by default**: it connects to real
hardware and never creates fake data. No demo seeding, no simulation — the
first boot gives you a clean database and a guided 3-step setup.

## Stack

| Layer | Technology |
|---|---|
| Frontend | React 19 · Vite 7 · Tailwind CSS v4 · Recharts · lucide-react |
| Backend | Node.js 22 · Express 4 |
| Hardware | `node-zklib` (ZKTeco TCP protocol on port 4370; direct or LAN-bridge mode) |
| Database | SQLite (`node:sqlite`, zero native deps — swappable for Postgres/MySQL) |
| Nepal calendar | Bikram Sambat (BS) conversion with Gregorian dates retained for device records |
| Windows app | Electron 44 · electron-builder (NSIS installer) · bundled Node LTS runtime · WinSW background service |

---

## Windows desktop app (install on any school PC)

1. Download
   [`ATT-Attendance-Setup.exe`](https://github.com/PrinceTiwari00/ATT/releases/latest/download/ATT-Attendance-Setup.exe)
   for Windows 10/11 x64, or browse
   [GitHub Releases](https://github.com/PrinceTiwari00/ATT/releases) for other
   versions. Installers are built by GitHub Actions on every tag; you can also
   build one yourself with
   `node desktop/scripts/prepare-payload.mjs && npm --prefix desktop run dist:win`.
2. Install, tick *"run as a background service"* if you want sync before sign-in.
3. First launch opens the **Connect Device** wizard: it shows this PC's network,
   **scans the LAN for ZKTeco terminals**, verifies the link step-by-step
   (subnet → ping → TCP 4370 → handshake, with the exact fix for each failure)
   and then connects and starts syncing.

Everything is documented in **[docs/WINDOWS_APP.md](docs/WINDOWS_APP.md)** —
data lives in `C:\ProgramData\ATT`, one backend per PC is enforced by an
instance lock, and the tray icon shows device status all day.

## Production setup

### 1. Configure & connect your ZKTeco terminal — **[docs/HARDWARE_SETUP.md](docs/HARDWARE_SETUP.md)** ← start here

TL;DR: static IP on the terminal (`192.168.1.110`), port 4370 reachable from
the server, accurate device clock, and a **Comm Key both sides agree on**
(`0` works, a non-zero key is recommended — it stops other software from
stealing the terminal's single session; set it from *Device & Sync → Terminal
password*). Then:

```bash
cd server
cp .env.example .env          # set ZK_IP / ZK_PORT to your terminal
```

### 2. Install & run

```bash
npm run install:all           # web + server dependencies
npm run build                 # builds web/dist (API will serve it on :4000)
npm --prefix server start     # API on :4000 — UI + API on ONE port
```

First boot auto-migrates an empty database and opens on the guided setup:
**Shifts → Teachers (Add or Import-from-device) → Device & Sync (Test link,
pull logs, pull/import device users)**. The poller pulls new punches every
`POLL_INTERVAL_MINUTES` (default 1).

Enrollment flow: `node-zklib` 1.x can read users and logs but has **no API to
write users**, so people are enrolled on the terminal keypad and pulled in with
*Fetch device users → Import* (punches already in the ledger are linked and
their days rebuilt automatically). The Device page detects this and disables
the push button with the same explanation; if a future library version adds a
write API, `GET /api/device/status` reports it and the button re-enables.

For development hot-reload instead: `npm run dev` (API :4000 + Vite :5173).
A systemd unit and reverse-proxy notes are in
[HARDWARE_SETUP.md §8](docs/HARDWARE_SETUP.md).

### Render cloud deployment

This repo includes a Render Blueprint at [`render.yaml`](render.yaml) and a
LAN-side device agent. Render cannot connect directly to a private school
address, so deploy in bridge mode and run `npm --prefix server run agent` on an
always-on school machine that can reach the terminal. The agent uses outbound
HTTPS to sync punches, device users, and enrollment commands; no device port
is exposed publicly. Follow **[docs/RENDER.md](docs/RENDER.md)** to deploy and
pair it. The Blueprint creates a persistent disk and generates separate staff
login and bridge secrets.

## How statuses are computed

For each teacher and day (from `processed_attendance`):

| Status | Rule (shift `start`–`end`, grace `g`) |
|---|---|
| 🟢 On time | first punch ≤ start+g **and** last punch ≥ end |
| 🔴 Late | first punch > start+g — badge shows lateness from scheduled start |
| 🟣 Early departure | last punch < end — badge shows minutes under end |
| ⚫ Absent | no punches that day — and only on a day that is a working day **for that person** |

Middle-of-day stray punches are ignored (first/last rule); single-punch days
are flagged **OPEN**. Overnight shifts (end ≤ start) roll to the next day.
The raw punch ledger is never modified or wiped — reports are always
rebuildable (`POST /api/attendance/recompute`).

## Attendance reports and the Nepal school calendar

ATT displays dates in **Bikram Sambat (BS)** alongside Gregorian (AD) dates;
ZKTeco punch timestamps and database keys remain Gregorian internally.

The **Monthly Reports** page reports **any From → To range**, not just a whole
month. Pick the two dates (BS with the AD date beside it), use a quick range
(*This month*, *Last month*, *Last 7 / 30 days*) or jump to a whole BS month; a
range of up to 366 days (the longest BS year) is accepted. It totals each staff
member's present/absent workdays, late arrivals and minutes, early departures
and minutes, and overtime, and offers two downloads named after the exact range:

- **Download Excel** (`ATT_attendance_<from>_to_<to>.xlsx`) — a formatted workbook
  that needs no clean-up before it is printed or filed:
  - Sheet **Attendance**: the school's name, *Monthly attendance - Poush* (the BS
    month; a range that is not exactly one month reads *Attendance - 6–19 Poush
    2083 BS*) and *Day counts*, then one boxed table with only the columns the
    school keeps — S.N., Full name, Elapsed workdays, Present days, Absent days,
    Late arrival days, Late time (minutes), Early departure days, Early departure
    time (minutes), Overtime days, Overtime (minutes), Off days punch — one row
    per person, A–Z, no totals row. Names are stored as text (a name such as
    `=HYPERLINK(…)` is shown, never run). Print setup: A4, one page wide, the
    headings repeat on every page, page numbers in the footer; the title and
    headings stay in view while scrolling.
  - Sheet **Charts**: school totals (live formulas over the table, so they follow
    any edit made to it) and three charts — present vs absent days per person,
    late arrivals and early departures per person, and the overall present /
    absent share.
  - The first line is the **school name**: set it once under *Settings → School*
    (stored in `config.json` as `school.name`; or `ATT_SCHOOL_NAME`). Until it is
    set the line reads *Attendance report* and the Reports page says so.
  - The workbook is written in the browser from the report on screen (no extra
    request, no new dependency: `web/src/lib/xlsx/` is a small OOXML writer).
    Pending-today and scheduled-day counts, ZKTeco IDs and departments are not part
    of it: the first two stay on screen, and the CSV below lists IDs, departments
    and every single day.
- **Daily records CSV** — one row per person per day
  (`ATT_daily_records_<from>_to_<to>.csv`): the day type (working day / weekly
  off / holiday / not their day), present-absent-pending, late / early /
  overtime minutes, check-in and check-out. These are the rows the totals are
  made of, so every figure can be checked by hand.

How a day is counted (the same rules for the screen, the Excel file and the CSV):

- Every count is measured against that person's **own** working days (see
  below). Future days are never absences.
- **Today is still in progress.** Someone scheduled today who has not punched in
  yet is *pending*, not absent, until the day is over — so a morning report
  does not show the whole staff absent. Lateness counts as soon as the first
  punch is in; early departure and overtime depend on the **last** punch of the
  day, so they are counted once the day is over (a lunch-time punch is not a
  departure).
- Overtime is measured from the shift end and handles shift times written
  without a leading zero (`4:00`) and overnight shifts.
- Days are processed from the raw ledger on demand, so a long range is complete
  even when it spans months the dashboard never opened.

**Calendar & Holidays** shows the school month as a real calendar (Bikram Sambat
with the matching Gregorian dates). Set the regular working week (new installs
default to Monday–Friday), then **click a day or drag across several days** and
choose *Work day*, *Holiday* or *School default*:

- **Work day** — the day counts for attendance; it wins even when the day is a
  weekly off or a named holiday (exam make-ups, make-up Saturdays). Staff
  without a punch are marked absent for it.
- **Holiday** — named holiday (optionally repeating every year on the same BS
  date), excluded from absence totals. Punches on it stay visible as off-day
  work in the reports.
- **School default** — removes the manual change and follows the weekly rule
  and the holiday list again.

One-off/recurring holidays can still be maintained in the list below the
calendar. Weekends, named holidays and day-level exceptions are all resolved in
one place (`services/calendar.js`), so the dashboard, monthly reports and the
daily ledger agree immediately after a change.

### Date-based teacher shifts

**Shifts** now includes a date-range roster and a teacher shift calendar alongside
the shift definitions. Assign a default shift over a continuous From → To range,
optionally add a secondary shift on selected weekdays or exact dates (for
alternating/split-duty schedules), and scope the write to selected teachers, a
department, or everyone. Click dates to toggle them (or drag
across several) to add an override such as **Exam Duty**, **Staff Meeting**, or
**Annual Program**, with an optional note.

For each teacher/date the precedence is **override → secondary → default → legacy
profile/default**. Holidays and school day-off rules still control whether a
shift is charged for attendance. The calendar badges distinguish default,
secondary, override, profile fallback, and holiday dates.

Every dated assignment and processed attendance row keeps a snapshot of the
shift definition. Editing a shift or changing a teacher's profile shift therefore
does not rewrite earlier attendance or reports. Range/override saves first show
the exact teachers and dates affected; dates before today are locked unless the
admin explicitly approves historical calendar assignments. Historical attendance
rows are not recalculated by these schedule writes.

### Part-time staff (their own working days)

**Part-time Staff** lists everyone with a personal weekday pattern. Tick the days
a person is actually on duty (Sun–Sat), optionally give them a shorter shift, and
watch the month preview update before you save:

- Expected days, present days and absences are counted against **their** pattern —
  a Mon/Wed/Fri teacher is not absent on a Tuesday, and their absent total can
  never exceed the days they owed.
- The dashboard's "expected today" only counts the people due in today, so part-timers
  at home on their off day are neither present nor absent.
- Punches on a day they were not due for are kept (hours recorded, listed as
  *off-day / off-pattern punches*) but never charged as late or early — the shift
  window only applies on their own days.
- The school calendar still wins: a named holiday or an explicit day off releases
  everybody, and a "work this Saturday" make-up only pulls in staff whose pattern
  includes Saturday.
- No pattern = follow the school working week, so full-time staff are unchanged.
  Saving a pattern rebuilds the last 30 days, and any later rebuild re-derives the
  rows from the raw ledger — a wrong absence never sticks around.

`GET/PUT /api/teachers[/:id]` carry `employment_type` (`full_time` | `part_time`)
and `working_days` (JSON array of weekday numbers, Sunday = 0, or `null`).

## Developing without a device (optional)

A hardware simulator is included strictly for development/demos — it is
**OFF by default**. To run the whole stack with a fake terminal and fake
roster on an empty DB:

```bash
export ZK_MODE=mock SEED_DEMO=true
npm run dev
# or on an existing install: npm run seed:demo
```

## REST API (selected)

```
GET    /api/dashboard/summary?date=YYYY-MM-DD
GET    /api/attendance/daily?from&to&q&department&status
GET    /api/reports/monthly?bsYear&bsMonth            # one BS month: per-person totals (+ school.name)
GET    /api/reports/monthly?from&to                   # any range (≤ 366 days), same shape
GET    /api/reports/records?from&to                   # day-by-day rows behind those totals
GET    /api/calendar                                 # workweek + holiday definitions + day overrides
GET    /api/calendar/days?from&to                     # day-by-day status for the calendar grid
PUT    /api/calendar/days {dates:[…],mode,name?,repeat?,note?}   # workday | holiday | default
PUT    /api/calendar/workdays {workingDays:[1,2,3,4,5]}
POST|PUT|DELETE /api/calendar/holidays[/:id]          # one-off or annual BS holiday
GET    /api/attendance/logs?date&zk_user_id          # raw punch ledger
POST   /api/attendance/recompute  {from,to}
GET|POST/PUT|DELETE /api/teachers[/:id]
POST   /api/teachers/:id/push-to-device
GET|POST/PUT|DELETE /api/shifts[/:id]
GET    /api/shifts/calendar?from&to&teacher_id       # resolved dated shifts + holiday metadata
POST   /api/shifts/range/preview                    # exact teacher/date scope, no writes
PUT    /api/shifts/range {from,to,scope,defaultShiftId,secondaryShiftId,secondaryWeekdays|secondaryDates,confirm:true,allowPast?}
POST   /api/shifts/overrides/preview                # exact override scope, no writes
PUT    /api/shifts/overrides {dates,teacherIds,shiftId,reason,note,confirm:true,allowPast?}
GET    /api/device/status                            # circuit breaker, poller, counts
POST   /api/device/test · /api/device/sync-now
GET    /api/device/users                             → device memory
POST   /api/device/users/import   {users:[{userId,name}]}
POST   /api/device/users/push-all
GET    /api/device/unknown-users                     # unmapped punching IDs
```

## Project docs

- **[docs/HARDWARE_SETUP.md](docs/HARDWARE_SETUP.md)** — device keypad config,
  network gotchas, enrollment workflows, and troubleshooting.
- **[docs/RENDER.md](docs/RENDER.md)** — Render Blueprint, persistent disk,
  secure LAN agent setup, and end-to-end device sync.
- **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)** — choose a local or cloud topology.
- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** — topology, sequence
  diagrams, resilience model (retries, circuit breaker, idempotent ingestion),
  ER diagram.
- `server/src/utils/attendanceLogic.js` — pure, unit-tested status algorithm
  (13 cases: `npm test`).
- `server/.env.example` — every configuration knob, documented.

Copyright © 2026 Prince Tiwari. All rights reserved.
