const { startOnlyAsPoint } = require('../src/services/splits/startOnlyPoint');

const doc = (timeRows) => ({ version2: { items: [
  { type: 'summary', data: {} },
  { type: 'tabbedtable', tabs: [
    { name: 'Time', rows: [{ style: 'header', data: ['Split', 'Race Time', 'Time of Day'] }, ...timeRows.map((data) => ({ data })) ] },
    { name: 'Pace', rows: [{ style: 'header', data: ['Split', 'Pace'] }, ...timeRows.map((r) => ({ data: [r[0], '-'] })) ] },
  ] },
] } });
const labels = (d, tab) => d.version2.items[1].tabs[tab].rows.slice(1).map((r) => r.data[0]);

describe('startOnlyAsPoint', () => {
  test('start is the only crossing → Started becomes the Start point in every tab', () => {
    const d = startOnlyAsPoint(doc([['Started', '00:00:00', '06:00:48'], ['5 km', '-', '-'], ['Finish', '-', '-']]));
    expect(labels(d, 0)).toEqual(['Start', '5 km', 'Finish']);
    expect(labels(d, 1)).toEqual(['Start', '5 km', 'Finish']);
  });

  test('start with only a time of day gets a zero race time', () => {
    const d = startOnlyAsPoint(doc([['Started', '-', '06:00:48'], ['5 km', '-', '-']]));
    expect(d.version2.items[1].tabs[0].rows[1].data).toEqual(['Start', '00:00:00', '06:00:48']);
  });

  test('estimates on later points do not count as crossings', () => {
    const d = startOnlyAsPoint(doc([['Started', '00:00:00', '06:00:48'], ['5 km', '*italic*00:25:00', '*italic*06:25:48']]));
    expect(labels(d, 0)[0]).toBe('Start');
  });

  test('not started → unchanged', () => {
    const d = startOnlyAsPoint(doc([['Started', '-', '-'], ['5 km', '-', '-']]));
    expect(labels(d, 0)).toEqual(['Started', '5 km']);
  });

  test('past the first point → unchanged', () => {
    const d = startOnlyAsPoint(doc([['Started', '00:00:00', '06:00:48'], ['5 km', '00:21:10', '06:21:58']]));
    expect(labels(d, 0)).toEqual(['Started', '5 km']);
  });

  test('documents without a time table pass through', () => {
    expect(startOnlyAsPoint({ version2: { items: [] } })).toEqual({ version2: { items: [] } });
    expect(startOnlyAsPoint(null)).toBeNull();
  });
});
