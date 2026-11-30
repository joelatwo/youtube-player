import Fastify from 'fastify';
import { openDb, nowIso, addHours, transaction, getSetting, setSetting } from './db.js';
import { buildQueue, getSession, rowToDirection } from './queue.js';
import { keywordsFromText, cleanTitle } from './text.js';
import { isShort } from './shorts.js';
import { runReview } from './review.js';
import { writeAnalysis } from './analysis.js';
import { addSubscriptions, fetchSubscriptionFeeds } from './subscriptions.js';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './db.js';

const PORT = Number(process.env.PORT || 4600);
const SKIP_COOLDOWN_HOURS = 24;
const REWATCH_AFTER_DAYS = 14;
const VIDEO_ID = /^[\w-]{11}$/;

const db = openDb();
const app = Fastify({ logger: { level: process.env.LOG_LEVEL || 'info' } });

// Firefox can apply CORS to the extension's requests (for example when its host permission
// is not granted), so allow the extension's own origins explicitly. Web pages stay blocked.
const EXTENSION_ORIGIN = /^(moz|chrome)-extension:\/\//;
app.addHook('onRequest', (req, reply, done) => {
  const origin = req.headers.origin;
  if (origin && EXTENSION_ORIGIN.test(origin)) {
    reply.header('access-control-allow-origin', origin);
    reply.header('vary', 'Origin');
    if (req.method === 'OPTIONS') {
      reply
        .header('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE')
        .header('access-control-allow-headers', 'content-type')
        .header('access-control-max-age', '86400')
        .code(204)
        .send();
      return;
    }
  }
  done();
});

const meta = (v = {}) => ({
  id: v.id,
  title: cleanTitle(v.title ?? null, v.channelTitle ?? null),
  channelId: v.channelId ?? null,
  channelTitle: v.channelTitle ?? null,
  durationSec: Number.isFinite(v.durationSec) ? Math.round(v.durationSec) : null,
});

const COALESCE_META = `
  title = COALESCE(excluded.title, title),
  channel_id = COALESCE(excluded.channel_id, channel_id),
  channel_title = COALESCE(excluded.channel_title, channel_title),
  duration_sec = COALESCE(excluded.duration_sec, duration_sec),
  updated_at = excluded.updated_at`;

// Explicit save (the + button): always lands in the backlog, even if removed earlier.
const saveVideo = db.prepare(`
  INSERT INTO videos (id, title, channel_id, channel_title, duration_sec, source, state, added_at, updated_at)
  VALUES (:id, :title, :channelId, :channelTitle, :durationSec, 'saved', 'backlog', :now, :now)
  ON CONFLICT(id) DO UPDATE SET state = 'backlog', cooldown_until = NULL, ${COALESCE_META}`);

// A recommendation YouTube showed you: new ones become candidates, known ones just get counted.
const seenVideo = db.prepare(`
  INSERT INTO videos (id, title, channel_id, channel_title, duration_sec, source, state, added_at, updated_at, seen_count, recommendation_rank)
  VALUES (:id, :title, :channelId, :channelTitle, :durationSec, 'youtube', 'candidate', :now, :now, 1, :recommendationRank)
  ON CONFLICT(id) DO UPDATE SET seen_count = seen_count + 1,
    recommendation_rank = COALESCE(excluded.recommendation_rank, videos.recommendation_rank), ${COALESCE_META}`);

const getVideo = db.prepare('SELECT * FROM videos WHERE id = ?');
const logEvent = db.prepare('INSERT INTO events (video_id, action, at) VALUES (?, ?, ?)');
const addHistory = db.prepare(`INSERT OR IGNORE INTO watch_history
  (video_id, title, channel_id, channel_title, duration_sec, product, watched_at) VALUES (?, ?, ?, ?, ?, 'YouTube', ?)`);
const shortOf = (v) => isShort({ durationSec: v.duration_sec ?? v.durationSec, title: v.title, url: v.url }) || v.isShort === true;

const ACTIONS = {
  done: (v, now) => (v.state === 'rewatch' && v.rewatch_at > now
    ? { watched_at: now }                        // marked "watch again" while playing: keep it
    : { state: 'watched', watched_at: now }),
  skip: (v, now) => ({
    state: v.state === 'candidate' ? 'candidate' : 'backlog',
    skip_count: v.skip_count + 1,
    cooldown_until: addHours(now, SKIP_COOLDOWN_HOURS),
  }),
  remove: () => ({ state: 'removed' }),
  rewatch: (v, now) => ({ state: 'rewatch', rewatch_at: addHours(now, REWATCH_AFTER_DAYS * 24) }),
  save: () => ({ state: 'backlog', cooldown_until: null }),
  keep: () => ({}),
};

