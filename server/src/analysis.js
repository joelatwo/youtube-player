// Builds the analysis report (markdown) from everything in the database: imported history,
// the backlog, and what you do through the extension (saves, removals, skips, watches).
// The server regenerates it on a schedule and after each import; scripts/analyze.js runs it by hand.

import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, nowIso, setSetting } from './db.js';
import { tokenize, STOPWORDS } from './text.js';
import { makeMatcher, rowToDirection } from './queue.js';

function topTerms(titles, n) {
  const uni = new Map();
  const bi = new Map();
  for (const t of titles) {
    const toks = tokenize(t);
    const seen = new Set();
    toks.forEach((tok, i) => {
      if (tok.startsWith('#')) return; // hashtags are noise
      if (!STOPWORDS.has(tok) && !seen.has(tok)) { seen.add(tok); uni.set(tok, (uni.get(tok) ?? 0) + 1); }
      const next = toks[i + 1];
      if (next && !next.startsWith('#') && !STOPWORDS.has(tok) && !STOPWORDS.has(next)) {
        const k = `${tok} ${next}`;
        if (!seen.has(k)) { seen.add(k); bi.set(k, (bi.get(k) ?? 0) + 1); }
      }
    });
  }
  const top = (m) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n);
  return { unigrams: top(uni), bigrams: top(bi).filter(([, c]) => c > 2) };
}

