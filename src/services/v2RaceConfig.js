const pool = require('../config/database');
const { normaliseUnit, contestUnit } = require('./splits/paceUnits');

/**
 * A raceobj built from the V2 tables (v2.races / v2.contests / v2.splits /
 * v2.legs), shaped exactly like services/raceConfig.js builds one from the
 * platform tables — so the SAME splits pipeline (buildHeader +
 * athleteDetailV2) renders a V2 event that has no platform race behind it.
 *
 * Config is the source of truth in that pipeline, so every configured timing
 * point comes back whether or not the athlete has crossed it. That is what
 * lets the app draw the splits list before the first mat fires.
 */

/** Organisations whose contests use field-based prediction unless the contest says otherwise. */
function fieldPredictionOrgs() {
  return String(process.env.FIELD_PREDICTION_ORGS ?? '1').split(',').map((x) => Number(x.trim())).filter((x) => x > 0);
}

/** RaceResult multi-language labels: "{EN:Finish|DE:Ziel|FR:Arrivée}". */
function rrText(v) {
  const raw = String(v ?? '').trim();
  const m = raw.match(/^\{(.*)\}$/);
  if (!m) return raw;
  const parts = m[1].split('|').map((x) => x.trim());
  const en = parts.find((x) => /^EN:/i.test(x));
  return (en ?? parts[0] ?? '').replace(/^[A-Z]{2}:/i, '').trim();
}

async function v2RaceObj(eventId) {
  const { rows: races } = await pool.query(
    `SELECT r.id, r.name, r.time_zone, r.status, r.live_state
       FROM v2.races r WHERE r.event_id = $1 ORDER BY r.id`,
    [eventId]
  );
  if (!races.length) return null;

  const raceIds = races.map((r) => r.id);
  const [{ rows: contests }, { rows: splits }, { rows: legs }, { rows: ev }] = await Promise.all([
    pool.query(
      `SELECT c.race_id, c.contest_id, c.name, c.distance_km, c.is_tracking, c.await_at_split, c.summary_split_ids,
              c.show_pace, c.show_ranks, c.use_estimates, c.wide_splits, c.pace_unit,
              COALESCE(c.field_prediction, e.organisation_id = ANY($2::bigint[]), false) AS field_prediction
         FROM v2.contests c
         JOIN v2.races r ON r.id = c.race_id
         LEFT JOIN v2.events e ON e.id = r.event_id
        WHERE c.race_id = ANY($1::bigint[]) ORDER BY c.race_id, c.sort_order, c.name`,
      [raceIds, fieldPredictionOrgs()]
    ),
    pool.query(
      `SELECT id, race_id, contest_id, name, sort_order, visible, split_type, is_leg,
              accum_km, percent_course, default_speed, default_speed_kmh, speed_adjust, fixed_elevation,
              send_push, push_type, rr_splitid, short_name
         FROM v2.splits WHERE race_id = ANY($1::bigint[]) ORDER BY race_id, contest_id, sort_order, id`,
      [raceIds]
    ),
    pool.query(
      `SELECT id, race_id, contest_id, label, icon, speed_type, distance_m, sort_order, rr_legid
         FROM v2.legs WHERE race_id = ANY($1::bigint[]) ORDER BY race_id, contest_id, sort_order, id`,
      [raceIds]
    ),
    pool.query('SELECT event_json FROM v2.events WHERE id = $1', [eventId]),
  ]);

  // Finisher extras (CMS Contests › Finisher extras, migration 044). Loaded on
  // their own and allowed to fail, so a deploy that lands before the migration
  // still renders splits — just without certificate/photo/medal/cameras.
  const [{ rows: extras }, { rows: cameras }] = await Promise.all([
    pool.query(
      `SELECT race_id, contest_id, cert_link, photo_link, medal_url
         FROM v2.contests WHERE race_id = ANY($1::bigint[])`,
      [raceIds]
    ).catch(() => ({ rows: [] })),
    pool.query(
      `SELECT lc.id, lc.split_id, lc.yt_video_id, lc.start_time, lc.label, c.race_id, c.contest_id
         FROM v2.live_cameras lc JOIN v2.contests c ON c.id = lc.contest_id
        WHERE lc.race_id = ANY($1::bigint[]) ORDER BY lc.split_id, lc.id`,
      [raceIds]
    ).catch(() => ({ rows: [] })),
  ]);

  const eventUnits = ev[0]?.event_json?.units || 'km';
  const events = contests.map((c) => {
    const key = String(c.contest_id);
    const extra = extras.find((x) => String(x.race_id) === String(c.race_id) && String(x.contest_id) === key) || {};
    const mine = splits.filter((s) => String(s.race_id) === String(c.race_id)
                                   && String(s.contest_id) === key && !s.is_leg);
    return {
      id: key,
      contest_id: key,
      event_descr: rrText(c.name),
      distance: c.distance_km == null ? null : Number(c.distance_km),
      // CMS Contests page: the ≤5 timing points the app shows first (v2.splits ids).
      summary_split_ids: (c.summary_split_ids || []).map(Number),
      splits: mine.map((s) => ({
        id: Number(s.id),
        rr_splitid: s.rr_splitid != null && Number(s.rr_splitid) > 0 ? Number(s.rr_splitid) : 0,
        name: rrText(s.name),
        // CMS 'Short' label for tight spots (checkpoint strip marker); null = use name.
        short_name: s.short_name || null,
        order: s.sort_order,
        type: s.split_type,
        // NUMERIC 1/0 — athleteDetailV2 does a strict `visible !== 1`.
        visible: s.visible === false ? 0 : 1,
        // CMS Contests page saves default_speed_kmh; default_speed is the v1 column.
        default_spd: s.default_speed_kmh != null && Number(s.default_speed_kmh) > 0
          ? Number(s.default_speed_kmh)
          : (s.default_speed != null && Number(s.default_speed) > 0 ? Number(s.default_speed) : null),
        push: s.send_push === true,
        percent_course: s.percent_course == null ? null : Number(s.percent_course),
        push_type: s.push_type,
        split_type: s.split_type,
        speed_adjust: s.speed_adjust,
        split_distance: s.accum_km == null ? null : Number(s.accum_km),
        fixed_elevation: s.fixed_elevation == null ? null : Number(s.fixed_elevation),
      })),
      legs: legs.filter((l) => String(l.race_id) === String(c.race_id) && String(l.contest_id) === key)
        .map((l) => ({ id: Number(l.id), rr_splitid: l.rr_legid ?? 0, label: rrText(l.label),
                       icon: l.icon,
                       // 'none' = time only (Shooting): kept as-is so the legs table shows no pace.
                       speed_type: l.speed_type === 'none' ? 'none' : (normaliseUnit(l.speed_type) || contestUnit(c.pace_unit, eventUnits)),
                       distance: l.distance_m == null ? null : Number(l.distance_m) / 1000 })),
      // split_id = v2.splits.id — athleteDetailV2 matches cameras on the split id.
      live_cameras: cameras
        .filter((cam) => String(cam.race_id) === String(c.race_id) && String(cam.contest_id) === key)
        .map((cam) => ({ id: Number(cam.id), split_id: Number(cam.split_id), yt_video_id: cam.yt_video_id,
                         start_time: cam.start_time || '', label: cam.label || '' })),
      // '' not null — same shape as services/raceConfig.js (CF reads these raw).
      medal: extra.medal_url || '', photo_link: extra.photo_link || '', cert_link: extra.cert_link || '',
      use_net_times: false, use_estimates: c.use_estimates !== false,
      await_at_next_split: c.await_at_split === true,
      is_tracking: c.is_tracking === true,
      // Field-based prediction (migration 055): explicit per contest, else on
      // for the organisations in FIELD_PREDICTION_ORGS (Epic Series by default).
      field_prediction: c.field_prediction === true,
      use_tracking_path: key,
      showRank: c.show_ranks !== false, showPace: c.show_pace !== false,
      contest_type: null,
      // CMS Contests page: wide = stacked rows for long timing-point names;
      // pace_unit = how pace/speed is shown (auto → event distance units).
      display_settings: { type: 'tabbed_table', wide: c.wide_splits === true, show_pace: c.show_pace !== false, show_ranks: c.show_ranks !== false,
                          show_elevation: false, elevation_type: 'altitude', linked_map: '',
                          use_estimates: c.use_estimates !== false, use_net: false, leg_display: 'plain',
                          pace_unit: contestUnit(c.pace_unit, eventUnits) },
    };
  });

  const race = races[0];
  return {
    r_id: race.id,
    timezone: race.time_zone || ev[0]?.event_json?.timeZone || 'UTC',
    islive: String(race.status || '').toLowerCase() === 'live',
    live_state: race.live_state || '',
    use_redis: false,
    israceresult: false,
    results_table: null,
    timing: { script: 'v2' },
    events,
  };
}

