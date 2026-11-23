// Subscriptions: import the list, then read each channel's public uploads feed for new videos.
//
// The list comes from a saved "All subscriptions" page (youtube.com/feed/channels), from Takeout's
// subscriptions.csv, or from the extension when you open that page. Feeds need the channel id
// (UC...); a channel known only by its @handle is stored as "@handle" until the first fetch
// looks its id up on the channel page.

import { nowIso, transaction } from './db.js';
import { isShort } from './shorts.js';

const FEED_MAX_AGE_DAYS = 45;
const CONCURRENCY = 8;
const UA = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'accept-language': 'en-US,en;q=0.9' };

const decodeEntities = (s) => s
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

const jsonString = (s) => { try { return JSON.parse(`"${s}"`); } catch { return s; } };

export const isSubscriptionsPage = (html) => html.includes('<ytd-channel-renderer');

// Channels from a saved subscriptions page: [{ channelId, handle, title }].
export function parseSubscriptionsPage(html) {
  const byHandle = new Map();
  const add = (c) => {
    const key = (c.handle ?? c.channelId).toLowerCase();
    byHandle.set(key, { ...byHandle.get(key), ...Object.fromEntries(Object.entries(c).filter(([, v]) => v)) });
  };
  // The page's embedded data has the id, name and handle for the channels it loaded first.
  for (const m of html.matchAll(/"channelRenderer":\{"channelId":"(UC[\w-]{22})","title":\{"simpleText":"((?:[^"\\]|\\.)*)"\}/g)) {
    const tail = html.slice(m.index, m.index + 3000);
    const handle = tail.match(/"canonicalBaseUrl":"\/(@[^"]+)"/)?.[1];
    add({ channelId: m[1], title: jsonString(m[2]), handle: handle ? decodeURIComponent(handle) : null });
  }
  // The rendered list has every channel you scrolled to, with name and handle (or /channel/ link).
  for (const block of html.split('<ytd-channel-renderer').slice(1)) {
    const href = block.match(/id="main-link" href="https:\/\/www\.youtube\.com\/(@[^"/?]+|channel\/UC[\w-]{22})"/)?.[1];
    if (!href) continue;
    const title = block.match(/<yt-formatted-string id="text"[^>]*>([^<]+)</)?.[1];
    const ids = href.startsWith('@') ? { handle: decodeURIComponent(href) } : { channelId: href.slice(8) };
    add({ ...ids, title: title ? decodeEntities(title.trim()) : null });
  }
  return [...byHandle.values()];
}

// Add channels (never removes: a saved page may not hold the whole list). Returns how many were new.
export function addSubscriptions(db, channels) {
  const now = nowIso();
  const byHandle = db.prepare('SELECT channel_id FROM subscriptions WHERE lower(handle) = lower(?)');
  const insert = db.prepare(`INSERT INTO subscriptions (channel_id, handle, title, url, added_at) VALUES (:id, :handle, :title, :url, :now)
    ON CONFLICT(channel_id) DO UPDATE SET handle = COALESCE(excluded.handle, handle), title = COALESCE(excluded.title, title)`);
  const dropPlaceholder = db.prepare("DELETE FROM subscriptions WHERE channel_id = ? AND channel_id LIKE '@%'");
  let added = 0;
  transaction(db, () => {
    for (const c of channels) {
      if (!c.channelId && !c.handle) continue;
      const existing = c.handle ? byHandle.get(c.handle)?.channel_id : null;
      if (c.channelId && existing?.startsWith('@')) dropPlaceholder.run(existing); // now we know its id
      else if (!c.channelId && existing) continue; // already known
      const id = c.channelId ?? c.handle;
      const url = c.channelId ? `https://www.youtube.com/channel/${c.channelId}` : `https://www.youtube.com/${c.handle}`;
      const before = db.prepare('SELECT 1 FROM subscriptions WHERE channel_id = ?').get(id);
      insert.run({ id, handle: c.handle ?? null, title: c.title ?? null, url, now });
      if (!before && !existing) added++;
    }
  });
  return added;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

// Look up the UC... id for channels stored by handle.
async function resolveHandles(db) {
  const pending = db.prepare("SELECT channel_id handle FROM subscriptions WHERE channel_id LIKE '@%'").all();
  const failed = [];
  await mapLimit(pending, CONCURRENCY, async ({ handle }) => {
    try {
      const res = await fetch(`https://www.youtube.com/${encodeURIComponent(handle).replace('%40', '@')}`, { headers: UA });
      const html = await res.text();
      const id = html.match(/"externalId":"(UC[\w-]{22})"/)?.[1] ?? html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/)?.[1];
      if (!id) throw new Error(`no channel id (HTTP ${res.status})`);
      transaction(db, () => {
        const row = db.prepare('SELECT * FROM subscriptions WHERE channel_id = ?').get(handle);
        db.prepare('DELETE FROM subscriptions WHERE channel_id = ?').run(handle);
        db.prepare(`INSERT INTO subscriptions (channel_id, handle, title, url, added_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(channel_id) DO UPDATE SET handle = COALESCE(handle, excluded.handle)`)
          .run(id, handle, row.title, `https://www.youtube.com/channel/${id}`, row.added_at);
      });
    } catch (err) {
      failed.push(`${handle}: ${err.message}`);
      db.prepare('UPDATE subscriptions SET last_error = ? WHERE channel_id = ?').run(err.message, handle);
    }
  });
  return { resolved: pending.length - failed.length, failed };
}

