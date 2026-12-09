/* =====================================================
   ABSENCE STREAK HELPER (Stage 7A - logic only)

   Pure, deterministic, dependency-free. No DOM, no Supabase, no
   network, no clock, no side effects: it only reads the records it is
   given and returns a result object. Works in a browser (window.RFTAbsence),
   Node (module.exports) and can be copied verbatim into an Edge Function.

   RULES (from the attendance model already used by the app):
   - Only RECORDED attendance rows exist. "absent" = one absence session,
     "present" = breaks the streak, NO ROW = no session (ignored entirely).
   - "Consecutive" means consecutive RECORDED sessions, not calendar days.
     Missing dates (Saturday, holidays, unmarked days) never reset a streak.
   - The "current" streak is the unbroken run of absences at the END of the
     student's recorded history (latest recorded session backwards).
     If the latest recorded session is "present", the current streak is 0.

   DUPLICATES (attendance has no unique (student_id, date) constraint):
   - Rows for the same student+date are collapsed to ONE session.
   - The row with the latest updated_at wins.
   - If updated_at ties or is missing/unparseable, "present" wins. This
     is deliberately conservative (an ambiguous day can never create or
     extend an absence streak) and is order-independent, so the result does
     not depend on row order. Affected dates are reported in duplicateDates
     and ambiguousDates so nothing is hidden.

   INVALID RECORDS (missing student_id, date not a real YYYY-MM-DD, status
   other than present/absent) are ignored - never treated as absent and
   never allowed to break a streak - and are counted in ignoredRecords.
===================================================== */
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.RFTAbsence = factory();
})(typeof self !== "undefined" ? self : this, function () {

    const DEFAULT_THRESHOLD = 7;

    function isRealIsoDate(value) {
        if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
        const [y, m, d] = value.split("-").map(Number);
        const dt = new Date(Date.UTC(y, m - 1, d));
        return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
    }

    function normalizeStatus(status) {
        if (typeof status !== "string") return null;
        const s = status.trim().toLowerCase();
        return (s === "present" || s === "absent") ? s : null;
    }

    function updatedAtMs(value) {
        const t = Date.parse(value);
        return Number.isNaN(t) ? null : t;
    }

    // Collapses one student's valid rows to one status per date.
    function collapseToSessions(rows) {
        const byDate = new Map();
        rows.forEach(r => {
            if (!byDate.has(r.date)) byDate.set(r.date, []);
            byDate.get(r.date).push(r);
        });

        const sessions = [];
        const duplicateDates = [];
        const ambiguousDates = [];

        byDate.forEach((group, date) => {
            if (group.length === 1) {
                sessions.push({ date, status: group[0].status });
                return;
            }
            duplicateDates.push(date);

            const stamps = group.map(g => g.updatedMs);
            const allDated = stamps.every(t => t !== null);
            let status;

            if (allDated) {
                const max = Math.max(...stamps);
                const winners = group.filter(g => g.updatedMs === max);
                const statuses = new Set(winners.map(w => w.status));
                if (statuses.size === 1) {
                    status = winners[0].status;
                } else {
                    status = "present";          // exact tie with conflict
                    ambiguousDates.push(date);
                }
            } else {
                const statuses = new Set(group.map(g => g.status));
                if (statuses.size === 1) {
                    status = group[0].status;    // all agree, nothing ambiguous
                } else {
                    status = "present";          // cannot order them safely
                    ambiguousDates.push(date);
                }
            }
            sessions.push({ date, status });
        });

        sessions.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
        duplicateDates.sort();
        ambiguousDates.sort();
        return { sessions, duplicateDates, ambiguousDates };
    }

    function streakFromSessions(sessions, threshold) {
        let count = 0;
        let startDate = null;
        let lastAbsentDate = null;

        for (let i = sessions.length - 1; i >= 0; i--) {
            if (sessions[i].status !== "absent") break;
            count++;
            startDate = sessions[i].date;
            if (lastAbsentDate === null) lastAbsentDate = sessions[i].date;
        }

        const last = sessions.length ? sessions[sessions.length - 1] : null;
        return {
            currentAbsenceCount: count,
            absenceStartDate: count ? startDate : null,
            lastAbsentDate: count ? lastAbsentDate : null,
            thresholdReached: count >= threshold,
            threshold,
            lastRecordedDate: last ? last.date : null,
            lastRecordedStatus: last ? last.status : null,
            recordedSessions: sessions.length
        };
    }

    /* One student. `records` may contain other students' rows; they are
       filtered out by studentId. Never mutates its input. */
    function computeAbsenceStreak(records, studentId, threshold) {
        const limit = (Number.isInteger(threshold) && threshold > 0) ? threshold : DEFAULT_THRESHOLD;
        const list = Array.isArray(records) ? records : [];

        let ignoredRecords = 0;
        const valid = [];

        list.forEach(r => {
            if (!r || typeof r !== "object" || !r.student_id) { ignoredRecords++; return; }
            if (r.student_id !== studentId) return;      // someone else's row - not "invalid"
            const status = normalizeStatus(r.status);
            if (!isRealIsoDate(r.date) || status === null) { ignoredRecords++; return; }
            valid.push({ date: r.date, status, updatedMs: updatedAtMs(r.updated_at) });
        });

        const { sessions, duplicateDates, ambiguousDates } = collapseToSessions(valid);
        return Object.assign(
            { studentId },
            streakFromSessions(sessions, limit),
            { duplicateDates, ambiguousDates, ignoredRecords }
        );
    }

    /* Every student that appears in `records`, keyed by student_id. */
    function computeAbsenceStreaksByStudent(records, threshold) {
        const list = Array.isArray(records) ? records : [];
        const ids = new Set();
        list.forEach(r => { if (r && typeof r === "object" && r.student_id) ids.add(r.student_id); });

        const out = {};
        ids.forEach(id => { out[id] = computeAbsenceStreak(list, id, threshold); });
        return out;
    }

    return { DEFAULT_THRESHOLD, computeAbsenceStreak, computeAbsenceStreaksByStudent };
});
