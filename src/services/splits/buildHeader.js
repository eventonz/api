const paceUnits = require('./paceUnits');
/**
 * Header builder for the splits pipeline.
 * Mirrors API/api/v4/modules/split_scripts/build_header.cfm
 *
 * - Ensures livetiming has all expected default keys
 * - Rebuilds livetiming.splits from raceobj event config (config = source of truth)
 *   merging timing data by split id
 * - Builds the initial results.version2.items[]: summary (with live race clock)
 *   and external links (cert / photo) when finished.
 */

const { calcLiveRaceTime } = require('./timeHelpers');

const REQUIRED_KEYS = [
  'overall_gen_place', 'overall_cat_place', 'overall_place',
  'gen_pos_finishers', 'overall_pos_finishers', 'cat_pos_finishers',
  'result', 'contest_name', 'medal_url', 'finish_status',
  'photo_link', 'cert_link', 'return_server', 'showPace', 'showRank',
  'race_clock',
];

function ensureLivetiming(livetiming) {
  for (const k of REQUIRED_KEYS) {
    if (!(k in livetiming)) livetiming[k] = '';
  }
  if (!Array.isArray(livetiming.splits)) livetiming.splits = [];
  if (!Array.isArray(livetiming.legs))   livetiming.legs   = [];
  if (!livetiming.race_clock)            livetiming.race_clock = '00:00:00';
  return livetiming;
}

function mergeSplitsFromConfig(livetiming, raceobj, urlContest) {
  const contestId = urlContest || livetiming.contest_id || '';
  if (!contestId || !Array.isArray(raceobj.events)) return;

  const evt = raceobj.events.find((e) => String(e.contest_id) === String(contestId));
  if (!evt) return;

  if (!livetiming.contest_name?.trim()) {
    livetiming.contest_name = evt.event_descr || '';
  }

  if (!Array.isArray(evt.splits) || !evt.splits.length) return;

  const liveLookup = new Map();
  for (const ls of livetiming.splits) {
    if (ls?.id != null) liveLookup.set(String(ls.id), ls);
  }

  const merged = evt.splits.map((cfg) => {
    const splitId = cfg.id;
    const row = {
      id:              splitId,
      name:            cfg.name ?? '',
      order:           cfg.order ?? 0,
      visible:         cfg.visible ?? 1,
      split_distance:  cfg.split_distance ?? 0,
      fixed_elevation: cfg.fixed_elevation ?? '',
      split_type:      cfg.split_type ?? '',
      RaceTime: '', tod: '', leg_time: '', split_time: '',
      split_pace: '', split_speed: '', leg_pace: '', leg_speed: '',
      overall_place: '', gen_place: '', cat_place: '',
      estTOD: '', estRaceTime: '',
    };

    const live = liveLookup.get(String(splitId));
    if (live) {
      for (const k of [
        'RaceTime', 'tod', 'leg_time', 'split_time',
        'split_pace', 'split_speed', 'leg_pace', 'leg_speed',
        'overall_place', 'gen_place', 'cat_place',
        'estTOD', 'estRaceTime', 'anchor_at',
      ]) {
        if (k in live) row[k] = live[k];
      }
    }
    return row;
  });

  livetiming.splits = merged;
}

