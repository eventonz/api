/**
 * Start-only athletes: show the start as a real timing point.
 *
 * The apps (iOS + Android, every build up to 100.0.22) treat a Time-tab row
 * labelled "Started" as a status flag, not a split — so between the start
 * mat and the first checkpoint the athlete page reads NOT STARTED / 0:00
 * even though the start time and the live clock are in the document
 * (Abu Dhabi Marathon, 12 Dec 2026). A row labelled "Start" IS kept as a
 * timing point, which gives the page a last split: ON COURSE + ticking clock.
 *
 * So while the start is the athlete's only crossing, relabel "Started" →
 * "Start" in every tab. Once a later point has a time the document is left
 * exactly as before.
 */
const FLAG = 'Started';
const POINT = 'Start';

const hasTime = (cell) => {
  const v = String(cell ?? '').trim();
  return v !== '' && v !== '-' && !v.startsWith('*italic*');
};

function startOnlyAsPoint(doc) {
  const items = doc?.version2?.items;
  if (!Array.isArray(items)) return doc;
  const table = items.find((it) => it && (it.type === 'tabbedtable' || it.type === 'tabbedtablewide'));
  const timeTab = (table?.tabs || []).find((t) => t?.name === 'Time');
  if (!timeTab) return doc;

  const rows = (timeTab.rows || []).filter((r) => r?.style !== 'header' && Array.isArray(r?.data));
  if (rows.some((r) => r.data[0] === POINT)) return doc;           // a real Start point already
  const start = rows.find((r) => r.data[0] === FLAG);
  if (!start || !(hasTime(start.data[1]) || hasTime(start.data[2]))) return doc;  // not started
  if (rows.some((r) => r !== start && hasTime(r.data[1]))) return doc;            // already past a point

  // The app keeps a row only when its race time is set.
  if (!hasTime(start.data[1])) start.data[1] = '00:00:00';
  for (const tab of table.tabs) {
    for (const r of tab.rows || []) {
      if (r?.style !== 'header' && Array.isArray(r?.data) && r.data[0] === FLAG) r.data[0] = POINT;
    }
  }
  return doc;
}

module.exports = { startOnlyAsPoint };
