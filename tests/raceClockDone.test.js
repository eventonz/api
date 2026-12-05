/**
 * Once a v2 race is done, athletes who never finished stopped somewhere on
 * course — the app's race clock must not keep ticking for them (Samla 200,
 * 6 Dec 2026: "ON COURSE 38:47:59" two days after the race).
 */
const { buildHeader } = require('../src/services/splits/buildHeader');

const started = () => ({
  finish_status: '3', contest_id: '1',
  splits: [{ id: 1, RaceTime: '11:22:17', tod: '20:22:00', anchor_at: new Date(Date.now() - 3600e3).toISOString() }],
});
const live = (raceobj) =>
  buildHeader(started(), raceobj, { bib: '162', athleteId: '162', contest: '1' })
    .results.version2.items[0].data.top.live;

test('clock ticks while the race is live', () => {
  expect(live({ events: [], timezone: 'UTC', live_state: 'live' }).ticking).toBe(true);
});

test('clock stops for non-finishers once the race is done', () => {
  expect(live({ events: [], timezone: 'UTC', live_state: 'done' }).ticking).toBe(false);
});

test('v1 race objects (no live_state) are unchanged', () => {
  expect(live({ events: [], timezone: 'UTC' }).ticking).toBe(true);
});

const top = (raceobj, finish_status = '3') =>
  buildHeader({ ...started(), finish_status }, raceobj, { bib: '162', athleteId: '162', contest: '1' })
    .results.version2.items[0].data.top;

test('started non-finishers of a done race are marked dnf', () => {
  expect(top({ events: [], timezone: 'UTC', live_state: 'done' }).status).toBe('dnf');
});

test('no dnf while live, or for finishers', () => {
  expect(top({ events: [], timezone: 'UTC', live_state: 'live' }).status).toBeUndefined();
  expect(top({ events: [], timezone: 'UTC', live_state: 'done' }, '4').status).toBeUndefined();
});