function buildSummaryItem(livetiming, raceobj) {
  const isFinished = String(livetiming.finish_status) === '4';
  const isStarted  = String(livetiming.finish_status) === '3';

  const summary = { top: {} };
  summary.top.subtitle = String(livetiming.contest_name ?? '');
  // The athlete's contest. Apps opening an athlete from a results list don't
  // know it, and contest-gated cards (e.g. course replay) need it.
  const contestId = String(livetiming.contest_id ?? livetiming.contest ?? '').trim();
  if (contestId) summary.top.contest_id = contestId;
  summary.top.result   = isFinished ? String(livetiming.result ?? '') : '';
  // Contest pace unit (CMS Contests › Pace unit; auto → event units) for the
  // progress cards' own pace figures. Code + display label.
  {
    const ev = (raceobj?.events || []).find((e) => String(e.contest_id) === String(livetiming.contest_id ?? livetiming.contest ?? ''))
      || (raceobj?.events || [])[0];
    const unit = paceUnits.normaliseUnit(ev?.display_settings?.pace_unit) || 'pace_km';
    summary.top.pace_unit = { code: unit, label: paceUnits.unitLabel(unit), kind: paceUnits.unitKind(unit) };
    // CMS Contests › Use estimates: apps skip their own "on pace" estimates when false.
    if (ev?.display_settings && 'use_estimates' in ev.display_settings) {
      summary.top.use_estimates = ev.display_settings.use_estimates !== false;
    }
  }

  if (isFinished && livetiming.medal_url) {
    summary.top.medal = String(livetiming.medal_url);
  }

  // Live race clock — finished: result; started: calc from last split + now in tz.
  let liveRaceTime = '00:00:00';
  let shouldTick   = false;

  if (isFinished) {
    if (livetiming.race_clock && livetiming.race_clock !== '00:00:00') {
      liveRaceTime = livetiming.race_clock;
    } else if (livetiming.result) {
      liveRaceTime = livetiming.result;
    }
  } else if (isStarted && livetiming.splits.length) {
    let lastTOD = '';
    let lastRaceTime = '';
    let lastAnchor = '';
    for (const sp of livetiming.splits) {
      const hasTOD      = sp.tod      && !String(sp.tod).startsWith('*');
      const hasRaceTime = sp.RaceTime && !String(sp.RaceTime).startsWith('*');
      if (hasTOD && hasRaceTime) {
        lastTOD = sp.tod;
        lastRaceTime = sp.RaceTime;
        lastAnchor = sp.anchor_at || '';
      } else if (hasTOD && !hasRaceTime && lastTOD === '' && lastRaceTime === '') {
        lastTOD = sp.tod;
        lastRaceTime = '00:00:00';
        lastAnchor = sp.anchor_at || '';
      }
    }
    // Exporter-pushed crossings carry the server receive time: race time at
    // the mat + seconds since we received it. No dependence on the RaceResult
    // event clock matching the race timezone (the 19 Sep rehearsal ran 5 h off).
    const anchorMs = lastAnchor ? Date.parse(lastAnchor) : NaN;
    if (lastRaceTime && !Number.isNaN(anchorMs)) {
      const elapsed = Math.max(0, Math.floor((Date.now() - anchorMs) / 1000));
      const rt = lastRaceTime.split(':').map(Number).reverse().reduce((acc, v, i) => acc + v * 60 ** i, 0);
      const total = rt + elapsed;
      const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), sec = total % 60;
      liveRaceTime = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
      shouldTick   = true;
    } else if (lastTOD && lastRaceTime) {
      liveRaceTime = calcLiveRaceTime(lastTOD, lastRaceTime, raceobj.timezone || 'UTC');
      shouldTick   = liveRaceTime !== '--:--:--';
    }
  }

  // Race over (v2 lifecycle done): non-finishers stopped somewhere on course —
  // don't keep their clock running for days.
  // Apps (100.0.23+) show DID NOT FINISH for a started athlete with status 'dnf'.
  // The timer can also say so before the race is done (DNF / DSQ set in
  // RaceResult → v2.athletes.timer_status, see timerStatus.js); a DSQ reads
  // as 'dnf' to today's apps, with the timer's own word in timer_status.
  const timer = String(livetiming.timer_status || '');
  if (!isFinished && (raceobj?.live_state === 'done' || timer === 'dnf' || timer === 'dsq')) {
    shouldTick = false;
    if (isStarted) summary.top.status = 'dnf';
  }
  if (timer) summary.top.timer_status = timer;

  summary.top.live = { racetime: liveRaceTime, ticking: shouldTick };
  return { type: 'summary', data: summary };
}

function buildExternalLinks(livetiming, { bib, athleteId, contest }) {
  if (!livetiming.result?.trim() || (!livetiming.cert_link && !livetiming.photo_link)) {
    return null;
  }
  // Placeholders: the RR-style {{RaceNo}} / {{AthleteID}} / {{Contest}} and the
  // block-template aliases {bib} / {athlete_id} (what the CMS and the apps'
  // athlete_certificate / athlete_photos_link cards document). Case-insensitive,
  // values URL-encoded.
  const enc = (v) => encodeURIComponent(String(v ?? ''));
  const subst = (template) => String(template)
    .replace(/\{\{\s*RaceNo\s*\}\}|\{\s*bib\s*\}/gi,          enc(bib))
    .replace(/\{\{\s*AthleteID\s*\}\}|\{\s*athlete_id\s*\}/gi, enc(athleteId))
    .replace(/\{\{\s*Contest\s*\}\}/gi,                        enc(contest));

  const data = [];
  if (livetiming.cert_link) {
    data.push({ icon: 'certificate', label: 'View Certificate', url: subst(livetiming.cert_link) });
  }
  if (livetiming.photo_link) {
    data.push({ icon: 'camera',      label: 'View Photos',      url: subst(livetiming.photo_link) });
  }
  return data.length ? { type: 'externallinks', data } : null;
}

/**
 * Run the header build. Mutates `livetiming` (merging splits from config) and
 * returns the initial results object plus state flags downstream needs.
 */
function buildHeader(livetiming, raceobj, { bib, athleteId, contest }) {
  ensureLivetiming(livetiming);
  mergeSplitsFromConfig(livetiming, raceobj, contest);

  const items = [];
  items.push(buildSummaryItem(livetiming, raceobj));

  const links = buildExternalLinks(livetiming, { bib, athleteId, contest });
  if (links) items.push(links);

  return {
    results: { version2: { items } },
    isFinished: String(livetiming.finish_status) === '4',
    isStarted:  String(livetiming.finish_status) === '3',
  };
}

module.exports = { buildHeader };
