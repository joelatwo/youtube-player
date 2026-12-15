import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-queue-test-'));
process.env.DATA_DIR = dataDir;

const { openDb, setSetting } = await import('../src/db.js');
const { buildQueue, getTags, interleave } = await import('../src/queue.js');
const db = openDb();

after(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('blends YouTube order with saved-topic fit and excludes subscription-feed candidates', () => {
  const now = new Date().toISOString();
  const addVideo = db.prepare(`INSERT INTO videos
    (id, title, source, state, added_at, updated_at, seen_count, recommendation_rank, channel_title)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const videos = [
    ['AAAAAAAAAAA', 'topic', 'youtube', 'candidate', 1, 0, null],
    ['BBBBBBBBBBB', 'topic deep beginner', 'youtube', 'candidate', 0, 1, null],
    ['CCCCCCCCCCC', 'topic deep', 'youtube', 'candidate', 0, 2, null],
    ['DDDDDDDDDDD', 'topic', 'youtube', 'candidate', 3, 3, null],
    ['EEEEEEEEEEE', 'topic', 'youtube', 'candidate', 2, 4, null],
    ['FFFFFFFFFFF', 'topic deep beginner', 'saved', 'backlog', 0, null, 'Saved channel'],
    ['GGGGGGGGGGG', 'subscriptiononlytopic', 'rss', 'candidate', 0, 0, null],
    ['HHHHHHHHHHH', 'unrelated documentary', 'youtube', 'candidate', 0, 5, null],
  ];
  videos.forEach(([id, title, source, state, seenCount, rank, channelTitle]) =>
    addVideo.run(id, title, source, state, now, now, seenCount, rank, channelTitle));

  setSetting(db, 'selected_tags', ['topic', 'deep', 'beginner']);
  const result = buildQueue(db, 4);
  assert.deepEqual(result.mix, { backlog: 1, new: 3 });
  assert.equal(result.available.new, 5);
  assert.ok(getTags(db).some((tag) => tag.id === 'saved channel'));
  assert.ok(!getTags(db).some((tag) => tag.id === 'subscriptiononlytopic'));
  assert.deepEqual(result.tags, ['Topic', 'Deep', 'Beginner']);
  assert.deepEqual(result.queue.filter((video) => video.from === 'backlog').map((video) => video.id), ['FFFFFFFFFFF']);
  assert.deepEqual(result.queue.filter((video) => video.from === 'new').map((video) => video.id).sort(), [
    'AAAAAAAAAAA', 'BBBBBBBBBBB', 'CCCCCCCCCCC',
  ]);

  setSetting(db, 'selected_tags', []);
  assert.equal(buildQueue(db, 10).available.new, 6);

  setSetting(db, 'queue_order', ['FFFFFFFFFFF']);
  setSetting(db, 'mix', { backlog: 0, new: 3 });
  const newOnly = buildQueue(db, 10);
  assert.ok(newOnly.queue.length > 0);
  assert.ok(newOnly.queue.every((video) => video.from === 'new'));
});

test('builds a 12-video ratio bag and cycles saved videos through recent, random and old picks', () => {
  const now = Date.now();
  const addVideo = db.prepare(`INSERT INTO videos
    (id, title, source, state, added_at, updated_at, seen_count, recommendation_rank)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?)`);
  const savedIds = Array.from({ length: 10 }, (_, i) => `S${String(i).padStart(10, '0')}`);
  const freshIds = Array.from({ length: 12 }, (_, i) => `T${String(i).padStart(10, '0')}`);

  savedIds.forEach((id, i) => {
    const added = new Date(now + i * 1000).toISOString();
    addVideo.run(id, `topic saved ${i}`, 'saved', 'backlog', added, added, null);
  });
  freshIds.forEach((id, i) => addVideo.run(
    id, 'topic recommendation', 'youtube', 'candidate',
    new Date(now).toISOString(), new Date(now).toISOString(), i,
  ));
  setSetting(db, 'selected_tags', ['topic']);
  setSetting(db, 'mix', { backlog: 1, new: 3 });

  const excludeExisting = [
    'AAAAAAAAAAA', 'BBBBBBBBBBB', 'CCCCCCCCCCC', 'DDDDDDDDDDD',
    'EEEEEEEEEEE', 'FFFFFFFFFFF', 'GGGGGGGGGGG', 'HHHHHHHHHHH',
  ];
  const mixed = buildQueue(db, 12, excludeExisting);
  assert.equal(mixed.queue.length, 12);
  assert.equal(mixed.queue.filter((video) => video.from === 'new').length, 9);
  assert.equal(mixed.queue.filter((video) => video.from === 'backlog').length, 3);

  setSetting(db, 'mix', { backlog: 3, new: 0 });
  const saved = buildQueue(db, 10, [...excludeExisting, ...freshIds, 'FFFFFFFFFFF']);
  const savedIdsInQueue = new Set(saved.queue.map((video) => video.id));
  assert.equal(savedIdsInQueue.size, 10);
  assert.ok(savedIds.slice(5).every((id) => savedIdsInQueue.has(id)));
  assert.ok(savedIds.slice(0, 2).every((id) => savedIdsInQueue.has(id)));
  assert.ok(savedIds.slice(2, 5).every((id) => savedIdsInQueue.has(id)));
});

test('shuffles the source ratio across the whole queue bag', () => {
  const originalRandom = Math.random;
  const values = [0, 0.3, 0.7, 0.95];
  let index = 0;
  Math.random = () => values[index++ % values.length];
  try {
    const queue = interleave(
      Array.from({ length: 3 }, (_, i) => ({ id: `saved-${i}` })),
      Array.from({ length: 9 }, (_, i) => ({ id: `new-${i}` })),
      { backlog: 1, new: 3 },
      12,
    );
    assert.equal(queue.map((video) => video.from === 'backlog' ? 'B' : 'N').join(''), 'NBNNNNBNNNNB');
  } finally {
    Math.random = originalRandom;
  }
});
