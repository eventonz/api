const pool = require('../../config/database');
const { buildSplits } = require('../../services/splits');
const { platformRacesForEvent } = require('../../services/v2bridge');
const { v2RaceObj } = require('../../services/v2RaceConfig');
const { buildHeader } = require('../../services/splits/buildHeader');
const athleteDetailV2 = require('../../services/splits/athleteDetailV2');
const v2rr = require('../../services/splits/v2rr');
const { applyTimerStatus } = require('../../services/splits/timerStatus');
const { startOnlyAsPoint } = require('../../services/splits/startOnlyPoint');
const v2racetec = require('../../services/splits/v2racetec');
const v2sportsplits = require('../../services/splits/v2sportsplits');
const sportsplits = require('../../services/sportsplits');

/**
 * GET /v2/splits/:event_id?id=&contest=&bib=
 *
 * Live athlete detail for a V2 (block-based) event — the same `version2`
 * page document /v1/splits/race/{race_id} returns, so the app's LiveAthlete
 * mapper and every athlete-page block work unchanged.
 *
 * V2 events don't carry timing data themselves: each v2.races row bridges to
 * the platform race that does (v2.races.v1_race_id, or the public.races row
 * sharing its rr_raceid — the RR webhook / Redis pull pipeline is keyed on
 * that). The app sends `contest` = the v2.races id it knows the athlete by;
 * that is swapped for the athlete's real RR contest (v2.athletes.contest) so
 * the transformer resolves splits config for the right stage.
 */
/**
 * Finish-camera links for the V2 apps: youtube.com/live/{id}?t= instead of
 * youtu.be/{id}?t=. iOS 100.0.7 and earlier play youtu.be links in an in-app
 * player that YouTube rejects (wrong page origin), but open a /live/ link in
 * the YouTube app at the same second. /v1 (Flutter) keeps youtu.be.
 */
function appVideoLinks(doc) {
  for (const item of doc?.version2?.items || []) {
    if (item?.type !== 'videos' || !Array.isArray(item.data)) continue;
    for (const v of item.data) {
      const m = String(v?.url || '').match(/^https:\/\/youtu\.be\/([\w-]+)(?:\?t=(\d+))?/);
      if (m) v.url = `https://www.youtube.com/live/${m[1]}${m[2] ? `?t=${m[2]}` : ''}`;
    }
  }
  return doc;
}

