import { api, getServerUrl, getStorage, setStorage } from '../shared/api.js';

const { h, mixLabel } = YTQ;
const app = document.getElementById('app');
document.head.append(h('style', {}, YTQ.CSS));

async function render() {
  const serverUrl = await getServerUrl();
  let session, directions, queue;
  try {
    [session, directions, queue] = await Promise.all([
      api('GET', '/api/session'), api('GET', '/api/directions'), api('GET', '/api/queue?count=1'),
    ]);
  } catch (err) {
    app.replaceChildren(
      h('header', {}, h('h1', {}, 'YouTube Queue')),
      h('p', { class: 'status offline' }, err.message),
      h('p', { class: 'status' }, 'Start it with "npm start" in the server folder, or set its address in Options.'),
      h('footer', {}, h('a', { href: '#', onclick: openOptions }, 'Options'), h('span')));
    return;
  }

  const picker = YTQ.directionPicker({ directions, selectedIds: session.directions.map((d) => d.id) });
  const slider = YTQ.mixSlider(session.mix);
  const auto = h('input', { type: 'checkbox' });
  auto.checked = (await getStorage('autoAdvance')).autoAdvance ?? true;
  auto.addEventListener('change', () => setStorage({ autoAdvance: auto.checked }));
  const note = h('span', { class: 'saved' });
  const applyBtn = h('button', { type: 'button', class: 'ytq-primary' }, 'Apply');

  const apply = async () => {
    applyBtn.disabled = true;
    try {
      await YTQ.applySession(api, picker, slider);
      await setStorage({ sessionChangedAt: Date.now() }); // tells open YouTube tabs to refresh
      note.textContent = 'Saved';
      setTimeout(render, 600);
    } catch (err) {
      note.textContent = err.message;
    } finally {
      applyBtn.disabled = false;
    }
  };
  applyBtn.addEventListener('click', apply);
  picker.input.addEventListener('keydown', (e) => { if (e.key === 'Enter') apply(); });

  app.replaceChildren(
    h('header', {}, h('h1', {}, 'YouTube Queue')),
    h('div', { class: 'status' },
      `${queue.available.backlog} saved and ${queue.available.new} new videos match · mix ${mixLabel(session.mix)}`),
    h('h2', {}, 'Direction'),
    picker.el,
    h('h2', {}, 'Mix'),
    slider.el,
    h('label', { class: 'toggle' }, auto, 'Auto-advance: play my queue when a video ends'),
    h('footer', {}, h('a', { href: '#', onclick: openOptions, title: serverUrl }, 'Options'), h('span', {}, note, ' ', applyBtn)));
}

function openOptions(e) {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
}

render();
