import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const background = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');

function createWorker() {
  let now = 1_000_000;
  let listener;
  const storage = {};
  class Clock extends Date {
    static now() { return now; }
  }
  const chrome = {
    runtime: {
      lastError: null,
      onMessage: { addListener: (fn) => { listener = fn; } },
    },
    storage: {
      local: {
        get: (keys, callback) => {
          const names = Array.isArray(keys) ? keys : [keys];
          callback(Object.fromEntries(names.map((key) => [key, storage[key]])));
        },
        set: (values, callback) => {
          Object.assign(storage, values);
          callback();
        },
      },
    },
  };
  vm.runInNewContext(background, { chrome, Date: Clock });
  return {
    storage,
    advance: (milliseconds) => { now += milliseconds; },
    send: (message) => new Promise((resolve) => listener(message, {}, resolve)),
  };
}

test('prompts once when a video session starts after an hour idle', async () => {
  const worker = createWorker();
  const activity = { type: 'youtube-activity', promptEligible: true };

  assert.equal((await worker.send(activity)).showPrompt, true);
  assert.equal((await worker.send(activity)).showPrompt, false);

  worker.advance(60 * 60 * 1000);
  assert.equal((await worker.send(activity)).showPrompt, true);
});

test('keeps a prompt pending while browsing and resets idle time on activity', async () => {
  const worker = createWorker();
  const video = { type: 'youtube-activity', promptEligible: true };
  const browsing = { type: 'youtube-activity', promptEligible: false };

  assert.equal((await worker.send(video)).showPrompt, true);
  worker.advance(60 * 60 * 1000);
  assert.equal((await worker.send(browsing)).showPrompt, false);
  worker.advance(10 * 60 * 1000);
  assert.equal((await worker.send(video)).showPrompt, true);

  worker.advance(59 * 60 * 1000);
  assert.equal((await worker.send(browsing)).showPrompt, false);
  worker.advance(2 * 60 * 1000);
  assert.equal((await worker.send(video)).showPrompt, false);
});
