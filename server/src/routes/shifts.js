/**
 * Shift / Schedule configuration CRUD  (spec § C.1)
 */
const express = require('express');
const { getDb } = require('../db/connection');
const { recomputeDate } = require('../services/processor');
const { todayKey } = require('../lib/localDate');
const { refreshFutureShiftSnapshots } = require('../services/shiftCalendar');

const router = express.Router();

// Date-range assignment, overrides and resolved calendar feed.  Keeping these
// ahead of the legacy CRUD routes makes /calendar and /range unambiguous.
router.use(require('./shiftSchedule'));

const TIME_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;

function validateShift(body, { partial = false } = {}) {
  const errors = [];
  const data = {};
  if (!partial || body.name !== undefined) {
    data.name = body.name == null ? '' : String(body.name).trim();
    if (!data.name) errors.push('name is required');
  }
  if (!partial || body.start_time !== undefined) {
    data.start_time = String(body.start_time || '').slice(0, 5);
    if (!TIME_RE.test(data.start_time)) errors.push('start_time must be HH:MM (24h)');
  }
  if (!partial || body.end_time !== undefined) {
    data.end_time = String(body.end_time || '').slice(0, 5);
    if (!TIME_RE.test(data.end_time)) errors.push('end_time must be HH:MM (24h)');
  }
  if (!partial || body.grace_period_minutes !== undefined) {
    const g = Number(body.grace_period_minutes ?? 10);
    if (!Number.isInteger(g) || g < 0 || g > 240) errors.push('grace_period_minutes must be 0–240');
    else data.grace_period_minutes = g;
  }
  if (!partial || body.description !== undefined) data.description = body.description == null ? null : String(body.description);
  if (body.is_default !== undefined) data.is_default = body.is_default ? 1 : 0;
  return { errors, data };
}

router.get('/', (req, res) => {
  const rows = getDb()
    .prepare(
      `SELECT s.*,
              (SELECT COUNT(*) FROM teachers t WHERE t.shift_id = s.id) AS teacher_count,
              (SELECT COUNT(*) FROM teacher_daily_shifts d WHERE d.shift_id = s.id) AS calendar_count,
              (SELECT COUNT(*) FROM processed_attendance p WHERE p.shift_id = s.id) AS processed_count
       FROM shifts s ORDER BY s.start_time`
    )
    .all();
  res.json({ data: rows });
});

router.post('/', (req, res) => {
  const { errors, data } = validateShift(req.body);
  if (errors.length) return res.status(422).json({ error: errors.join('; ') });
  const db = getDb();
  let created;
  try {
    db.exec('BEGIN');
    if (data.is_default) db.prepare('UPDATE shifts SET is_default = 0').run();
    const info = db
      .prepare(
        `INSERT INTO shifts (name, start_time, end_time, grace_period_minutes, description, is_default)
         VALUES (@name, @start_time, @end_time, @grace_period_minutes, @description, @is_default)`
      )
      .run({ description: null, is_default: 0, ...data });
    created = info.lastInsertRowid;
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    if (/UNIQUE/.test(err.message)) return res.status(409).json({ error: 'A shift with this name already exists' });
    throw err;
  }
  // A definition edit is effective from today, never a retroactive rebuild.
  recomputeDate(todayKey());
  res.status(201).json({ data: db.prepare('SELECT * FROM shifts WHERE id = ?').get(created) });
});

router.put('/:id', (req, res) => {
  const db = getDb();
  const existing = db.prepare('SELECT * FROM shifts WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Shift not found' });

  const { errors, data } = validateShift(req.body, { partial: true });
  if (errors.length) return res.status(422).json({ error: errors.join('; ') });

  const keys = Object.keys(data).filter((k) => data[k] !== undefined);
  if (keys.length) {
    try {
      db.exec('BEGIN');
      // Only today/future snapshots are refreshed below.  Historical dated
      // rows and processed attendance snapshots are never rewritten here.
      if (data.is_default) db.prepare('UPDATE shifts SET is_default = 0 WHERE id != ?').run(req.params.id);
      db.prepare(
        `UPDATE shifts SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE id = @__id`
      ).run({ ...data, __id: Number(req.params.id) });
      refreshFutureShiftSnapshots(db, Number(req.params.id));
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      if (/UNIQUE/.test(err.message)) return res.status(409).json({ error: 'A shift with this name already exists' });
      throw err;
    }
  }

  // A definition edit is effective from today, never a retroactive 30-day
  // rebuild.  Future dates are resolved from the dated rows when they arrive.
  if (keys.length) recomputeDate(todayKey());

  res.json({ data: db.prepare('SELECT * FROM shifts WHERE id = ?').get(req.params.id) });
});

router.delete('/:id', (req, res) => {
  const db = getDb();
  const shift = db.prepare('SELECT * FROM shifts WHERE id = ?').get(req.params.id);
  if (!shift) return res.status(404).json({ error: 'Shift not found' });
  const teacherRefs = db.prepare('SELECT COUNT(*) AS c FROM teachers WHERE shift_id = ?').get(req.params.id).c;
  if (teacherRefs > 0)
    return res.status(409).json({ error: `Shift is assigned to ${teacherRefs} teacher(s) — reassign them first` });
  // Dated and processed rows carry definition snapshots, and their foreign
  // keys become NULL on delete.  They therefore remain readable history even
  // when the shift definition itself is removed; only live profile fallback
  // references need to be reassigned first.
  try {
    db.exec('BEGIN');
    db.prepare('DELETE FROM shifts WHERE id = ?').run(req.params.id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  recomputeDate(todayKey());
  res.json({ ok: true });
});

module.exports = router;