function applyAction(id, action, body, now) {
  if (!getVideo.get(id)) seenVideo.run({ ...meta({ ...body, id }), recommendationRank: null, now });
  const video = getVideo.get(id);
  const changes = { ...ACTIONS[action](video, now), updated_at: now };
  const cols = Object.keys(changes);
  db.prepare(`UPDATE videos SET ${cols.map((c) => `${c} = :${c}`).join(', ')} WHERE id = :id`)
    .run({ ...changes, id });
  logEvent.run(id, action, now);
  const updated = getVideo.get(id);
  // Marking a video done adds it to watch history, so analysis stays current without new imports.
  if (action === 'done' && !shortOf(updated)) {
    addHistory.run(id, updated.title, updated.channel_id, updated.channel_title, updated.duration_sec, now);
  }
  return updated;
}

function directionFromBody(body) {
  const name = String(body.name ?? '').trim();
  return {
    name,
    keywords: JSON.stringify(body.keywords ?? keywordsFromText(name)),
    channels: JSON.stringify(body.channels ?? []),
  };
}

// ---------- routes ----------

app.get('/api/health', async () => ({ ok: true }));

app.get('/api/queue', async (req) => {
  const count = Math.min(Number(req.query.count) || 5, 50);
  const exclude = String(req.query.exclude ?? '').split(',').filter(Boolean);
  return buildQueue(db, count, exclude);
});

// Order you dragged the Up next list into: [id, ...]. Cleared when the session changes.
app.put('/api/queue/order', async (req) => {
  const ids = (req.body?.ids ?? []).filter((id) => VIDEO_ID.test(id ?? '')).slice(0, 50);
  setSetting(db, 'queue_order', ids);
  return { saved: ids.length };
});

app.get('/api/videos', async (req) => {
  const { state, limit = 100 } = req.query;
  return state
    ? db.prepare('SELECT * FROM videos WHERE state = ? ORDER BY updated_at DESC LIMIT ?').all(state, Number(limit))
    : db.prepare('SELECT * FROM videos ORDER BY updated_at DESC LIMIT ?').all(Number(limit));
});

app.get('/api/videos/:id', async (req, reply) => getVideo.get(req.params.id) ?? reply.code(404).send({ error: 'not found' }));

app.post('/api/videos', async (req, reply) => {
  const body = req.body ?? {};
  if (!VIDEO_ID.test(body.id ?? '')) return reply.code(400).send({ error: 'invalid video id' });
  const now = nowIso();
  saveVideo.run({ ...meta(body), now });
  logEvent.run(body.id, 'save', now);
  return getVideo.get(body.id);
});

// Batch of recommendations scraped from the YouTube page you are on.
app.post('/api/recommendations', async (req) => {
  const all = (req.body?.videos ?? []).filter((v) => VIDEO_ID.test(v.id ?? ''));
  const videos = all.filter((v) => !shortOf(v)); // Shorts are never kept
  const now = nowIso();
  transaction(db, () => videos.forEach((v, index) => seenVideo.run({
    ...meta(v), recommendationRank: Number.isInteger(v.recommendationRank) ? v.recommendationRank : index, now,
  })));
  return { received: videos.length, ignoredShorts: all.length - videos.length };
});

app.post('/api/videos/:id/action', async (req, reply) => {
  const { id } = req.params;
  const action = req.body?.action;
  if (!VIDEO_ID.test(id)) return reply.code(400).send({ error: 'invalid video id' });
  if (!ACTIONS[action]) return reply.code(400).send({ error: `action must be one of ${Object.keys(ACTIONS).join(', ')}` });
  return transaction(db, () => applyAction(id, action, req.body, nowIso()));
});

app.post('/api/videos/:id/started', async (req, reply) => {
  const { id } = req.params;
  if (!VIDEO_ID.test(id)) return reply.code(400).send({ error: 'invalid video id' });
  return transaction(db, () => {
    const video = getVideo.get(id);
    if (video?.state === 'watched') return { started: true, video };
    return { started: true, video: applyAction(id, 'done', req.body, nowIso()) };
  });
});

// Several decisions at once, e.g. from the check-in modal: [{ id, action }]
app.post('/api/decisions', async (req) => {
  const decisions = (req.body?.decisions ?? []).filter((d) => VIDEO_ID.test(d.id ?? '') && ACTIONS[d.action]);
  const now = nowIso();
  transaction(db, () => decisions.forEach((d) => applyAction(d.id, d.action, d, now)));
  return { applied: decisions.length };
});

app.get('/api/directions', async () =>
  db.prepare('SELECT * FROM directions ORDER BY name').all().map(rowToDirection));

app.post('/api/directions', async (req, reply) => {
  const d = directionFromBody(req.body ?? {});
  if (!d.name) return reply.code(400).send({ error: 'name required' });
  db.prepare(`INSERT INTO directions (name, keywords, channels, created_at) VALUES (:name, :keywords, :channels, :now)
              ON CONFLICT(name) DO NOTHING`).run({ ...d, now: nowIso() });
  return rowToDirection(db.prepare('SELECT * FROM directions WHERE name = ?').get(d.name));
});

