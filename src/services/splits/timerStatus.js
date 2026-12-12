/**
 * Timer status on the athlete page (v2.athletes.timer_status, migration 067 —
 * mirrored from RaceResult by the worker's lib/rrStatus.js).
 *
 *   dnf / dsq  the timer's word beats the mats: a finish time is withdrawn
 *              (finish row, result, places) and the athlete reads as a
 *              started non-finisher; buildHeader then marks them 'dnf'.
 *   dns        only honoured for an athlete with no times — one who has
 *              splits clearly ran, whatever the flag says.
 *
 * Athletes the timer never marks fall back to buildHeader's own rule: race
 * done, started, no finish time → 'dnf'.
 */

const CODES = new Set(['dnf', 'dsq', 'dns']);
const TIME_FIELDS = ['RaceTime', 'tod', 'anchor_at', 'leg_time', 'split_time', 'split_pace', 'split_speed',
  'leg_pace', 'leg_speed', 'overall_place', 'gen_place', 'cat_place', 'estTOD', 'estRaceTime'];

function applyTimerStatus(livetiming, timerStatus) {
  const code = String(timerStatus || '').toLowerCase();
  if (!livetiming || !CODES.has(code)) return livetiming;
  const state = String(livetiming.finish_status);

  if (code === 'dns') {
    if (state === '2') livetiming.timer_status = 'dns';
    return livetiming;
  }

  livetiming.timer_status = code;
  if (state !== '4') return livetiming;

  const rows = Array.isArray(livetiming.splits) ? livetiming.splits : [];
  const finish = rows.find((r) => String(r.split_type || '').toLowerCase() === 'finish') || rows[rows.length - 1];
  if (finish) for (const f of TIME_FIELDS) if (f in finish) finish[f] = '';
  livetiming.result = '';
  livetiming.overall_place = '';
  livetiming.overall_gen_place = '';
  livetiming.overall_cat_place = '';
  livetiming.avg_pace = '';
  livetiming.finish_status = 3;
  return livetiming;
}

module.exports = { applyTimerStatus };