/**
 * Lay a V2 event's finisher extras (certificate / photo / medal / cameras, set
 * on the CMS Contests page) over a PLATFORM raceobj, in place. Used when
 * /v2/splits falls through to the bridged v1 race — after the live cache has
 * expired post-race — so the V2 settings still show. Contests match on RR
 * contest id; cameras are re-keyed from v2.splits ids to the platform split
 * ids via rr_splitid. Only fields set in V2 override; the rest stay as is.
 * `raceobj` must be a fresh copy (raceconfigByRaceId parses one per call).
 */
function overlayV2Extras(raceobj, v2obj) {
  if (!raceobj?.events?.length || !v2obj?.events?.length) return raceobj;
  for (const ev of raceobj.events) {
    const v2 = v2obj.events.find((x) => String(x.contest_id) === String(ev.contest_id));
    if (!v2) continue;
    if (v2.medal) ev.medal = v2.medal;
    if (v2.cert_link) ev.cert_link = v2.cert_link;
    if (v2.photo_link) ev.photo_link = v2.photo_link;
    if (v2.live_cameras?.length) {
      const cams = [];
      for (const cam of v2.live_cameras) {
        const v2split = (v2.splits || []).find((sp) => Number(sp.id) === Number(cam.split_id));
        const rr = Number(v2split?.rr_splitid) || 0;
        const target = rr ? (ev.splits || []).find((sp) => Number(sp.rr_splitid) === rr) : null;
        if (target) cams.push({ ...cam, split_id: target.id });
      }
      if (cams.length) ev.live_cameras = cams;
    }
  }
  return raceobj;
}

module.exports = { v2RaceObj, rrText, overlayV2Extras };
