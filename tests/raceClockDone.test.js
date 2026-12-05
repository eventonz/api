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

const { freezeDnfClock } = require('../src/services/splits/athleteDetailV2');

test('dnf: last crossed row loses its time of day so old apps freeze the clock', () => {
  const rows = [
    { style: 'header', data: ['Split', 'Race Time', 'Time of Day'] },
    { data: ['CP9', '11:08:17', '20:08:22'] },
    { data: ['CP10', '11:22:17', '20:22:22'] },
    { data: ['CP11', '-', '-'] },
    { data: ['Finish', '*italic*30:00:00', '*italic*-'] },
  ];
  const items = (status) => [
    { type: 'summary', data: { top: { status } } },
    { type: 'tabbedtable', tabs: [{ name: 'Time', rows: rows.map((r) => ({ ...r, data: [...r.data] })) }] },
  ];
  const dnf = items('dnf'); freezeDnfClock(dnf);
  expect(dnf[1].tabs[0].rows.map((r) => r.data[2])).toEqual(['Time of Day', '20:08:22', '-', '-', '*italic*-']);
  const live = items(undefined); freezeDnfClock(live);
  expect(live[1].tabs[0].rows[2].data[2]).toBe('20:22:22');
});