async function v2SplitsRoutes(app) {
  // Scoped to this plugin: only /v2/splits responses are rewritten.
  app.addHook('preSerialization', async (_request, _reply, payload) => appVideoLinks(payload));
  app.get('/:event_id', {
    schema: {
      params: { type: 'object', properties: { event_id: { type: 'string' } }, required: ['event_id'] },
      querystring: { type: 'object', properties: {
        id: { type: 'string' }, bib: { type: 'string' }, contest: { type: 'string' },
      } },
    },
  }, async (request, reply) => {
    const { event_id } = request.params;
    const q = request.query || {};
    const athleteId = (q.id || '').trim();
    let bib = (q.bib || '').trim();
    const contestParam = (q.contest || '').trim();

    const races = await platformRacesForEvent(event_id);
    if (!races.length) return reply.code(404).send({ error: 'Event not found' });

    // `contest` naming a v2 race narrows to it; otherwise it's already an RR contest.
    const byRace = races.find((r) => String(r.id) === contestParam);
    const candidates = byRace ? [byRace] : races;
    let contest = byRace ? '' : contestParam;

    // The V2 apps send only id + contest: take the race number from the
    // startlist so {{RaceNo}} / {bib} in the finisher links (and the rr_results
    // / RaceTec lookups) get the bib, not the RR athlete id. CF's id fallback
    // stays for athletes the startlist doesn't know.
    if (!bib && athleteId) {
      const { rows } = await pool.query(
        `SELECT raceno::text AS raceno FROM v2.athletes
          WHERE race_id = ANY($1::int[]) AND athlete_id = $2
          ORDER BY updated_at DESC NULLS LAST, id DESC LIMIT 1`,
        [candidates.map((r) => Number(r.id)), athleteId]
      ).catch(() => ({ rows: [] }));
      bib = String(rows[0]?.raceno || '').trim();
    }
    if (!bib) bib = athleteId;

    // --- Sportsplits stage races (W2W): the team's LIVE stage is fetched from
    // Sportsplits here on the server and merged with pushed crossings
    // (services/splits/v2sportsplits.js). The CMS sets which stage is live.
    for (const race of candidates) {
      const built = await buildFromSportsplits({ v2RaceId: race.id, event_id, athleteId, bib, log: request.log });
      if (built) return reply.code(200).send(built);
    }

    // --- RaceTec races: the athlete's splits are fetched live from RaceTec
    // here on the server (services/splits/v2racetec.js), never from Redis and
    // never by the app. Falls through to the Redis/config paths on a miss so
    // pushed crossings still show if RaceTec is unreachable.
    for (const race of candidates) {
      const built = await buildFromRaceTec({ v2RaceId: race.id, event_id, athleteId, bib, contest: contest || contestParam, log: request.log });
      if (built) return reply.code(200).send(built);
    }

    // --- V2-native path: the race's own redis_splits cache (written by the
    // provisioned-feed pull, keyed on the v2 race id). Takes precedence over
    // the platform-race bridge; a miss falls through untouched. ---
    if (athleteId) {
      for (const race of candidates) {
        const built = await buildFromV2Redis({
          v2RaceId: race.id, event_id, athleteId, bib, contest: contest || contestParam,
        });
        if (built) return reply.code(200).send(built);
      }
    }

    let v2Extras;  // the V2 event's finisher extras, loaded once if a bridge is tried
    for (const race of candidates) {
      if (!race.platform_race_id) continue;
      if (v2Extras === undefined) v2Extras = await v2RaceObj(event_id).catch(() => null);
      if (!contest && athleteId) {
        const { rows } = await pool.query(
          `SELECT contest FROM v2.athletes WHERE race_id = $1 AND athlete_id = $2
            ORDER BY (raceno::text = $3) DESC, updated_at DESC NULLS LAST, id DESC LIMIT 1`,
          [race.id, athleteId, String(bib || '')]
        );
        contest = String(rows[0]?.contest ?? '').trim();
      }
      const { status, body } = await buildSplits({
        raceId: Number(race.platform_race_id), bib, athleteId, contest, overlay: v2Extras,
      });
      if (status === 200) return reply.code(200).send(body);
    }
    // No platform race behind this event — render from the V2 config itself,
    // so the contest and every configured timing point still come back (with
    // whatever times the athlete has). Same document, same builders.
    const built = await buildFromV2Config({ event_id, athleteId, bib, contest: contest || contestParam });
    if (built) return reply.code(200).send(built);
    return reply.code(404).send({ error: 'No timing data for this event' });
  });
}

/**
 * Sportsplits: the team's live stage (CMS "Live stage", the e-bike one for an
 * e-bike team) from Sportsplits + pushed crossings. null when the race isn't
 * Sportsplits, no stage is set, or the team is unknown — the caller falls through.
 */
async function buildFromSportsplits({ v2RaceId, event_id, athleteId, bib, log }) {
  const race = await sportsplits.sportsplitsRace(v2RaceId);
  if (!race) return null;
  const team = await sportsplits.findTeam(v2RaceId, athleteId, bib);
  if (!team) return null;
  const { live: liveStage, ebike } = sportsplits.stagesFor(race, team.contest);
  if (!liveStage) return null;
  const raceobj = await v2RaceObj(event_id).catch(() => null);
  // Team not entered in the live stage (Elite-only Prologue) → show its next stage.
  const live = ebike ? liveStage : await sportsplits.stageForTeam(race, team, liveStage, raceobj);
  let result = null;
  try {
    result = await v2sportsplits.transform({ race, team, stage: live, raceobj, fetchTeam: sportsplits.fetchTeamResult });
  } catch (err) {
    log?.warn({ err, v2RaceId, team: team.raceno }, 'sportsplits team splits failed');
    return null;
  }
  if (!result) return null;
  const rObj = raceobj || { events: [], timezone: 'UTC' };
  const evt = (rObj.events || []).find((e) => String(e.contest_id) === String(live));
  const header = buildHeader(result.livetiming, rObj, { bib: team.raceno, athleteId: team.athlete_id, contest: live });
  return withSummarySplits(athleteDetailV2.build(result.livetiming, rObj, evt?.display_settings || {}, header), evt);
}

