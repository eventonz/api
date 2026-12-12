/**
 * Timer status (DNF / DSQ / DNS set in RaceResult) on the athlete page, with
 * the "race done, started, no finish" fallback for athletes the timer never
 * marked (Abu Dhabi, Dec 2026: 49 marked DNF, 353 started non-finishers not).
 */
const { applyTimerStatus } = require('../src/services/splits/timerStatus');
const { buildHeader } = require('../src/services/splits/buildHeader');

const finisher = () => ({
  finish_status: 4, contest_id: '1', result: '2:31:43', overall_place: '40', overall_gen_place: '38',
  overall_cat_place: '9', avg_pace: '3:36',
  splits: [
    { id: 1, split_type: 'start', RaceTime: '00:00:04', tod: '05:55:32' },
    { id: 2, split_type: 'checkpoint', RaceTime: '1:54:32', tod: '07:50:00', overall_place: '23' },
    { id: 3, split_type: 'finish', RaceTime: '2:31:43', tod: '08:27:11', overall_place: '40', split_pace: '3:36' },
  ],
});
const starter = () => ({ ...finisher(), finish_status: 3, result: '', splits: finisher().splits.slice(0, 2) });
const top = (lt, live_state) =>
  buildHeader(lt, { events: [], timezone: 'UTC', live_state }, { bib: '1271', athleteId: '9', contest: '1' })
    .results.version2.items[0].data.top;

test.each(['dnf', 'dsq'])('timer %s beats a finish time: finish withdrawn, earlier splits kept', (code) => {
  const lt = applyTimerStatus(finisher(), code);
  expect(lt.finish_status).toBe(3);
  expect(lt.result).toBe('');
  expect(lt.overall_place).toBe('');
  expect(lt.splits[2]).toMatchObject({ RaceTime: '', tod: '', overall_place: '', split_pace: '' });
  expect(lt.splits[1]).toMatchObject({ RaceTime: '1:54:32', overall_place: '23' });
  const t = top(lt, 'live');
  expect(t.status).toBe('dnf');          // today's apps only know 'dnf'
  expect(t.timer_status).toBe(code);     // the timer's own word, for a later label
  expect(t.result).toBe('');
  expect(t.live.ticking).toBe(false);
});

test('timer dnf on a started athlete stops the clock while the race is still live', () => {
  const t = top(applyTimerStatus(starter(), 'dnf'), 'live');
  expect(t.status).toBe('dnf');
  expect(t.live.ticking).toBe(false);
});

test('dns only counts for an athlete with no times', () => {
  const none = applyTimerStatus({ finish_status: 2, splits: [] }, 'dns');
  expect(none.timer_status).toBe('dns');
  expect(top(none, 'done').status).toBeUndefined();
  const ran = applyTimerStatus(finisher(), 'dns');
  expect(ran.timer_status).toBeUndefined();
  expect(ran.result).toBe('2:31:43');
});

test('no timer status: finishers untouched; fallback marks started non-finishers once done', () => {
  const fin = applyTimerStatus(finisher(), '');
  expect(fin.finish_status).toBe(4);
  expect(top(fin, 'done').status).toBeUndefined();
  expect(top(applyTimerStatus(starter(), null), 'done').status).toBe('dnf');
  expect(top(applyTimerStatus(starter(), null), 'live').status).toBeUndefined();
});