export function buildAnalysis(db, { months = 12 } = {}) {
  const since = new Date(Date.now() - months * 30.44 * 86400_000).toISOString();
  const out = [];
  const line = (s = '') => out.push(s);
  const table = (headers, rows) => {
    if (!rows.length) { line('_none yet_'); line(); return; }
    line(`| ${headers.join(' | ')} |`);
    line(`|${headers.map(() => '---').join('|')}|`);
    rows.forEach((r) => line(`| ${r.map((c) => String(c ?? '').replace(/\|/g, '/')).join(' | ')} |`));
    line();
  };
  const terms = (list) => list.map(([t, c]) => `${t} (${c})`).join(', ') || '_none_';
  const count = (sql, ...p) => db.prepare(sql).get(...p).n;

  const yt = "(product IS NULL OR product = 'YouTube')";
  const hist = db.prepare(`SELECT COUNT(*) n, MIN(watched_at) first, MAX(watched_at) last FROM watch_history WHERE ${yt}`).get();
  const directions = db.prepare('SELECT * FROM directions ORDER BY name').all().map(rowToDirection);
  const anyDirection = makeMatcher(directions.length ? directions : [{ keywords: ['\u0000'], channels: [] }]);

  line('# YouTube data analysis');
  line();
  line(`Generated ${nowIso().slice(0, 16).replace('T', ' ')} UTC. Window: last ${months} months. Shorts and ads are left out.`);
  line();
  line(`- Watch history: **${hist.n}** videos (${hist.first?.slice(0, 10) ?? '-'} to ${hist.last?.slice(0, 10) ?? '-'})`);
  line(`- Backlog right now: **${count("SELECT COUNT(*) n FROM videos WHERE state = 'backlog'")}** videos, ` +
    `${Math.round(count("SELECT COALESCE(SUM(duration_sec), 0) n FROM videos WHERE state = 'backlog'") / 3600)} hours`);
  line(`- Searches: **${count('SELECT COUNT(*) n FROM search_history')}**, subscriptions: **${count('SELECT COUNT(*) n FROM subscriptions')}**`);
  line();

  // ---- what you do with saved videos ----
  line('## Saving vs. removing');
  line();
  const actions = db.prepare(`SELECT action, COUNT(*) n FROM events WHERE at >= ? GROUP BY action`).all(since);
  const a = Object.fromEntries(actions.map((r) => [r.action, r.n]));
  if (!actions.length) {
    line('_No activity from the extension yet. Once it runs, this section shows what you save, remove, skip and finish._');
    line();
  } else {
    line(`- Saved ${a.save ?? 0}, removed ${a.remove ?? 0}, skipped ${a.skip ?? 0}, finished ${a.done ?? 0}, marked to watch again ${a.rewatch ?? 0}`);
    line();
    line('Channels by what happens to their videos:');
    line();
    table(['Channel', 'Saved', 'Removed', 'Skipped', 'Finished'], db.prepare(`
      SELECT v.channel_title t,
        SUM(e.action = 'save') saved, SUM(e.action = 'remove') removed,
        SUM(e.action = 'skip') skipped, SUM(e.action = 'done') done
      FROM events e JOIN videos v ON v.id = e.video_id
      WHERE e.at >= ? AND v.channel_title IS NOT NULL
      GROUP BY v.channel_title ORDER BY COUNT(*) DESC LIMIT 25`).all(since)
      .map((r) => [r.t, r.saved, r.removed, r.skipped, r.done]));
  }

  // ---- directions ----
  line('## Directions');
  line();
  const backlog = db.prepare("SELECT * FROM videos WHERE state = 'backlog'").all();
  const recent = db.prepare(`SELECT video_id id, title, channel_id, channel_title FROM watch_history WHERE ${yt} AND watched_at >= ?`).all(since);
  const doneHere = db.prepare(`SELECT v.* FROM events e JOIN videos v ON v.id = e.video_id WHERE e.action = 'done' AND e.at >= ?`).all(since);
  table(['Direction', 'Backlog', 'Watched', 'Finished via queue'], directions.map((d) => {
    const m = makeMatcher([d]);
    return [d.name, backlog.filter((v) => m(v) > 0).length, recent.filter((v) => m(v) > 0).length, doneHere.filter((v) => m(v) > 0).length];
  }));

  // What no direction covers: the place new directions come from.
  const uncoveredChannels = (rows) => {
    const counts = new Map();
    for (const v of rows) if (!anyDirection(v) && v.channel_title) counts.set(v.channel_title, (counts.get(v.channel_title) ?? 0) + 1);
    return [...counts].sort((x, y) => y[1] - x[1]).slice(0, 15);
  };
  line('**Not covered by any direction** (candidates for new directions or keywords):');
  line();
  const uncoveredBacklog = backlog.filter((v) => !anyDirection(v));
  const uncoveredRecent = recent.filter((v) => !anyDirection(v));
  line(`- Backlog: ${uncoveredBacklog.length} videos. Channels: ${terms(uncoveredChannels(backlog))}`);
  line(`- Watched: ${uncoveredRecent.length} videos. Channels: ${terms(uncoveredChannels(recent))}`);
  line(`- Words in those titles: ${terms(topTerms([...uncoveredBacklog, ...uncoveredRecent].map((v) => v.title), 25).unigrams)}`);
  line();

  // ---- watching ----
  line('## Videos watched per month');
  line();
  table(['Month', 'Videos'], db.prepare(`SELECT substr(watched_at, 1, 7) m, COUNT(*) n FROM watch_history
    WHERE ${yt} GROUP BY m ORDER BY m DESC LIMIT 24`).all().map((r) => [r.m, r.n]));

  const recentTotal = recent.length || 1;
  line(`## Top channels watched, last ${months} months`);
  line();
  table(['Channel', 'Videos', 'Share'], db.prepare(`
    SELECT channel_title t, COUNT(*) n FROM watch_history
    WHERE ${yt} AND watched_at >= ? AND channel_title IS NOT NULL
    GROUP BY channel_title ORDER BY n DESC LIMIT 30`).all(since)
    .map((r) => [r.t, r.n, `${((r.n / recentTotal) * 100).toFixed(1)}%`]));

  const rt = topTerms(recent.map((r) => r.title), 60);
  line(`## Title terms watched, last ${months} months`);
  line();
  line(`**Words:** ${terms(rt.unigrams)}`);
  line();
  line(`**Phrases:** ${terms(rt.bigrams.slice(0, 40))}`);
  line();

  const searches = db.prepare(`SELECT lower(query) q, COUNT(*) n FROM search_history WHERE searched_at >= ?
    GROUP BY q ORDER BY n DESC, MAX(searched_at) DESC LIMIT 40`).all(since);
  if (searches.length) {
    line(`## Top searches, last ${months} months`);
    line();
    table(['Search', 'Times'], searches.map((r) => [r.q, r.n]));
  }

  // ---- backlog ----
  line('## Backlog');
  line();
  table(['Channel', 'Videos'], db.prepare(`SELECT channel_title t, COUNT(*) n FROM videos WHERE state = 'backlog' AND channel_title IS NOT NULL
    GROUP BY t ORDER BY n DESC LIMIT 25`).all().map((r) => [r.t, r.n]));
  const wt = topTerms(backlog.map((r) => r.title).filter(Boolean), 50);
  line(`**Words:** ${terms(wt.unigrams)}`);
  line();
  line(`**Phrases:** ${terms(wt.bigrams.slice(0, 30))}`);
  line();
  const skippedOften = db.prepare("SELECT title, channel_title, skip_count FROM videos WHERE state = 'backlog' AND skip_count >= 2 ORDER BY skip_count DESC LIMIT 15").all();
  if (skippedOften.length) {
    line('**Skipped 2 or more times** (likely to remove):');
    line();
    table(['Video', 'Channel', 'Skips'], skippedOften.map((r) => [r.title, r.channel_title, r.skip_count]));
  }

  return out.join('\n');
}

export function writeAnalysis(db, options) {
  const report = buildAnalysis(db, options);
  const file = path.join(DATA_DIR, 'analysis.md');
  fs.writeFileSync(file, report);
  setSetting(db, 'analysis_at', nowIso());
  return { file, report };
}
