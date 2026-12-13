/**
 * First-party product analytics ingest (migration 005).
 *
 * POST /v1/analytics
 *   Body: {
 *     app_id: 901,
 *     device: { id, platform, app_version, os_version },
 *     events: [ { name, ts, event_id?, key?, props? }, ... ]   // ≤ 20,000
 *   }
 *   app_id is also accepted inside `device` — the Android app (up to
 *   100.0.22) sends it there, and its unsent backlog arrives as one large
 *   batch, hence the high cap and body limit.
 *   The app batches (foreground flush / 30s while active); this route only
 *   validates and buffers into the Redis list `analytics_queue` — the PG write
 *   happens in analyticsWorker. Race-weekend load never touches Postgres from
 *   the request path. Falls back to a direct insert if Redis is down.
 *
 * GET /v1/analytics/summary?app_id=&event_id=&days=30
 *   Reads the analytics_daily rollup, the raw log for period uniques and
 *   sessions, and (app scope) `android_unmeasured` {devices, installs}: Android
 *   phones known from push registration but missing from the usage log.
 *
 * Auth: standard bearer scope (the app already holds eventoApiToken).
 * Privacy: device ids are app-generated anonymous UUIDs; no PII arrives here.
 */

const pool  = require('../../config/database');
const redis = require('../../config/redis');

const QUEUE_KEY   = 'analytics_queue';
const MAX_EVENTS  = 20_000;
const BODY_LIMIT  = 8 * 1024 * 1024;
const PUSH_CHUNK  = 1000;
const NAME_RE     = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_QUEUE   = 500_000; // backstop against a runaway client

const EVENT_SCHEMA = {
  type: 'object',
  required: ['device', 'events'],
  properties: {
    app_id: { type: 'integer' },
    device: {
      type: 'object',
      required: ['id'],
      properties: {
        id:          { type: 'string', minLength: 8, maxLength: 64 },
        platform:    { type: 'string', maxLength: 10 },
        app_version: { type: 'string', maxLength: 20 },
        os_version:  { type: 'string', maxLength: 20 },
        app_id:      { type: 'integer' },
      },
    },
    events: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_EVENTS,
      items: {
        type: 'object',
        required: ['name', 'ts'],
        properties: {
          name:     { type: 'string', maxLength: 40 },
          ts:       { type: 'string', maxLength: 40 },  // ISO8601
          event_id: { type: 'string', maxLength: 100 },
          key:      { type: 'string', maxLength: 150 },
          props:    { type: 'object' },
        },
      },
    },
  },
};

/** The app id: top level (iOS, web) or inside `device` (Android ≤ 100.0.22). */
function appIdOf(body) {
  const id = body.app_id ?? body.device?.app_id;
  return Number.isInteger(id) ? id : null;
}

function cleanRows(body) {
  const { device, events } = body;
  const app_id = appIdOf(body);
  const rows = [];
  for (const e of events) {
    if (!NAME_RE.test(e.name)) continue;
    const ts = new Date(e.ts);
    if (Number.isNaN(ts.getTime())) continue;
    // Clamp clock skew: no future events, nothing older than 30 days.
    const now = Date.now();
    if (ts.getTime() > now + 5 * 60_000 || ts.getTime() < now - 30 * 86400_000) continue;
    let props = e.props ?? {};
    if (JSON.stringify(props).length > 1024) props = {};
    rows.push({
      ts: ts.toISOString(),
      device_id: device.id,
      app_id,
      event_id: e.event_id || null,
      name: e.name,
      key: e.key || null,
      props,
      platform: device.platform || null,
      app_version: device.app_version || null,
      os_version: device.os_version || null,
    });
  }
  return rows;
}

async function insertDirect(rows) {
  const cols = ['ts', 'device_id', 'app_id', 'event_id', 'name', 'key', 'props', 'platform', 'app_version', 'os_version'];
  const values = [];
  const params = [];
  rows.forEach((r, i) => {
    values.push(`(${cols.map((_, j) => `$${i * cols.length + j + 1}`).join(',')})`);
    params.push(r.ts, r.device_id, r.app_id, r.event_id, r.name, r.key, JSON.stringify(r.props), r.platform, r.app_version, r.os_version);
  });
  await pool.query(
    `INSERT INTO analytics_events (${cols.map((c) => `"${c}"`).join(',')}) VALUES ${values.join(',')}`,
    params
  );
}

