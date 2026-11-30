import { getSetting, nowIso } from './db.js';
import { isShort } from './shorts.js';

const DEFAULT_MIX = { backlog: 1, new: 3 };
const YOUTUBE_ORDER_WEIGHT = 0.7;

export function rowToDirection(row) {
  return {
    id: row.id,
    name: row.name,
    keywords: JSON.parse(row.keywords),
    channels: JSON.parse(row.channels),
    mix: { backlog: row.mix_backlog, new: row.mix_new },
    selected: !!row.selected,
  };
}

export function getSession(db) {
  const directions = db.prepare('SELECT * FROM directions WHERE selected = 1 ORDER BY name').all().map(rowToDirection);
  return { directions, mix: getSetting(db, 'mix', DEFAULT_MIX) };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Score a video against the selected directions. No directions selected = everything matches.
export function makeMatcher(directions) {
  if (!directions.length) return () => 1;
  const keywords = [...new Set(directions.flatMap((d) => d.keywords.map((k) => k.toLowerCase())))]
    .map((k) => new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(k)}($|[^\\p{L}\\p{N}])`, 'iu'));
  const channels = new Set(directions.flatMap((d) => d.channels.map((c) => c.toLowerCase())));
  return (v) => {
    const text = `${v.title ?? ''} ${v.channel_title ?? ''}`;
    let score = 0;
    for (const re of keywords) if (re.test(text)) score++;
    if (channels.has((v.channel_id ?? '').toLowerCase()) || channels.has((v.channel_title ?? '').toLowerCase())) score += 2;
    return score;
  };
}

function rank(rows, score, tiebreak) {
  return rows
    .map((v) => ({ ...v, score: score(v) }))
    .filter((v) => v.score > 0)
    .sort((a, b) => b.score - a.score || tiebreak(a, b));
}

// Interleave backlog and new videos by the mix ratio, e.g. 2:1 -> B B N B B N ...
export function interleave(backlog, fresh, mix, count) {
  const pattern = [...Array(mix.backlog).fill('backlog'), ...Array(mix.new).fill('new')];
  if (!pattern.length) return [];
  const lists = { backlog, new: fresh };
  const idx = { backlog: 0, new: 0 };
  const out = [];
  for (let step = 0; out.length < count; step++) {
    let from = pattern[step % pattern.length];
    const other = from === 'backlog' ? 'new' : 'backlog';
    if (idx[from] >= lists[from].length) {
      // Preferred side is empty: borrow from the other side, unless its slider weight is 0.
      if (mix[other] === 0 || idx[other] >= lists[other].length) break;
      from = other;
    }
    out.push({ ...lists[from][idx[from]++], from });
  }
  return out;
}

export function buildQueue(db, count = 5, excludeIds = []) {
  const { directions, mix } = getSession(db);
  const match = makeMatcher(directions);
  // Channels you subscribe to get a small boost, but only for videos that already fit a direction.
  const subs = db.prepare('SELECT channel_id, lower(title) title FROM subscriptions').all();
  const subIds = new Set(subs.map((r) => r.channel_id));
  const subTitles = new Set(subs.map((r) => r.title).filter(Boolean));
  const score = (v) => {
    const s = match(v);
    return s > 0 && (subIds.has(v.channel_id) || subTitles.has((v.channel_title ?? '').toLowerCase())) ? s + 1 : s;
  };
  const now = nowIso();
  const exclude = new Set(excludeIds);

  const backlogRows = db.prepare(`
    SELECT * FROM videos
    WHERE (state = 'backlog' AND (cooldown_until IS NULL OR cooldown_until <= :now))
       OR (state = 'rewatch' AND rewatch_at <= :now)
  `).all({ now }).filter((v) => !exclude.has(v.id));

  const freshRows = db.prepare(`
    SELECT * FROM videos
    WHERE state = 'candidate'
      AND (cooldown_until IS NULL OR cooldown_until <= :now)
      AND id NOT IN (SELECT video_id FROM watch_history)
  `).all({ now }).filter((v) => !exclude.has(v.id) && !isShort({ durationSec: v.duration_sec, title: v.title }));

  // Backlog: due rewatches first, then best match, fewest skips, oldest saved (clears the old pile).
  const backlog = rank(backlogRows, score, (a, b) =>
    (b.state === 'rewatch') - (a.state === 'rewatch') ||
    a.skip_count - b.skip_count ||
    a.added_at.localeCompare(b.added_at));

  // Blend YouTube's surfaced order with direction fit, favoring YouTube's ranking.
  const freshCandidates = freshRows.map((v) => ({ ...v, score: score(v) })).filter((v) => v.score > 0);
  const byDirection = [...freshCandidates].sort((a, b) =>
    b.score - a.score || b.seen_count - a.seen_count || b.updated_at.localeCompare(a.updated_at));
  const byYouTube = [...freshCandidates].sort((a, b) =>
    (a.recommendation_rank == null) - (b.recommendation_rank == null) ||
    (a.recommendation_rank ?? Infinity) - (b.recommendation_rank ?? Infinity) ||
    b.seen_count - a.seen_count || b.updated_at.localeCompare(a.updated_at));
  const directionRanks = new Map(byDirection.map((v, i) => [v.id, i]));
  const youtubeRanks = new Map(byYouTube.map((v, i) => [v.id, i]));
  const denominator = Math.max(1, freshCandidates.length - 1);
  const fresh = [...freshCandidates].sort((a, b) => {
    const blendedRank = (v) =>
      YOUTUBE_ORDER_WEIGHT * youtubeRanks.get(v.id) / denominator +
      (1 - YOUTUBE_ORDER_WEIGHT) * directionRanks.get(v.id) / denominator;
    return blendedRank(a) - blendedRank(b) ||
      b.seen_count - a.seen_count || b.updated_at.localeCompare(a.updated_at);
  });

  // Videos you dragged into place come first, in your order, while they are still available.
  // Skipping, removing or finishing one drops it from here, because it leaves the lists above.
  const byId = new Map([...backlog.map((v) => [v.id, { ...v, from: 'backlog' }]), ...fresh.map((v) => [v.id, { ...v, from: 'new' }])]);
  const pinned = getSetting(db, 'queue_order', []).map((id) => byId.get(id)).filter(Boolean).slice(0, count);
  const pinnedIds = new Set(pinned.map((v) => v.id));
  const rest = interleave(backlog.filter((v) => !pinnedIds.has(v.id)), fresh.filter((v) => !pinnedIds.has(v.id)), mix, count - pinned.length);

  return {
    directions: directions.map((d) => d.name),
    mix,
    available: { backlog: backlog.length, new: fresh.length },
    queue: [...pinned, ...rest],
  };
}
