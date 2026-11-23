// Import a Google Takeout "YouTube and YouTube Music" export into the database.
//
//   node scripts/import-takeout.js [path-to-extracted-takeout] [--no-fetch]
//
// Reads watch history, search history, subscriptions and playlists (Watch Later becomes the
// backlog). Watch Later only exports video IDs, so titles are looked up through YouTube's public
// oEmbed endpoint unless --no-fetch is given. Safe to run again: existing rows are kept.

import fs from 'node:fs';
import path from 'node:path';
import { openDb, nowIso, transaction } from '../src/db.js';
import { parseCsv } from '../src/text.js';
import { isShort } from '../src/shorts.js';

const args = process.argv.slice(2);
const noFetch = args.includes('--no-fetch');
const root = path.resolve(args.find((a) => !a.startsWith('--')) ?? path.resolve(import.meta.dirname, '../../takeout'));
const VIDEO_ID = /^[\w-]{11}$/;

if (!fs.existsSync(root)) {
  console.error(`Takeout folder not found: ${root}\nExtract the Takeout .zip there, or pass its path.`);
  process.exit(1);
}

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}

const files = walk(root);
const find = (re) => files.filter((f) => re.test(path.basename(f)));
const db = openDb();
const now = nowIso();
const toIso = (s) => {
  const d = new Date(String(s).replace(' UTC', 'Z'));
  return Number.isNaN(d.getTime()) ? now : d.toISOString();
};

// ---- watch history ----
const historyFiles = find(/^watch-history\.json$/i);
if (!historyFiles.length && find(/^watch-history\.html$/i).length) {
  console.warn('! Watch history was exported as HTML. Re-export with history format set to JSON to include it.');
}
const insertHistory = db.prepare(`INSERT OR IGNORE INTO watch_history
  (video_id, title, channel_id, channel_title, product, watched_at) VALUES (?, ?, ?, ?, ?, ?)`);
let historyCount = 0;
for (const file of historyFiles) {
  const entries = JSON.parse(fs.readFileSync(file, 'utf8'));
  transaction(db, () => {
    for (const e of entries) {
      if (!e.titleUrl || e.details?.length) continue; // no URL = removed video; details = ads
      let id;
      try { id = new URL(e.titleUrl).searchParams.get('v'); } catch { continue; }
      if (!VIDEO_ID.test(id ?? '')) continue;
      const channel = e.subtitles?.[0];
      const channelId = channel?.url?.match(/channel\/([\w-]+)/)?.[1] ?? null;
      const title = (e.title ?? '').replace(/^Watched /, '');
      // Takeout has no video lengths, so only tagged Shorts and /shorts/ links can be left out here.
      if (isShort({ title, url: e.titleUrl })) continue;
      historyCount += insertHistory.run(id, title, channelId, channel?.name ?? null, e.header ?? null, toIso(e.time)).changes;
    }
  });
}
console.log(`watch history:  ${historyCount} new entries`);

// ---- search history ----
const insertSearch = db.prepare('INSERT OR IGNORE INTO search_history (query, searched_at) VALUES (?, ?)');
let searchCount = 0;
for (const file of find(/^search-history\.json$/i)) {
  const entries = JSON.parse(fs.readFileSync(file, 'utf8'));
  transaction(db, () => {
    for (const e of entries) {
      if (e.details?.length) continue;
      let q = null;
      try { q = new URL(e.titleUrl).searchParams.get('search_query'); } catch { /* fall back to title */ }
      q = (q ?? (e.title ?? '').replace(/^Searched for /, '')).trim();
      if (q) searchCount += insertSearch.run(q, toIso(e.time)).changes;
    }
  });
}
console.log(`search history: ${searchCount} new entries`);

// ---- subscriptions ----
const insertSub = db.prepare(`INSERT INTO subscriptions (channel_id, url, title) VALUES (?, ?, ?)
  ON CONFLICT(channel_id) DO UPDATE SET url = excluded.url, title = excluded.title`);
