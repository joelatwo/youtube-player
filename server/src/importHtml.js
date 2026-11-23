// Import pages saved from the browser ("Save page as" -> .htm), as an alternative to Takeout:
//   - My Activity YouTube history (myactivity.google.com/product/youtube)
//   - The Watch Later playlist (youtube.com/playlist?list=WL)
//   - All subscriptions (youtube.com/feed/channels)
// A saved page only holds what was loaded on screen. Re-importing a bigger save is fine:
// duplicates are skipped. Shorts and ads are left out of history.

import fs from 'node:fs';
import path from 'node:path';
import { nowIso, transaction } from './db.js';
import { isShort } from './shorts.js';
import { isSubscriptionsPage, parseSubscriptionsPage, addSubscriptions } from './subscriptions.js';

const decode = (s) => (s ?? '')
  .replace(/<[^>]+>/g, '')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#39;|&#x27;/g, "'").replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(n))
  .replace(/\s+/g, ' ').trim();

const parseDuration = (s) => {
  if (!/^\d+(:\d{2}){1,2}$/.test(s ?? '')) return null;
  return s.split(':').reduce((acc, p) => acc * 60 + Number(p), 0);
};

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

// "Today" / "Yesterday" / "November 19" / "November 19, 2025" + "8:06 AM" -> ISO time (local time zone)
function activityTime(heading, clock, saved) {
  const day = new Date(saved);
  day.setHours(0, 0, 0, 0);
  const h = heading.toLowerCase();
  if (h === 'yesterday') day.setDate(day.getDate() - 1);
  else if (h !== 'today') {
    const m = h.match(/^([a-z]+) (\d{1,2})(?:, (\d{4}))?$/);
    if (!m || !MONTHS.includes(m[1])) return null;
    day.setFullYear(m[3] ? Number(m[3]) : day.getFullYear(), MONTHS.indexOf(m[1]), Number(m[2]));
    if (!m[3] && day > saved) day.setFullYear(day.getFullYear() - 1);
  }
  const t = clock?.match(/(\d{1,2}):(\d{2})\s*([AP]M)/i);
  if (t) day.setHours((Number(t[1]) % 12) + (t[3].toUpperCase() === 'PM' ? 12 : 0), Number(t[2]));
  return day.toISOString();
}

export function parseActivityPage(html, saved) {
  const marks = [
    ...[...html.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/g)].map((m) => ({ at: m.index, heading: decode(m[1]) })),
    ...[...html.matchAll(/>(?:Watched|Searched for) <a /g)].map((m) => ({ at: m.index, entry: true })),
  ].sort((a, b) => a.at - b.at);

  const watched = [];
  const searches = [];
  const dropped = { shorts: 0, ads: 0 };
  let heading = null;
  marks.forEach((mark, i) => {
    if (!mark.entry) { heading = mark.heading; return; }
    const chunk = html.slice(mark.at, marks[i + 1]?.at ?? mark.at + 20000);
    const clock = chunk.match(/(\d{1,2}:\d{2}\s*[AP]M)\s*•/)?.[1];
    const at = heading && activityTime(heading, clock, saved);
    if (!at) return;
    const w = chunk.match(/>Watched <a href="https:\/\/www\.youtube\.com\/(?:watch\?v=|shorts\/)([\w-]{11})[^"]*"[^>]*>([\s\S]*?)<\/a>/);
    if (w) {
      const title = decode(w[2]);
      // The thumbnail's length badge: the first bare "m:ss" in the entry (the clock has AM/PM).
      const durationSec = parseDuration(chunk.match(/>\s*(\d{1,2}(?::\d\d){1,2})\s*</)?.[1]);
      // No length badge = an ad (YouTube doesn't always label them "From Google Ads").
      if (/From Google Ads/.test(chunk) || durationSec == null) { dropped.ads++; return; }
      if (isShort({ durationSec, title, url: w[0] })) { dropped.shorts++; return; }
      const ch = chunk.slice(w.index + w[0].length).match(/^\s*<\/div>\s*<div[^>]*>\s*<a href="https:\/\/www\.youtube\.com\/channel\/([\w-]+)"[^>]*>([\s\S]*?)<\/a>/);
      watched.push({ id: w[1], title, channelId: ch?.[1] ?? null, channelTitle: ch ? decode(ch[2]) : null, durationSec, at });
      return;
    }
    const s = chunk.match(/>Searched for <a [^>]*>([\s\S]*?)<\/a>/);
    if (s) searches.push({ query: decode(s[1]), at });
  });

  // Saved activity pages can contain the list twice; keep one copy of each entry.
  const unique = (list, key) => [...new Map(list.map((x) => [key(x), x])).values()];
  return {
    watched: unique(watched, (w) => `${w.id}|${w.at}`),
    searches: unique(searches, (s) => `${s.query}|${s.at}`),
    dropped,
  };
}

