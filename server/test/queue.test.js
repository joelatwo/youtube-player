import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-queue-test-'));
process.env.DATA_DIR = dataDir;

const { openDb } = await import('../src/db.js');
const { buildQueue } = await import('../src/queue.js');
const db = openDb();

after(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('blends YouTube order with direction fit and defaults to three new per saved video', () => {
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO directions (name, keywords, channels, selected, created_at)
    VALUES ('Topic', '["topic","deep","beginner"]', '[]', 1, ?)`).run(now);
  const addVideo = db.prepare(`INSERT INTO videos
    (id, title, source, state, added_at, updated_at, seen_count, recommendation_rank)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const videos = [
    ['AAAAAAAAAAA', 'topic', 'youtube', 'candidate', 1, 0],
    ['BBBBBBBBBBB', 'topic deep beginner', 'youtube', 'candidate', 0, 1],
    ['CCCCCCCCCCC', 'topic deep', 'youtube', 'candidate', 0, 2],
    ['DDDDDDDDDDD', 'topic', 'youtube', 'candidate', 3, 3],
    ['EEEEEEEEEEE', 'topic', 'youtube', 'candidate', 2, 4],
    ['FFFFFFFFFFF', 'topic', 'saved', 'backlog', 0, null],
  ];
  videos.forEach(([id, title, source, state, seenCount, rank]) =>
    addVideo.run(id, title, source, state, now, now, seenCount, rank));

  const result = buildQueue(db, 4);
  assert.deepEqual(result.mix, { backlog: 1, new: 3 });
  assert.deepEqual(result.queue.map((video) => video.from), ['backlog', 'new', 'new', 'new']);
  assert.deepEqual(result.queue.map((video) => video.id), [
    'FFFFFFFFFFF', 'BBBBBBBBBBB', 'AAAAAAAAAAA', 'CCCCCCCCCCC',
  ]);
});