async function analyticsRoutes(app) {
  app.post('/', { schema: { body: EVENT_SCHEMA }, bodyLimit: BODY_LIMIT }, async (request, reply) => {
    if (appIdOf(request.body) === null) return reply.code(400).send({ error: 'app_id required' });
    const rows = cleanRows(request.body);
    if (!rows.length) return reply.code(202).send({ queued: 0 });

    try {
      const depth = await redis.llen(QUEUE_KEY);
      if (depth > MAX_QUEUE) return reply.code(202).send({ queued: 0, dropped: rows.length });
      for (let i = 0; i < rows.length; i += PUSH_CHUNK) {
        await redis.rpush(QUEUE_KEY, ...rows.slice(i, i + PUSH_CHUNK).map((r) => JSON.stringify(r)));
      }
    } catch {
      // Redis down — analytics must never 500 the app; write through.
      try { await insertDirect(rows); } catch { return reply.code(202).send({ queued: 0 }); }
    }
    return reply.code(202).send({ queued: rows.length });
  });

  app.get('/summary', async (request, reply) => {
    const appId = Number(request.query.app_id);
    const eventId = String(request.query.event_id || '');
    const days = Math.min(Math.max(Number(request.query.days) || 30, 1), 400);
    if (!Number.isFinite(appId)) return reply.code(400).send({ error: 'app_id required' });

    const params = [appId, `${days} days`];
    let where = 'app_id = $1 AND day > now()::date - $2::interval';
    if (eventId) { params.push(eventId); where += ` AND event_id = $${params.length}`; }

    const { rows } = await pool.query(
      `SELECT name, key, SUM(count)::bigint AS count, MAX(devices)::bigint AS peak_day_devices,
              SUM(devices)::bigint AS device_days
       FROM analytics_daily WHERE ${where}
       GROUP BY name, key ORDER BY count DESC LIMIT 200`,
      params
    );
    const { rows: byDay } = await pool.query(
      `SELECT day::text, SUM(count) FILTER (WHERE name = 'app_open')::bigint AS opens,
              MAX(devices) FILTER (WHERE name = 'app_open')::bigint AS devices
       FROM analytics_daily WHERE ${where}
       GROUP BY day ORDER BY day`,
      params
    );

    // Which events carry the app — rollup-only, app scope.
    const { rows: byEvent } = eventId
      ? { rows: [] }
      : await pool.query(
          `SELECT event_id,
                  SUM(count) FILTER (WHERE name = 'event_open')::bigint AS opens,
                  SUM(count) FILTER (WHERE name = 'page_view')::bigint  AS page_views,
                  MAX(devices)::bigint AS peak_day_devices
           FROM analytics_daily WHERE ${where} AND event_id <> ''
           GROUP BY event_id ORDER BY page_views DESC NULLS LAST LIMIT 50`,
          params
        );

    // True period uniques come from the raw log — daily uniques don't sum.
    // One indexed scan over the window; fine at current volume.
    const rawParams = [appId, `${days} days`];
    let rawWhere = 'app_id = $1 AND ts > now() - $2::interval';
    if (eventId) { rawParams.push(eventId); rawWhere += ` AND event_id = $${rawParams.length}`; }
    const { rows: uniq } = await pool.query(
      `SELECT COUNT(DISTINCT device_id)::bigint AS devices FROM analytics_events WHERE ${rawWhere}`,
      rawParams
    );

    // Sessions are derived, not tracked: a device's burst of events with no
    // 30-minute gap is one session (the industry-standard rule).
    const { rows: sess } = await pool.query(
      `SELECT COUNT(*)::bigint AS sessions FROM (
         SELECT ts - LAG(ts) OVER (PARTITION BY device_id ORDER BY ts) AS gap
         FROM analytics_events WHERE ${rawWhere}
       ) g WHERE gap IS NULL OR gap > interval '30 minutes'`,
      rawParams
    );

    // Android phones the usage log cannot see. Builds up to 100.0.22 had
    // every usage batch refused, but they did register for push — so count
    // Android devices active in the window (registered or last seen) that
    // never appear in the usage log. An estimate and a floor: phones that
    // declined notifications are in neither place. App scope only.
    let android = null;
    if (!eventId) {
      try {
        const { rows: est } = await pool.query(
          `WITH measured AS (
             SELECT DISTINCT device_id FROM analytics_events
             WHERE app_id = $1 AND ts > now() - $2::interval
               AND platform = 'android' AND app_version IS NOT NULL
           )
           SELECT COUNT(DISTINCT t.device_id)::int AS devices,
                  COUNT(DISTINCT t.device_id) FILTER (WHERE t.created_at > now() - $2::interval)::int AS installs
           FROM v2.device_tokens t
           WHERE t.app_id = $1 AND t.platform = 'android'
             AND GREATEST(t.created_at, COALESCE(t.last_seen_at, t.created_at)) > now() - $2::interval
             AND NOT EXISTS (SELECT 1 FROM measured m WHERE m.device_id = t.device_id)`,
          [appId, `${days} days`]
        );
        android = { devices: Number(est[0]?.devices ?? 0), installs: Number(est[0]?.installs ?? 0) };
      } catch { android = null; }
    }

    return {
      app_id: appId, event_id: eventId || null, days,
      unique_devices: Number(uniq[0]?.devices ?? 0),
      sessions: Number(sess[0]?.sessions ?? 0),
      android_unmeasured: android,
      totals: rows, by_day: byDay, by_event: byEvent,
    };
  });
}

module.exports = analyticsRoutes;
module.exports.appIdOf = appIdOf;
module.exports.cleanRows = cleanRows;