export function parseWatchLaterPage(html) {
  const parts = html.split('<ytd-playlist-video-renderer').slice(1);
  const seen = new Set();
  const videos = [];
  for (const part of parts) {
    const end = part.indexOf('</ytd-playlist-video-renderer>');
    const chunk = end >= 0 ? part.slice(0, end) : part;
    const id = chunk.match(/watch\?v=([\w-]{11})/)?.[1];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const titleTag = chunk.match(/<a[^>]*id="video-title"[^>]*>/)?.[0] ?? '';
    const title = decode(titleTag.match(/title="([^"]*)"/)?.[1]) ||
      decode(chunk.match(/id="video-title"[^>]*>([\s\S]*?)<\/a>/)?.[1]);
    const channelBlock = chunk.slice(Math.max(0, chunk.indexOf('<ytd-channel-name')));
    const ch = channelBlock.match(/<a[^>]*href="(?:https:\/\/www\.youtube\.com)?\/(channel\/[\w-]+|@[^"/?]+)[^"]*"[^>]*>([\s\S]*?)<\/a>/);
    const index = Number(decode(chunk.match(/id="index"[^>]*>([\s\S]*?)<\//)?.[1])) || videos.length + 1;
    videos.push({
      id,
      index,
      title: title || null,
      channelId: ch?.[1].startsWith('channel/') ? ch[1].slice(8) : null,
      channelTitle: ch ? decode(ch[2]) : null,
      durationSec: parseDuration(decode(chunk.match(/<badge-shape[^>]*>([\s\S]*?)<\/badge-shape>/)?.[1])),
      unavailable: /\[(Private|Deleted) video\]/i.test(title),
    });
  }
  return videos;
}

export function detectPage(html) {
  if (html.includes('<ytd-playlist-video-renderer')) return 'watch_later';
  if (/>Watched <a href="https:\/\/www\.youtube\.com\/(watch|shorts)/.test(html)) return 'history';
  if (isSubscriptionsPage(html)) return 'subscriptions';
  return null;
}

// Import one saved page. Returns a one-line summary, or null if the page isn't recognised.
export function importHtmlFile(db, file, { dryRun = false } = {}) {
  const html = fs.readFileSync(file, 'utf8');
  const saved = fs.statSync(file).mtime;
  const name = path.basename(file);
  const kind = detectPage(html);
  const now = nowIso();

  if (kind === 'watch_later') {
    const videos = parseWatchLaterPage(html);
    if (dryRun) return { kind, summary: `${name}: Watch Later, ${videos.length} videos`, sample: videos.slice(0, 5) };
    const insert = db.prepare(`
      INSERT INTO videos (id, title, channel_id, channel_title, duration_sec, source, state, added_at, updated_at)
      VALUES (:id, :title, :channelId, :channelTitle, :durationSec, 'watch_later', :state, :addedAt, :now)
      ON CONFLICT(id) DO UPDATE SET
        title = COALESCE(videos.title, excluded.title),
        channel_id = COALESCE(videos.channel_id, excluded.channel_id),
        channel_title = COALESCE(videos.channel_title, excluded.channel_title),
        duration_sec = COALESCE(videos.duration_sec, excluded.duration_sec)`);
    let added = 0;
    // Watch Later lists newest first and the page has no dates: space items a second apart to keep that order.
    transaction(db, () => videos.forEach((v) => {
      added += insert.run({
        id: v.id, title: v.title, channelId: v.channelId, channelTitle: v.channelTitle, durationSec: v.durationSec,
        state: v.unavailable ? 'unavailable' : 'backlog',
        addedAt: new Date(saved.getTime() - v.index * 1000).toISOString(),
        now,
      }).changes;
    }));
    return { kind, summary: `${name}: Watch Later, ${videos.length} videos on the page, ${added} rows written` };
  }

  if (kind === 'history') {
    const { watched, searches, dropped } = parseActivityPage(html, saved);
    const days = [...new Set(watched.map((w) => w.at.slice(0, 10)))].sort();
    const head = `${name}: history, ${watched.length} videos over ${days.length} days (${days[0] ?? '-'} to ${days.at(-1) ?? '-'}), ` +
      `${searches.length} searches; left out ${dropped.shorts} Shorts and ${dropped.ads} ads`;
    if (dryRun) return { kind, summary: head, sample: watched.slice(0, 5) };
    const insertHistory = db.prepare(`INSERT OR IGNORE INTO watch_history
      (video_id, title, channel_id, channel_title, duration_sec, product, watched_at) VALUES (?, ?, ?, ?, ?, 'YouTube', ?)`);
    const insertSearch = db.prepare('INSERT OR IGNORE INTO search_history (query, searched_at) VALUES (?, ?)');
    let added = 0;
    transaction(db, () => {
      watched.forEach((w) => { added += insertHistory.run(w.id, w.title, w.channelId, w.channelTitle, w.durationSec, w.at).changes; });
      searches.forEach((s) => insertSearch.run(s.query, s.at));
    });
    return { kind, summary: `${head}; ${added} new` };
  }

  if (kind === 'subscriptions') {
    const channels = parseSubscriptionsPage(html);
    const withId = channels.filter((c) => c.channelId).length;
    const head = `${name}: subscriptions, ${channels.length} channels (${channels.length - withId} to look up by handle on the next fetch)`;
    if (dryRun) return { kind, summary: head, sample: channels.slice(0, 5) };
    return { kind, summary: `${head}; ${addSubscriptions(db, channels)} new` };
  }

  return null;
}
