import { getSetting, nowIso } from './db.js';
import { isShort } from './shorts.js';
import { generateTags } from './tags.js';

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
  const availableTags = new Map(getTags(db).map((tag) => [tag.id, tag]));
  const selectedIds = getSetting(db, 'selected_tags', []);
  const tags = selectedIds.map((id) => availableTags.get(id)).filter(Boolean);
  return { tags, mix: getSetting(db, 'mix', DEFAULT_MIX) };
}

export function getTags(db) {
  const now = nowIso();
  const saved = db.prepare(`
    SELECT title, channel_title FROM videos
    WHERE state = 'backlog' OR (state = 'rewatch' AND rewatch_at <= ?)
  `).all(now);
  return generateTags(saved);
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Score a video against one curated direction, for historical review reports.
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

export function makeTagMatcher(tags) {
  if (!tags.length) return () => 1;
  const patterns = tags.map((tag) =>
    new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(tag)}($|[^\\p{L}\\p{N}])`, 'iu'));
  return (video) => {
    const text = `${video.title ?? ''} ${video.channel_title ?? ''}`;
    return patterns.filter((pattern) => pattern.test(text)).length;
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
  const { tags, mix } = getSession(db);
  const score = makeTagMatcher(tags.map((tag) => tag.name));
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
      AND source = 'youtube'
      AND (cooldown_until IS NULL OR cooldown_until <= :now)
      AND id NOT IN (SELECT video_id FROM watch_history)
  `).all({ now }).filter((v) => !exclude.has(v.id) && !isShort({ durationSec: v.duration_sec, title: v.title }));

  // Backlog: due rewatches first, then best match, fewest skips, oldest saved (clears the old pile).
  const backlog = rank(backlogRows, score, (a, b) =>
    (b.state === 'rewatch') - (a.state === 'rewatch') ||
    a.skip_count - b.skip_count ||
    a.added_at.localeCompare(b.added_at));

  // Blend YouTube's surfaced order with tag fit, favoring YouTube's ranking.
  const freshCandidates = freshRows.map((v) => ({ ...v, score: score(v) })).filter((v) => v.score > 0);
  const byTag = [...freshCandidates].sort((a, b) =>
    b.score - a.score || b.seen_count - a.seen_count || b.updated_at.localeCompare(a.updated_at));
  const byYouTube = [...freshCandidates].sort((a, b) =>
    (a.recommendation_rank == null) - (b.recommendation_rank == null) ||
    (a.recommendation_rank ?? Infinity) - (b.recommendation_rank ?? Infinity) ||
    b.seen_count - a.seen_count || b.updated_at.localeCompare(a.updated_at));
  const tagRanks = new Map(byTag.map((v, i) => [v.id, i]));
  const youtubeRanks = new Map(byYouTube.map((v, i) => [v.id, i]));
  const denominator = Math.max(1, freshCandidates.length - 1);
  const fresh = [...freshCandidates].sort((a, b) => {
    const blendedRank = (v) =>
      YOUTUBE_ORDER_WEIGHT * youtubeRanks.get(v.id) / denominator +
      (1 - YOUTUBE_ORDER_WEIGHT) * tagRanks.get(v.id) / denominator;
    return blendedRank(a) - blendedRank(b) ||
      b.seen_count - a.seen_count || b.updated_at.localeCompare(a.updated_at);
  });

  // Videos you dragged into place come first, in your order, while they are still available.
  // Skipping, removing or finishing one drops it from here, because it leaves the lists above.
  const byId = new Map([...backlog.map((v) => [v.id, { ...v, from: 'backlog' }]), ...fresh.map((v) => [v.id, { ...v, from: 'new' }])]);
  const pinned = getSetting(db, 'queue_order', [])
    .map((id) => byId.get(id))
    .filter((video) => video && mix[video.from] > 0)
    .slice(0, count);
  const pinnedIds = new Set(pinned.map((v) => v.id));
  const rest = interleave(backlog.filter((v) => !pinnedIds.has(v.id)), fresh.filter((v) => !pinnedIds.has(v.id)), mix, count - pinned.length);

  return {
    tags: tags.map((tag) => tag.name),
    mix,
    available: { backlog: backlog.length, new: fresh.length },
    queue: [...pinned, ...rest],
  };
}
