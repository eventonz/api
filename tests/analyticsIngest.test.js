/**
 * POST /v2/analytics — the Android app (≤ 100.0.22) sends app_id inside
 * `device` and its whole unsent backlog as one batch; both must be accepted.
 * Redis + Postgres mocked.
 */
const mockRedis = { llen: jest.fn(async () => 0), rpush: jest.fn(async () => 1) };
jest.mock('../src/config/redis', () => mockRedis);
jest.mock('../src/config/database', () => ({ query: jest.fn(async () => ({ rows: [] })) }));

const Fastify = require('fastify');

async function build() {
  const app = Fastify();
  await app.register(require('../src/routes/v1/analytics'), { prefix: '/v2/analytics' });
  return app;
}
const events = (n) => Array.from({ length: n }, () => ({ name: 'app_open', ts: new Date().toISOString() }));
const pushed = () => mockRedis.rpush.mock.calls.flatMap((c) => c.slice(1)).map((s) => JSON.parse(s));

beforeEach(() => { mockRedis.llen.mockClear(); mockRedis.rpush.mockClear(); });

test('iOS shape: app_id at the top level', async () => {
  const app = await build();
  const res = await app.inject({ method: 'POST', url: '/v2/analytics', payload: {
    app_id: 33, device: { id: 'device-ios-1', platform: 'ios', app_version: '100.0.22' }, events: events(2),
  } });
  expect(res.statusCode).toBe(202);
  expect(res.json()).toEqual({ queued: 2 });
  expect(pushed().every((r) => r.app_id === 33 && r.platform === 'ios')).toBe(true);
});

test('Android shape: app_id inside device is accepted and stored', async () => {
  const app = await build();
  const res = await app.inject({ method: 'POST', url: '/v2/analytics', payload: {
    device: { id: 'device-android-1', platform: 'android', app_version: '100.0.22', app_id: 33 }, events: events(3),
  } });
  expect(res.statusCode).toBe(202);
  expect(res.json()).toEqual({ queued: 3 });
  const rows = pushed();
  expect(rows).toHaveLength(3);
  expect(rows.every((r) => r.app_id === 33 && r.platform === 'android' && r.device_id === 'device-android-1')).toBe(true);
});

test('no app_id anywhere is still rejected', async () => {
  const app = await build();
  const res = await app.inject({ method: 'POST', url: '/v2/analytics', payload: {
    device: { id: 'device-android-1', platform: 'android' }, events: events(1),
  } });
  expect(res.statusCode).toBe(400);
  expect(mockRedis.rpush).not.toHaveBeenCalled();
});

test('a backlog larger than the old 500 cap is accepted, queued in chunks', async () => {
  const app = await build();
  const res = await app.inject({ method: 'POST', url: '/v2/analytics', payload: {
    device: { id: 'device-android-2', platform: 'android', app_id: 33 }, events: events(2500),
  } });
  expect(res.statusCode).toBe(202);
  expect(res.json()).toEqual({ queued: 2500 });
  expect(mockRedis.rpush).toHaveBeenCalledTimes(3);
  expect(pushed()).toHaveLength(2500);
});

describe('GET summary — android_unmeasured', () => {
  const db = require('../src/config/database');
  beforeEach(() => {
    db.query.mockReset();
    db.query.mockImplementation(async (sql) => {
      if (/v2\.device_tokens/.test(sql)) return { rows: [{ devices: 1602, installs: 1516 }] };
      if (/COUNT\(DISTINCT device_id\)/.test(sql)) return { rows: [{ devices: '4609' }] };
      if (/AS sessions/.test(sql)) return { rows: [{ sessions: '17255' }] };
      return { rows: [] };
    });
  });

  test('app scope reports Android phones missing from the usage log', async () => {
    const app = await build();
    const res = await app.inject({ method: 'GET', url: '/v2/analytics/summary?app_id=33&days=30' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ unique_devices: 4609, android_unmeasured: { devices: 1602, installs: 1516 } });
    const call = db.query.mock.calls.find(([sql]) => /v2\.device_tokens/.test(sql));
    expect(call[1]).toEqual([33, '30 days']);
  });

  test('event scope does not estimate (push registration is per app)', async () => {
    const app = await build();
    const res = await app.inject({ method: 'GET', url: '/v2/analytics/summary?app_id=33&event_id=some-event' });
    expect(res.json().android_unmeasured).toBeNull();
    expect(db.query.mock.calls.some(([sql]) => /v2\.device_tokens/.test(sql))).toBe(false);
  });

  test('a failing estimate never breaks the summary', async () => {
    db.query.mockImplementation(async (sql) => {
      if (/v2\.device_tokens/.test(sql)) throw new Error('no table');
      return { rows: [] };
    });
    const app = await build();
    const res = await app.inject({ method: 'GET', url: '/v2/analytics/summary?app_id=33' });
    expect(res.statusCode).toBe(200);
    expect(res.json().android_unmeasured).toBeNull();
  });
});
