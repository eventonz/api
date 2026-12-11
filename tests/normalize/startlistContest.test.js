/**
 * Start list whose list belongs to one contest (RR 434421, Dec 2026):
 * RaceResult 404s the contest=0 default, so normalizedList must retry with
 * the contest the list definition names instead of giving up with a 502.
 */

const calls = [];
jest.mock('../../src/services/rrpublish/client', () => ({
  PROXY_SERVER: 'eventoapi.com/v1/rrpublish',
  proxyGet: async (rrId, raw) => {
    calls.push(raw);
    if (raw.startsWith('participants/config')) {
      return { status: 200, body: JSON.stringify({
        key: 'k',
        TabConfig: { Lists: [{ Name: '00-Participants|Start list', Mode: '', Contest: '1', Format: 'V' }] },
      }) };
    }
    if (raw.startsWith('participants/list') && /(?:^|&)contest=1(?:&|$)/.test(raw)) {
      return { status: 200, body: JSON.stringify({
        list: { Fields: [] },
        DataFields: ['BIB', 'ID', 'DisplayName'],
        data: [['12', '7', 'Ann Runner']],
      }) };
    }
    return { status: 404, body: 'not found' };
  },
}));

const { normalizedList } = require('../../src/services/rrpublish/normalize');

test('start list falls back to the list\'s own contest when contest 0 is a 404', async () => {
  const res = await normalizedList('434421', { tab: 'participants', lang: 'en' });
  expect(res.status).toBe(200);
  expect(res.body.list.contest).toBe('1');
  expect(res.body.groups.flatMap((g) => g.rows).length).toBe(1);
  // Contest 0 is still tried first, and no key-lag config refetch was needed.
  expect(calls.filter((c) => c.startsWith('participants/list')).length).toBe(2);
});
