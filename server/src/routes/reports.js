/**
 * Attendance reports.
 *
 *   GET /api/reports/monthly?bsYear=2083&bsMonth=1          one whole BS month
 *   GET /api/reports/monthly?from=YYYY-MM-DD&to=YYYY-MM-DD  any date range
 *       → per-person totals + school summary for the period, plus
 *         `school.name` (Settings → School) for the title of the Excel file
 *   GET /api/reports/records?from=…&to=…   (or bsYear & bsMonth)
 *       → the day-by-day rows those totals are made of (for the download)
 *
 * All the arithmetic lives in services/reports.js.
 */
const express = require('express');
const {
  ReportRangeError,
  resolvePeriod,
  buildReport,
  buildRecords,
  overtimeMinutes,
} = require('../services/reports');
const settings = require('../settings');

const router = express.Router();

/** The school's name as set in Settings → School ('' until somebody sets it). */
function schoolName() {
  return String(settings.getSetting('school.name') || '').trim();
}

/** Run a report builder, turning a bad period into a plain 422 (not a logged 500). */
function serve(build) {
  return (req, res) => {
    let period;
    try {
      period = resolvePeriod(req.query);
    } catch (err) {
      if (err instanceof ReportRangeError) return res.status(err.status).json({ error: err.message });
      throw err;
    }
    return res.json({ data: build(period) });
  };
}

router.get('/monthly', serve((period) => ({ ...buildReport(period), school: { name: schoolName() } })));
router.get('/records', serve(buildRecords));

module.exports = { router, overtimeMinutes };