/**
 * RaceTec: ask RaceTec for the athlete (by bib + contest) and render the same
 * document. null when the race isn't RaceTec, nothing is known, or RaceTec
 * fails (logged) — the caller falls through.
 */
async function buildFromRaceTec({ v2RaceId, event_id, athleteId, bib, contest, log }) {
  const { rows } = await pool.query(
    `SELECT id, timer_platform, racetec_baseurl, racetec_apikey FROM v2.races WHERE id = $1 AND timer_platform = 'racetec'`,
    [v2RaceId]
  ).catch(() => ({ rows: [] }));
  const race = rows[0];
  if (!race || !race.racetec_apikey) return null;

  const raceobj = await v2RaceObj(event_id).catch(() => null);
  // RaceTec identity is the bib; the app may only know the athlete id (= bib
  // for RaceTec loads, but resolve through v2.athletes to be safe).
  let raceNo = String(bib || '').trim();
  let contestId = String(contest || '').trim();
  const known = (raceobj?.events || []).some((e) => String(e.contest_id) === contestId);
  if (!known) contestId = '';
  if ((!raceNo || !contestId) && (athleteId || raceNo)) {
    const { rows: a } = await pool.query(
      `SELECT raceno, contest::text AS contest FROM v2.athletes WHERE race_id = $1 AND (athlete_id = $2 OR raceno = $3)
        ORDER BY (athlete_id = $2) DESC, updated_at DESC NULLS LAST, id DESC LIMIT 1`,
      [v2RaceId, String(athleteId || ''), raceNo]
    ).catch(() => ({ rows: [] }));
    if (a[0]) { raceNo = raceNo || String(a[0].raceno || ''); contestId = contestId || String(a[0].contest || ''); }
  }
  if (!raceNo || !contestId) return null;

  let result = null;
  try {
    result = await v2racetec.transform({ race, bib: raceNo, raceobj, contest: contestId, athleteId });
  } catch (err) {
    log?.warn({ err, v2RaceId, raceNo }, 'racetec athletesplits failed');
    return null;
  }
  if (!result) return null;
  const rObj = raceobj || { events: [], timezone: 'UTC' };
  const evt = (rObj.events || []).find((e) => String(e.contest_id) === String(result.livetiming.contest_id));
  const header = buildHeader(result.livetiming, rObj, { bib: raceNo, athleteId, contest: contestId });
  return withSummarySplits(athleteDetailV2.build(result.livetiming, rObj, evt?.display_settings || {}, header), evt);
}

/**
 * The timer's status for an athlete (v2.athletes.timer_status: dnf | dsq |
 * dns, mirrored from RaceResult by the worker). '' when regular, unknown, or
 * the column isn't there yet.
 */
async function timerStatusFor({ v2RaceId = null, eventId = null, athleteId, bib }) {
  if (!(v2RaceId || eventId) || !(athleteId || bib)) return '';
  const { rows } = await pool.query(
    `SELECT a.timer_status FROM v2.athletes a JOIN v2.races r ON r.id = a.race_id
      WHERE ($1::bigint IS NULL OR a.race_id = $1::bigint)
        AND ($2::text IS NULL OR r.event_id::text = $2::text)
        AND (a.athlete_id = $3 OR ($4 <> '' AND a.raceno::text = $4))
      ORDER BY (a.athlete_id = $3) DESC, a.updated_at DESC NULLS LAST, a.id DESC LIMIT 1`,
    [v2RaceId || null, eventId == null ? null : String(eventId), String(athleteId || ''), String(bib || '')]
  ).catch(() => ({ rows: [] }));
  return String(rows[0]?.timer_status || '');
}

/**
 * Build the athlete-detail document from the v2-native redis_splits cache.
 * Returns null when the athlete has no cached records (caller falls through
 * to the platform bridge / v2 config path).
 */
