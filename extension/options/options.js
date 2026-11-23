import { api, getServerUrl, DEFAULT_SERVER, setStorage, requestPermission } from '../shared/api.js';

document.head.append(YTQ.h('style', {}, YTQ.CSS));
const input = document.getElementById('url');
const result = document.getElementById('result');

input.value = await getServerUrl();

document.getElementById('save').addEventListener('click', async () => {
  result.textContent = '';
  result.className = '';
  let url;
  try {
    url = new URL(input.value.trim() || DEFAULT_SERVER);
  } catch {
    result.textContent = 'That is not a valid address.';
    result.className = 'bad';
    return;
  }
  const origin = url.origin;
  // localhost is allowed up front; any other address needs a one-time permission.
  if (!globalThis.browser?.permissions && !['localhost', '127.0.0.1'].includes(url.hostname)) {
    const granted = await requestPermission([`${origin}/*`]);
    if (!granted) {
      result.textContent = 'Permission was not granted, so the extension cannot reach that address.';
      result.className = 'bad';
      return;
    }
  }
  await setStorage({ serverUrl: origin });
  input.value = origin;
  try {
    await api('GET', '/api/health');
    const q = await api('GET', '/api/queue?count=1');
    result.textContent = `Connected. ${q.available.backlog} saved videos match the current direction.`;
    result.className = 'ok';
  } catch (err) {
    result.textContent = `Saved, but: ${err.message}`;
    result.className = 'bad';
  }
});