let subCount = 0;
for (const file of find(/^subscriptions\.csv$/i)) {
  const rows = parseCsv(fs.readFileSync(file, 'utf8'));
  transaction(db, () => {
    for (const [channelId, url, title] of rows.slice(1)) {
      if (channelId?.startsWith('UC')) { insertSub.run(channelId, url ?? null, title ?? null); subCount++; }
    }
  });
}
console.log(`subscriptions:  ${subCount}`);

// ---- playlists (Watch Later -> backlog) ----
const insertPlaylist = db.prepare(`INSERT INTO playlists (name, video_count) VALUES (?, ?)
  ON CONFLICT(name) DO UPDATE SET video_count = excluded.video_count`);
const insertBacklog = db.prepare(`INSERT OR IGNORE INTO videos (id, source, state, added_at, updated_at)
  VALUES (?, 'watch_later', 'backlog', ?, ?)`);
let wlCount = 0;
const playlistFiles = files.filter((f) => /playlists$/i.test(path.basename(path.dirname(f))) && /\.csv$/i.test(f));
for (const file of playlistFiles) {
  const name = path.basename(file).replace(/(-videos)?\.csv$/i, '');
  const rows = parseCsv(fs.readFileSync(file, 'utf8')).filter((r) => VIDEO_ID.test(r[0]));
  if (!rows.length) continue; // e.g. playlists.csv, which lists playlists rather than videos
  insertPlaylist.run(name, rows.length);
  if (/^watch later/i.test(name)) {
    transaction(db, () => rows.forEach(([id, added]) => { wlCount += insertBacklog.run(id, toIso(added), now).changes; }));
  }
}
console.log(`playlists:      ${playlistFiles.length} files, Watch Later added ${wlCount} videos to backlog`);

// ---- fill in titles ----
db.prepare(`UPDATE videos SET
    title = (SELECT h.title FROM watch_history h WHERE h.video_id = videos.id ORDER BY watched_at DESC LIMIT 1),
    channel_id = (SELECT h.channel_id FROM watch_history h WHERE h.video_id = videos.id ORDER BY watched_at DESC LIMIT 1),
    channel_title = (SELECT h.channel_title FROM watch_history h WHERE h.video_id = videos.id ORDER BY watched_at DESC LIMIT 1)
  WHERE title IS NULL AND id IN (SELECT video_id FROM watch_history)`).run();

const missing = db.prepare("SELECT id FROM videos WHERE title IS NULL AND state != 'unavailable'").all().map((r) => r.id);
if (missing.length && !noFetch) {
  console.log(`looking up ${missing.length} titles from YouTube...`);
  const channelIdByTitle = new Map([
    ...db.prepare('SELECT channel_title AS t, channel_id AS id FROM watch_history WHERE channel_id IS NOT NULL').all().map((r) => [r.t, r.id]),
    ...db.prepare('SELECT title AS t, channel_id AS id FROM subscriptions').all().map((r) => [r.t, r.id]),
  ]);
  const setMeta = db.prepare('UPDATE videos SET title = ?, channel_title = ?, channel_id = COALESCE(channel_id, ?) WHERE id = ?');
  const setGone = db.prepare("UPDATE videos SET state = 'unavailable' WHERE id = ?");
  let done = 0, found = 0, gone = 0;
  const worker = async () => {
    while (missing.length) {
      const id = missing.pop();
      try {
        const res = await fetch(`https://www.youtube.com/oembed?format=json&url=https://www.youtube.com/watch?v=${id}`);
        if (res.ok) {
          const j = await res.json();
          setMeta.run(j.title, j.author_name, channelIdByTitle.get(j.author_name) ?? null, id);
          found++;
        } else if (res.status === 400 || res.status === 404) {
          setGone.run(id); // deleted
          gone++;
        } // 401/403: private or embedding off. Leave it; the extension fills it in if you open it
      } catch { /* network hiccup: try again on the next run */ }
      if (++done % 100 === 0) console.log(`  ${done} checked`);
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  console.log(`titles: ${found} found, ${gone} deleted videos marked unavailable`);
}

console.log('done.');
