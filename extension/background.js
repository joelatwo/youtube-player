// The YouTube page asks the worker to call the server on its behalf.
const SESSION_IDLE_MS = 60 * 60 * 1000;
let activityQueue = Promise.resolve();

function getStorage(key) {
  if (globalThis.browser?.storage?.local) return globalThis.browser.storage.local.get(key);
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(key, (values) => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(values);
    });
  });
}

function setStorage(values) {
  if (globalThis.browser?.storage?.local) return globalThis.browser.storage.local.set(values);
  return new Promise((resolve, reject) => {
    chrome.storage.local.set(values, () => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve();
    });
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'youtube-activity') {
    const update = async () => {
      const now = Date.now();
      const values = await getStorage(['youtubeActivityAt', 'youtubeSessionPromptPending']);
      const previous = Number(values.youtubeActivityAt) || 0;
      const wasIdle = !previous || now - previous >= SESSION_IDLE_MS;
      const pending = Boolean(values.youtubeSessionPromptPending) || wasIdle;
      const showPrompt = msg.promptEligible === true && pending;
      await setStorage({
        youtubeActivityAt: now,
        youtubeSessionPromptPending: showPrompt ? false : pending,
      });
      return { ok: true, showPrompt };
    };

    const operation = activityQueue.then(update, update);
    activityQueue = operation.then(() => {}, () => {});
    operation.then(sendResponse, (err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg?.type !== 'api') return false;

  const sendRequest = ({ serverUrl } = {}) => {
    const base = (serverUrl || 'http://100.116.194.93:4600').replace(/\/+$/, '');
    const init = { method: msg.method };
    if (msg.method !== 'GET') {
      init.headers = { 'content-type': 'application/json' };
      init.body = JSON.stringify(msg.body ?? {});
    }

    fetch(base + msg.path, init)
      .then(async (res) => {
        const text = await res.text();
        let data = text;
        try { data = JSON.parse(text); } catch { /* plain text response */ }
        if (!res.ok) throw new Error(data?.error || data?.message || `Server error ${res.status}`);
        sendResponse({ ok: true, data });
      })
      .catch((err) => sendResponse({ ok: false, error: err.message || `Can't reach the queue server at ${base}` }));
  };

  if (globalThis.browser?.storage?.local) {
    globalThis.browser.storage.local.get('serverUrl').then(sendRequest).catch((err) => sendResponse({ ok: false, error: err.message }));
  } else {
    chrome.storage.local.get('serverUrl', sendRequest);
  }

  return true;
});
