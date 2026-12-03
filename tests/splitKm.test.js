/**
 * The Time tab carries each timing point's course distance (v2.splits.accum_km)
 * so apps stop parsing "10K" out of the name — MK Winter Half's "9 Miles" /
 * "13.1M" points left the followed-row bar at 0 (3 Dec 2026).
 */
jest.mock('../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../src/config/redis', () => ({ get: jest.fn(), scan: jest.fn() }));
const athleteDetailV2 = require('../src/services/splits/athleteDetailV2');
const { buildHeader } = require('../src/services/splits/buildHeader');

test('Time rows carry km when the point has a distance; none when it is unknown', () => {
  const evt = { contest_id: '1', event_descr: 'Half Marathon', distance: 21.08, splits: [] };
  const livetiming = {
    contest_id: '1', contest_name: 'Half Marathon', contest_distance: 21.08, finish_status: 3,
    result: '', showPace: true, showRank: true, legs: [],
    splits: [
      { id: 1, name: 'Start',   visible: 1, split_distance: 0,     RaceTime: '00:00:00', tod: '08:25:00' },
      { id: 2, name: '9 Miles', visible: 1, split_distance: 14.65, RaceTime: '00:18:47', tod: '08:43:48' },
      { id: 3, name: '13.1M',   visible: 1, split_distance: 21.08, RaceTime: '', tod: '' },
    ],
  };
  const raceobj = { timezone: 'Europe/London', events: [evt] };
  const header = buildHeader(livetiming, raceobj, { bib: '23', athleteId: '23', contest: '1' });
  const items = athleteDetailV2.build(livetiming, raceobj, {}, header).version2.items;
  const table = items.find((i) => i.type === 'tabbedtable' || i.type === 'tabbedtablewide');
  const rows = table.tabs.find((t) => t.name === 'Time').rows.filter((r) => r.style !== 'header');
  expect(rows.map((r) => [r.data[0], r.km])).toEqual([['Start', undefined], ['9 Miles', 14.65], ['13.1M', 21.08]]);
});

test('Time rows carry the point type, so "Run1 Finish" (a checkpoint) is not read as the finish', () => {
  const evt = { contest_id: '1', event_descr: 'Samla 200', distance: 202, splits: [] };
  const livetiming = {
    contest_id: '1', contest_name: 'Samla 200', contest_distance: 202, finish_status: 3,
    result: '', showPace: true, showRank: true, legs: [],
    splits: [
      { id: 1, name: 'Start Check', visible: 1, split_type: 'start',      split_distance: 0,    RaceTime: '00:00:04', tod: '09:00:09' },
      { id: 2, name: 'Run1 Finish', visible: 1, split_type: 'checkpoint', split_distance: 52.2, RaceTime: '06:43:37', tod: '15:43:42' },
      { id: 3, name: 'Finish',      visible: 1, split_type: 'finish',     split_distance: 202,  RaceTime: '', tod: '' },
      { id: 4, name: 'Old feed',    visible: 1,                           split_distance: 0,    RaceTime: '', tod: '' },
    ],
  };
  const raceobj = { timezone: 'Asia/Qatar', events: [evt] };
  const header = buildHeader(livetiming, raceobj, { bib: '162', athleteId: '162', contest: '1' });
  const items = athleteDetailV2.build(livetiming, raceobj, {}, header).version2.items;
  const table = items.find((i) => i.type === 'tabbedtable' || i.type === 'tabbedtablewide');
  const rows = table.tabs.find((t) => t.name === 'Time').rows.filter((r) => r.style !== 'header');
  expect(rows.map((r) => [r.data[0], r.type])).toEqual([
    ['Start Check', 'start'], ['Run1 Finish', 'checkpoint'], ['Finish', 'finish'], ['Old feed', undefined],
  ]);
});