// Entries of a channel's uploads feed (the latest 15).
export function parseFeed(xml) {
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, e]) => {
    const get = (re) => e.match(re)?.[1];
    return {
      id: get(/<yt:videoId>([\w-]{11})<\/yt:videoId>/),
      channelId: get(/<yt:channelId>(UC[\w-]{22})<\/yt:channelId>/),
      title: decodeEntities(get(/<title>([\s\S]*?)<\/title>/) ?? ''),
      channelTitle: decodeEntities(get(/<author>\s*<name>([\s\S]*?)<\/name>/) ?? ''),
      url: get(/<link rel="alternate" href="([^"]+)"/),
      published: get(/<published>([^<]+)<\/published>/),
      views: Number(get(/<media:statistics views="(\d+)"/) ?? NaN),
    };
  }).filter((v) => v.id);
}

// Check every subscribed channel's feed. New uploads from the last 45 days become "new" candidates;
// videos already known keep their state. Returns a summary.
export async function fetchSubscriptionFeeds(db, { maxAgeDays = FEED_MAX_AGE_DAYS } = {}) {
  const startedAt = Date.now();
  const handles = await resolveHandles(db);
  const channels = db.prepare("SELECT channel_id, title FROM subscriptions WHERE channel_id LIKE 'UC%'").all();
  const cutoff = new Date(Date.now() - maxAgeDays * 86400_000).toISOString();
  const now = nowIso();
  // updated_at = upload time, so the newest uploads rank first among equal matches.
  const insert = db.prepare(`INSERT INTO videos (id, title, channel_id, channel_title, source, state, added_at, updated_at, seen_count)
    VALUES (:id, :title, :channelId, :channelTitle, 'rss', 'candidate', :published, :published, 0)
    ON CONFLICT(id) DO UPDATE SET channel_id = COALESCE(channel_id, excluded.channel_id)`);
  const known = db.prepare('SELECT 1 FROM videos WHERE id = ?');
  const markOk = db.prepare('UPDATE subscriptions SET fetched_at = ?, last_error = NULL WHERE channel_id = ?');
  const markErr = db.prepare('UPDATE subscriptions SET last_error = ? WHERE channel_id = ?');
  let added = 0, shorts = 0, failed = [];

  await mapLimit(channels, CONCURRENCY, async (c) => {
    try {
      const res = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${c.channel_id}`, { headers: UA });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const entries = parseFeed(await res.text());
      transaction(db, () => {
        for (const v of entries) {
          if (!v.published || v.published < cutoff) continue;
          if (v.views === 0) continue; // an upcoming premiere or stream; it will show up once it is out
          if (isShort({ title: v.title, url: v.url })) { shorts++; continue; }
          if (known.get(v.id)) continue;
          insert.run({ id: v.id, title: v.title, channelId: v.channelId ?? c.channel_id, channelTitle: v.channelTitle || c.title, published: v.published });
          added++;
        }
        markOk.run(now, c.channel_id);
      });
    } catch (err) {
      failed.push(`${c.title ?? c.channel_id}: ${err.message}`);
      markErr.run(err.message, c.channel_id);
    }
  });

  const result = {
    channels: channels.length, added, skippedShorts: shorts,
    failed: [...handles.failed, ...failed], seconds: Math.round((Date.now() - startedAt) / 100) / 10,
  };
  db.prepare("INSERT INTO settings (key, value) VALUES ('feeds_fetched_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(JSON.stringify(now));
  return result;
}
