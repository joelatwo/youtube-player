import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-queue-test-'));
process.env.DATA_DIR = dataDir;

const { openDb, setSetting } = await import('../src/db.js');
const { buildQueue, getTags } = await import('../src/queue.js');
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
  assert.deepEqual(result.queue.map((video) => video.from), ['backlog', 'new', 'new', 'new']);
  assert.deepEqual(result.queue.map((video) => video.id), [
    'FFFFFFFFFFF', 'BBBBBBBBBBB', 'AAAAAAAAAAA', 'CCCCCCCCCCC',
  ]);

  setSetting(db, 'selected_tags', []);
  assert.equal(buildQueue(db, 10).available.new, 6);

  setSetting(db, 'queue_order', ['FFFFFFFFFFF']);
  setSetting(db, 'mix', { backlog: 0, new: 3 });
  const newOnly = buildQueue(db, 10);
  assert.ok(newOnly.queue.length > 0);
  assert.ok(newOnly.queue.every((video) => video.from === 'new'));
});
