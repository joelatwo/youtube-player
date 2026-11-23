// The manual review: run it when you want to look at what you've been watching.
//   1. Imports any saved pages waiting in data/inbox/.
//   2. Reviews the videos added to history since the last review: which direction each fits,
//      and what no direction covers (with suggestions for which direction it might belong to).
//   3. Rebuilds the full report, data/analysis.md.
// Each review is saved as data/reviews/<date>.md. Nothing runs unless you start it.

import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, getSetting, setSetting, nowIso } from './db.js';
import { makeMatcher, rowToDirection } from './queue.js';
import { keywordsFromText } from './text.js';
import { importHtmlFile } from './importHtml.js';
import { writeAnalysis } from './analysis.js';

export const INBOX = path.join(DATA_DIR, 'inbox');
const REVIEWS = path.join(DATA_DIR, 'reviews');

export function importInbox(db) {
  const done = path.join(INBOX, 'imported');
  fs.mkdirSync(done, { recursive: true });
  const results = [];
  for (const f of fs.readdirSync(INBOX).filter((n) => /\.html?$/i.test(n))) {
    const file = path.join(INBOX, f);
    try {
      const result = importHtmlFile(db, file);
      if (!result) { results.push(`${f}: not a recognised page, left in place`); continue; }
      results.push(result.summary);
      const stamp = nowIso().slice(0, 19).replace(/[:T]/g, '-');
      fs.renameSync(file, path.join(done, `${stamp} ${f}`));
      // "Save page as" also writes a <name>_files folder; it isn't needed.
      fs.rmSync(path.join(INBOX, `${f.replace(/\.html?$/i, '')}_files`), { recursive: true, force: true });
    } catch (err) {
      results.push(`${f}: import failed (${err.message})`);
    }
  }
  return results;
}

const fmtMin = (sec) => (sec ? `${Math.round(sec / 60)}m` : '');

// For a video no direction matches, find the direction whose keywords and backlog titles
// share the most words with it. Only a hint: you decide whether it belongs there.
function suggestDirection(video, directions, backlogWords) {
  const words = new Set(keywordsFromText(video.title));
  let best = null;
  for (const d of directions) {
    const vocab = backlogWords.get(d.id);
    const overlap = [...words].filter((w) => vocab.has(w));
    // One shared word is usually coincidence ("weird", "story"); two or more is a real hint.
    if (overlap.length >= 2 && (!best || overlap.length > best.overlap.length)) best = { name: d.name, overlap };
  }
  return best;
}

export function runReview(db, { days = null, all = false } = {}) {
  const startedAt = nowIso();
  const imported = importInbox(db);

  const last = getSetting(db, 'last_review_at', null);
  const filter = all ? { sql: '1 = 1', args: [], label: 'all history' }
    : days ? { sql: 'watched_at >= ?', args: [new Date(Date.now() - days * 86400_000).toISOString()], label: `watched in the last ${days} days` }
    : last ? { sql: 'recorded_at > ?', args: [last], label: `added since the last review (${last.slice(0, 16).replace('T', ' ')} UTC)` }
    : { sql: '1 = 1', args: [], label: 'everything (first review)' };

  const videos = db.prepare(`SELECT video_id id, title, channel_id, channel_title, duration_sec, watched_at
    FROM watch_history WHERE (product IS NULL OR product = 'YouTube') AND ${filter.sql}
    ORDER BY watched_at DESC`).all(...filter.args);

  const directions = db.prepare('SELECT * FROM directions ORDER BY name').all().map(rowToDirection);
  const matchers = directions.map((d) => ({ d, m: makeMatcher([d]) }));
  const backlog = db.prepare("SELECT * FROM videos WHERE state = 'backlog'").all();
  const backlogWords = new Map(matchers.map(({ d, m }) => [d.id, new Set([
    ...d.keywords.flatMap((k) => k.toLowerCase().split(/\s+/)),
    ...backlog.filter((v) => m(v) > 0).flatMap((v) => keywordsFromText(v.title)),
  ])]));

  const byDirection = new Map(directions.map((d) => [d.name, []]));
  const uncovered = [];
  for (const v of videos) {
    const hits = matchers.filter(({ m }) => m(v) > 0).map(({ d }) => d.name);
    if (hits.length) hits.forEach((n) => byDirection.get(n).push(v));
    else uncovered.push({ ...v, suggestion: suggestDirection(v, directions, backlogWords) });
  }

  const out = [];
  const line = (s = '') => out.push(s);
  line(`# Review ${startedAt.slice(0, 10)}`);
  line();
  line(`Videos ${filter.label}: **${videos.length}**` +
    (videos.length ? ` (${videos.at(-1).watched_at.slice(0, 10)} to ${videos[0].watched_at.slice(0, 10)}, ` +
      `${Math.round(videos.reduce((s, v) => s + (v.duration_sec ?? 0), 0) / 3600)} hours)` : '') + '. Shorts are never included.');
  line();
  if (imported.length) {
    line('Imported from the inbox:');
    imported.forEach((r) => line(`- ${r}`));
    line();
  }

  line('## By direction');
  line();
  const rows = [...byDirection].filter(([, list]) => list.length).sort((a, b) => b[1].length - a[1].length);
  if (!rows.length) line('_Nothing matched a direction._');
  for (const [name, list] of rows) {
    line(`**${name}** (${list.length})`);
    list.slice(0, 8).forEach((v) => line(`- ${v.title} · ${v.channel_title ?? '?'} ${fmtMin(v.duration_sec)}`));
    if (list.length > 8) line(`- …and ${list.length - 8} more`);
    line();
  }
  const quiet = [...byDirection].filter(([, list]) => !list.length).map(([n]) => n);
  if (quiet.length) { line(`Nothing watched for: ${quiet.join(', ')}`); line(); }

  line('## Not covered by any direction');
  line();
  if (!uncovered.length) line('_Everything you watched fits a direction._');
  else {
    line('Add the channel or a keyword to a direction (data/directions.json, then `npm run seed`), or start a new one.');
    line();
    line('| Video | Channel | Length | Closest direction |');
    line('|---|---|---|---|');
    uncovered.forEach((v) => line(`| ${v.title.replace(/\|/g, '/')} | ${v.channel_title ?? '?'} | ${fmtMin(v.duration_sec)} | ` +
      `${v.suggestion ? `${v.suggestion.name} (shares: ${v.suggestion.overlap.slice(0, 3).join(', ')})` : '—'} |`));
    const repeat = Object.entries(uncovered.reduce((acc, v) => {
      if (v.channel_title) acc[v.channel_title] = (acc[v.channel_title] ?? 0) + 1;
      return acc;
    }, {})).filter(([, n]) => n > 1);
    if (repeat.length) { line(); line(`Channels that came up more than once: ${repeat.map(([c, n]) => `${c} (${n})`).join(', ')}`); }
  }
  line();

  const report = out.join('\n');
  fs.mkdirSync(REVIEWS, { recursive: true });
  const file = path.join(REVIEWS, `${startedAt.slice(0, 19).replace(/[:T]/g, '-')}.md`);
  fs.writeFileSync(file, report);
  writeAnalysis(db);
  // Only the default "since last review" run moves the marker; --days / --all are look-backs.
  if (!days && !all) setSetting(db, 'last_review_at', startedAt);
  return { file, report, reviewed: videos.length, uncovered: uncovered.length };
}
