// Talks to the queue server. Used by the background worker (for the YouTube page) and the popup.
// Extension pages and the worker may call the server directly thanks to host permissions;
// the YouTube page itself can't (it is https, the server is plain http), so it goes through
// the background worker.

export const DEFAULT_SERVER = 'http://100.116.194.93:4600';

export function getStorage(keys) {
  if (globalThis.browser?.storage?.local) {
    return globalThis.browser.storage.local.get(keys);
  }
  return new Promise((resolve) => chrome.storage.local.get(keys, resolve));
}

export function setStorage(values) {
  if (globalThis.browser?.storage?.local) {
    return globalThis.browser.storage.local.set(values);
  }
  return new Promise((resolve) => chrome.storage.local.set(values, resolve));
}

export function requestPermission(origins) {
  if (globalThis.browser?.permissions) {
    return globalThis.browser.permissions.request({ origins });
  }
  return new Promise((resolve) => chrome.permissions.request({ origins }, resolve));
}

export async function getServerUrl() {
  const { serverUrl } = await getStorage('serverUrl');
  return (serverUrl || DEFAULT_SERVER).replace(/\/+$/, '');
}

export async function api(method, path, body) {
  const base = await getServerUrl();
  const init = { method };
  if (method !== 'GET') {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(body ?? {});
  }
  let res;
  try {
    res = await fetch(base + path, init);
  } catch {
    throw new Error(`Can't reach the queue server at ${base}`);
  }
  const text = await res.text();
  let data = text;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok) throw new Error(data?.error || data?.message || `Server error ${res.status}`);
  return data;
}