app.patch('/api/directions/:id', async (req, reply) => {
  const row = db.prepare('SELECT * FROM directions WHERE id = ?').get(Number(req.params.id));
  if (!row) return reply.code(404).send({ error: 'not found' });
  const b = req.body ?? {};
  db.prepare('UPDATE directions SET name = ?, keywords = ?, channels = ? WHERE id = ?').run(
    b.name ?? row.name,
    b.keywords ? JSON.stringify(b.keywords) : row.keywords,
    b.channels ? JSON.stringify(b.channels) : row.channels,
    row.id,
  );
  return rowToDirection(db.prepare('SELECT * FROM directions WHERE id = ?').get(row.id));
});

app.delete('/api/directions/:id', async (req) => {
  db.prepare('DELETE FROM directions WHERE id = ?').run(Number(req.params.id));
  return { ok: true };
});

app.get('/api/session', async () => getSession(db));

// Set the session: which directions are ticked, plus the mix slider.
// Without a mix, the first ticked direction's remembered mix is used.
app.put('/api/session', async (req) => {
  const ids = (req.body?.directionIds ?? []).map(Number);
  const sessionKey = (x) => JSON.stringify([x.directions.map((d) => d.id).sort(), x.mix]);
  const before = sessionKey(getSession(db));
  transaction(db, () => {
    db.prepare('UPDATE directions SET selected = 0').run();
    const select = db.prepare('UPDATE directions SET selected = 1 WHERE id = ?');
    ids.forEach((id) => select.run(id));

    let mix = req.body?.mix;
    if (!mix && ids.length) {
      const first = db.prepare('SELECT mix_backlog, mix_new FROM directions WHERE id = ?').get(ids[0]);
      if (first) mix = { backlog: first.mix_backlog, new: first.mix_new };
    }
    if (mix) {
      mix = { backlog: Math.max(0, Math.min(3, Number(mix.backlog))), new: Math.max(0, Math.min(3, Number(mix.new))) };
      setSetting(db, 'mix', mix);
      const remember = db.prepare('UPDATE directions SET mix_backlog = ?, mix_new = ? WHERE id = ?');
      ids.forEach((id) => remember.run(mix.backlog, mix.new, id));
    }
  });
  const after = getSession(db);
  // A new direction or mix starts from a fresh order; re-applying the same one keeps your drags.
  if (sessionKey(after) !== before) setSetting(db, 'queue_order', []);
  return after;
});

// Data for the check-in modal's Decisions section.
app.get('/api/checkin', async () => {
  const { queue } = buildQueue(db, 20);
  return {
    session: getSession(db),
    directions: db.prepare('SELECT * FROM directions ORDER BY name').all().map(rowToDirection),
    decisions: [
      ...db.prepare(`SELECT *, 'skipped' AS reason FROM videos WHERE state = 'backlog' AND skip_count >= 2
                     ORDER BY skip_count DESC, updated_at DESC LIMIT 3`).all(),
      ...queue.filter((v) => v.from === 'new').slice(0, 2).map((v) => ({ ...v, reason: 'new' })),
    ],
  };
});

app.get('/api/analysis', async (req, reply) => {
  const file = path.join(DATA_DIR, 'analysis.md');
  if (!fs.existsSync(file)) writeAnalysis(db);
  reply.type('text/markdown; charset=utf-8');
  return fs.readFileSync(file, 'utf8');
});

// The manual review (same as `npm run review`): imports the inbox, reviews videos watched since
// the last review, rebuilds the report. Nothing runs on a schedule. Body: { days } or { all: true }.
// Channels seen on youtube.com/feed/channels: [{ channelId?, handle?, title }]. Adds, never removes.
app.post('/api/subscriptions', async (req) => {
  const channels = (req.body?.channels ?? []).filter((c) => /^UC[\w-]{22}$/.test(c.channelId ?? '') || /^@[^/\s?]+$/.test(c.handle ?? ''));
  return { received: channels.length, added: addSubscriptions(db, channels) };
});

app.get('/api/subscriptions', async () => ({
  fetchedAt: getSetting(db, 'feeds_fetched_at', null),
  channels: db.prepare('SELECT * FROM subscriptions ORDER BY title COLLATE NOCASE').all(),
}));

// Check subscribed channels for new uploads. Skipped if done in the last 30 minutes, unless force.
let feedRun = null;
app.post('/api/subscriptions/fetch', async (req) => {
  const last = getSetting(db, 'feeds_fetched_at', null);
  if (!req.body?.force && last && Date.now() - new Date(last).getTime() < 30 * 60_000) return { skipped: true, fetchedAt: last };
  feedRun ??= fetchSubscriptionFeeds(db).finally(() => { feedRun = null; });
  return feedRun;
});

app.post('/api/review', async (req) => {
  const { report, reviewed, uncovered } = runReview(db, { days: Number(req.body?.days) || null, all: req.body?.all === true });
  return { reviewed, uncovered, report };
});

app.listen({ port: PORT, host: '0.0.0.0' }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
