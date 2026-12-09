import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const background = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const sharedUi = fs.readFileSync(new URL('../shared/ui.js', import.meta.url), 'utf8');

class MockNode {
  constructor() {
    this.children = [];
    this.listeners = {};
  }
  append(...children) { this.children.push(...children); }
  setAttribute(name, value) { this[name] = value; }
  addEventListener(name, listener) { this.listeners[name] = listener; }
}

function createUi() {
  const document = { createElement: () => new MockNode() };
  const context = vm.createContext({ document, Node: MockNode });
  vm.runInContext(sharedUi, context);
  return context.YTQ;
}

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

test('mix slider maps its new-only endpoint and only marks user input as changed', () => {
  const slider = createUi().mixSlider({ backlog: 1, new: 3 });
  const input = slider.el.children[1];

  assert.equal(slider.hasChanged(), false);
  input.value = '6';
  input.listeners.input();
  assert.deepEqual(JSON.parse(JSON.stringify(slider.getMix())), { backlog: 0, new: 3 });
  assert.equal(slider.hasChanged(), true);
});