async function buildFromV2Redis({ v2RaceId, event_id, athleteId, bib, contest }) {
  const raceobj = await v2RaceObj(event_id).catch(() => null);

  // Resolve the athlete's contest from v2.athletes when the app didn't send
  // a usable one (it may send its v2 race id instead of an RR contest).
  let contestId = String(contest || '').trim();
  const known = (raceobj?.events || []).some((e) => String(e.contest_id) === contestId);
  if (!known) contestId = '';
  if (!contestId && athleteId) {
    const { rows } = await pool.query(
      `SELECT contest::text FROM v2.athletes WHERE race_id = $1 AND athlete_id = $2
        ORDER BY (raceno::text = $3) DESC, updated_at DESC NULLS LAST, id DESC LIMIT 1`,
      [v2RaceId, athleteId, String(bib || '')]
    ).catch(() => ({ rows: [] }));
    contestId = String(rows[0]?.contest || '').trim();
  }

  const result = await v2rr.transform({
    v2RaceId, athleteId, raceobj, contest: contestId,
  });
  if (!result) return null;
  applyTimerStatus(result.livetiming, await timerStatusFor({ v2RaceId, athleteId, bib }));

  const rObj = raceobj || { events: [], timezone: 'UTC' };
  const evt = (rObj.events || []).find(
    (e) => String(e.contest_id) === String(result.livetiming.contest_id)
  );
  // {{Contest}} in the finisher links: the resolved contest, else the one the
  // transformer found on the athlete's records.
  const header = buildHeader(result.livetiming, rObj, {
    bib, athleteId, contest: contestId || String(result.livetiming.contest_id ?? '').trim(),
  });
  return withSummarySplits(athleteDetailV2.build(result.livetiming, rObj, evt?.display_settings || {}, header), evt);
}

/**
 * Append the contest's summary timing points (CMS Contests page, ≤5) as a
 * `summary_splits` item so the app's splits card can show those first and
 * keep the full list behind "All N timing points". Labels match the Time
 * table's first column, which is what the app keys splits on.
 */
function withSummarySplits(doc, evt) {
  if (!doc?.version2?.items) return doc;
  startOnlyAsPoint(doc);  // start-only athletes read ON COURSE in the apps
  const ids = new Set((evt?.summary_split_ids || []).map(String));
  const labels = (evt?.splits || []).filter((s) => ids.has(String(s.id))).map((s) => s.name).filter(Boolean);
  // CMS "Short" labels (v2.splits.short_name), keyed by the full name the app
  // keys splits on — the checkpoint strip marker uses these where set.
  const short = {};
  for (const s of evt?.splits || []) if (s.name && s.short_name) short[s.name] = s.short_name;
  if (labels.length || Object.keys(short).length) {
    doc.version2.items.push({ type: 'summary_splits', data: { labels, short } });
  }
  return doc;
}

