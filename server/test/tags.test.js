import test from 'node:test';
import assert from 'node:assert/strict';
import { generateTags } from '../src/tags.js';

test('generates normalized title phrases and channel tags with per-video counts', () => {
  const tags = generateTags([
    { title: 'Board Game Design for Beginners', channel_title: 'Game Studio' },
    { title: 'Board Game Design: Start Here', channel_title: 'Game Studio' },
    { title: 'Something Else', channel_title: 'Other Studio' },
  ]);

  assert.deepEqual(tags.find((tag) => tag.id === 'board game design'), {
    id: 'board game design', name: 'Board Game Design', count: 2,
  });
  assert.deepEqual(tags.find((tag) => tag.id === 'game studio'), {
    id: 'game studio', name: 'Game Studio', count: 2,
  });
});
