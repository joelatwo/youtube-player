// The YouTube page asks the worker to call the server on its behalf.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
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