/** Build the athlete-detail document from v2.contests / v2.splits / v2.rr_results. */
async function buildFromV2Config({ event_id, athleteId, bib, contest }) {
  const raceobj = await v2RaceObj(event_id);
  if (!raceobj || !raceobj.events.length) return null;

  // Which contest? The app sends its v2.races id or an RR contest; fall back to
  // the athlete's own contest, then to the only one.
  let contestId = String(contest || '').trim();
  if (!raceobj.events.some((e) => String(e.contest_id) === contestId)) contestId = '';
  if (!contestId && athleteId) {
    const { rows } = await pool.query(
      `SELECT a.contest::text FROM v2.athletes a JOIN v2.races r ON r.id = a.race_id
        WHERE r.event_id = $1 AND a.athlete_id = $2
        ORDER BY (a.raceno::text = $3) DESC, a.updated_at DESC NULLS LAST, a.id DESC LIMIT 1`,
      [event_id, athleteId, String(bib || '')]
    );
    contestId = String(rows[0]?.contest || '').trim();
  }
  if (!contestId) contestId = String(raceobj.events[0].contest_id);
  const evt = raceobj.events.find((e) => String(e.contest_id) === contestId) || raceobj.events[0];

  // The athlete's times from the finalised results table (v2.rr_results — one
  // row per athlete per RR split, written by the worker at Stop live), keyed
  // on rr_splitid so they line up with the configured timing points.
  const byRr = new Map();
  if (athleteId || bib) {
    const { rows } = await pool.query(
      `SELECT res.rr_splitid, res.split_tod, res.split_gun, res.split_chip, res.overall_rank,
              res.gender_rank, res.agegroup_rank, res.splitpace, res.splitspeed
         FROM v2.rr_results res JOIN v2.races r ON r.id = res.race_id
        WHERE r.event_id = $1
          AND (res.athlete_id = $2 OR ($3 <> '' AND res.race_no::text = $3))`,
      [event_id, String(athleteId || ''), String(bib || '')]
    );
    for (const row of rows) if (row.rr_splitid) byRr.set(String(row.rr_splitid), row);
  }
  const timeFor = (cfg) => byRr.get(String(cfg.rr_splitid || '')) || null;
  const finishCfg = evt.splits.find((c) => String(c.split_type || c.type || '').toLowerCase() === 'finish')
    || evt.splits[evt.splits.length - 1];
  const finishRow = finishCfg ? timeFor(finishCfg) : null;
  const timed = evt.splits.filter((c) => (timeFor(c)?.split_tod || '') !== '').length;

  const livetiming = {
    contest_id: evt.contest_id,
    contest_name: evt.event_descr,
    contest_distance: evt.distance,
    finish_status: finishRow?.split_gun ? 4 : (timed ? 3 : 2),
    result: finishRow?.split_gun || '',
    overall_place: finishRow?.overall_rank ?? '',
    overall_gen_place: finishRow?.gender_rank ?? '',
    overall_cat_place: finishRow?.agegroup_rank ?? '',
    avg_pace: finishRow?.splitpace ?? '',
    showPace: evt.showPace,
    showRank: evt.showRank,
    medal_url: evt.medal || '',
    cert_link: evt.cert_link || '',
    photo_link: evt.photo_link || '',
    // Config is merged in by buildHeader; these carry whatever times exist.
    splits: evt.splits.map((cfg) => {
      const t = timeFor(cfg) || {};
      return { id: cfg.id, RaceTime: t.split_gun ?? '', tod: t.split_tod ?? '',
               split_pace: t.splitpace ?? '', split_speed: t.splitspeed ?? '',
               overall_place: t.overall_rank ?? '', gen_place: t.gender_rank ?? '', cat_place: t.agegroup_rank ?? '' };
    }),
    // Legs are stored in v2.rr_results like any other RR timing point (the
    // worker's finalise upserts every record with an RR id), keyed on the
    // leg's rr_legid — match them the way the live transformer (v2rr.js) does.
    legs: legsFromResults(evt, byRr),
  };
  applyTimerStatus(livetiming, await timerStatusFor({ eventId: event_id, athleteId, bib }));

  const header = buildHeader(livetiming, raceobj, { bib, athleteId, contest: contestId });
  return withSummarySplits(athleteDetailV2.build(livetiming, raceobj, evt.display_settings, header), evt);
}

/**
 * The contest's configured legs with the athlete's times from v2.rr_results
 * (rows keyed by rr_splitid). Same row shape v2rr.js builds on the live path,
 * so athleteDetailV2.appendLegs formats both identically. Every configured
 * leg comes back; an uncrossed one has an empty leg_result.
 */
function legsFromResults(evt, byRr) {
  const cfgLegs = Array.isArray(evt?.legs) ? evt.legs : [];
  return cfgLegs.map((leg) => {
    const rec = Number(leg.rr_splitid) > 0 ? byRr.get(String(leg.rr_splitid)) : null;
    const pace  = rec?.splitpace  ?? '';
    const speed = rec?.splitspeed ?? '';
    return {
      label: leg.label || 'Leg',
      icon:  leg.icon || '',
      leg_result: rec?.split_gun ?? '',
      leg_pace: pace || speed || '',
      speed_type: leg.speed_type || '',
      distance: leg.distance == null ? null : Number(leg.distance),
      pace_minkm: pace,
      speed_kmh: speed,
    };
  });
}

module.exports = v2SplitsRoutes;
module.exports.legsFromResults = legsFromResults;
