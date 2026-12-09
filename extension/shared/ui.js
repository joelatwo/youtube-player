// Shared UI pieces, used by the YouTube page (inside Shadow DOM) and the popup.
// Builds DOM with createElement only: YouTube enforces Trusted Types, which blocks innerHTML,
// even from extensions. Loaded as a classic script; exposes globalThis.YTQ.
(() => {
  const SVG_NS = 'http://www.w3.org/2000/svg';

  // Lucide icons (ISC licence), https://lucide.dev
  const ICONS = {
    check: [['path', { d: 'M20 6 9 17l-5-5' }]],
    x: [['path', { d: 'M18 6 6 18' }], ['path', { d: 'm6 6 12 12' }]],
    plus: [['path', { d: 'M5 12h14' }], ['path', { d: 'M12 5v14' }]],
    skip: [['polygon', { points: '5 4 15 12 5 20 5 4' }], ['line', { x1: '19', x2: '19', y1: '5', y2: '19' }]],
    again: [['path', { d: 'M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8' }], ['path', { d: 'M3 3v5h5' }]],
    refresh: [['path', { d: 'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8' }], ['path', { d: 'M21 3v5h-5' }],
      ['path', { d: 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16' }], ['path', { d: 'M8 16H3v5' }]],
    compass: [['circle', { cx: '12', cy: '12', r: '10' }], ['polygon', { points: '16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76' }]],
    play: [['polygon', { points: '6 3 20 12 6 21 6 3' }]],
    pause: [['rect', { x: '14', y: '4', width: '4', height: '16', rx: '1' }], ['rect', { x: '6', y: '4', width: '4', height: '16', rx: '1' }]],
    list: [['path', { d: 'M3 12h.01' }], ['path', { d: 'M3 18h.01' }], ['path', { d: 'M3 6h.01' }], ['path', { d: 'M8 12h13' }],
      ['path', { d: 'M8 18h13' }], ['path', { d: 'M8 6h13' }]],
  };

  function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props ?? {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (typeof v === 'boolean' && k in el) el[k] = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
    return el;
  }

  function icon(name, size = 18) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    const attrs = { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
      'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' };
    for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v);
    for (const [tag, a] of ICONS[name] ?? []) {
      const el = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(a)) el.setAttribute(k, v);
      svg.append(el);
    }
    return svg;
  }

  const iconButton = (name, label, onclick, extraClass = '') =>
    h('button', { type: 'button', class: `ytq-icon-btn ${extraClass}`, title: label, 'aria-label': label, onclick }, icon(name));

  // The mix slider's steps: backlog videos : new (YouTube) videos.
  const MIX_STEPS = [
    { backlog: 3, new: 0 }, { backlog: 3, new: 1 }, { backlog: 2, new: 1 }, { backlog: 1, new: 1 },
    { backlog: 1, new: 2 }, { backlog: 1, new: 3 }, { backlog: 0, new: 3 },
  ];
  const mixIndex = (mix) => {
    const i = MIX_STEPS.findIndex((m) => m.backlog === mix?.backlog && m.new === mix?.new);
    return i >= 0 ? i : 2;
  };
  const mixLabel = (mix) => `${mix.backlog} : ${mix.new}`;

  function mixSlider(mix) {
    const value = h('span', { class: 'ytq-mix-value' });
    const input = h('input', { type: 'range', min: 0, max: MIX_STEPS.length - 1, step: 1, class: 'ytq-mix-range', 'aria-label': 'Mix of backlog and new videos' });
    let changed = false;
    input.value = String(mixIndex(mix));
    const update = () => {
      changed = true;
      value.textContent = mixLabel(MIX_STEPS[input.value]);
    };
    input.addEventListener('input', update);
    value.textContent = mixLabel(MIX_STEPS[input.value]);
    const el = h('div', { class: 'ytq-mix' },
      h('span', { class: 'ytq-mix-end' }, 'Backlog'), input, h('span', { class: 'ytq-mix-end' }, 'New'), value);
    return { el, getMix: () => ({ ...MIX_STEPS[input.value] }), hasChanged: () => changed };
  }

  // Select generated tags from saved-video titles and channel names.
  function tagPicker({ tags, selectedIds }) {
    const selected = new Set(selectedIds);
    let changed = false;
    const input = h('input', { type: 'search', class: 'ytq-text', placeholder: 'Search saved topics…', 'aria-label': 'Search saved topics' });
    const chips = h('div', { class: 'ytq-chips ytq-tag-list' });
    const note = h('span', { class: 'ytq-muted ytq-tag-note' },
      tags.length ? 'Choose any topics; no selection includes all saved videos and YouTube recommendations.' :
        'Save videos to generate topics, or leave none selected to show all saved videos and YouTube recommendations.');
    const render = () => {
      const query = input.value.trim().toLocaleLowerCase();
      const matches = tags.filter((tag) => tag.name.toLocaleLowerCase().includes(query));
      if (!matches.length) {
        chips.replaceChildren(h('span', { class: 'ytq-muted' }, tags.length ? 'No matching topics.' : 'No saved topics yet.'));
        return;
      }
      chips.replaceChildren(...matches.map((tag) => {
        const chip = h('button', { type: 'button', class: 'ytq-chip', 'aria-pressed': String(selected.has(tag.id)) },
          icon('check', 14), h('span', {}, tag.name), h('span', { class: 'ytq-tag-count' }, tag.count));
        chip.addEventListener('click', () => {
          if (selected.has(tag.id)) selected.delete(tag.id); else selected.add(tag.id);
          changed = true;
          chip.setAttribute('aria-pressed', String(selected.has(tag.id)));
        });
        return chip;
      }));
    };
    input.addEventListener('input', render);
    render();
    const el = h('div', { class: 'ytq-tag-picker' },
      input, chips, note);
    return { el, input, getSelected: () => [...selected], hasChanged: () => changed };
  }

  // Save what the generated-tag picker and slider show as the session.
  async function applySession(api, picker, slider) {
    const session = {};
    if (picker.hasChanged()) session.tags = picker.getSelected();
    if (slider.hasChanged()) session.mix = slider.getMix();
    return api('PUT', '/api/session', session);
  }

  const formatDuration = (sec) => {
    if (!sec) return '';
    const hh = Math.floor(sec / 3600);
    const mm = Math.floor((sec % 3600) / 60);
    const ss = String(sec % 60).padStart(2, '0');
    return hh ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
  };

  const thumbnail = (id) => `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;

  // Styles for the shared pieces. Light by default; dark when YouTube is dark (html[dark]),
  // or, in the popup, when the system is dark.
  const DARK_VARS = `--ytq-bg:#212121; --ytq-raised:#2b2b2b; --ytq-fg:#f1f1f1; --ytq-muted:#aaa; --ytq-line:rgba(255,255,255,.45);
    --ytq-soft:rgba(255,255,255,.2); --ytq-hover:rgba(255,255,255,.3); --ytq-accent:#3ea6ff; --ytq-on:#f1f1f1; --ytq-on-fg:#0f0f0f;
    --ytq-danger:#ff6b6b; --ytq-ok:#5bd37a;`;
  const CSS = `
    :host, .ytq-root {
      --ytq-bg:#fff; --ytq-raised:#fff; --ytq-fg:#0f0f0f; --ytq-muted:#606060; --ytq-line:rgba(0,0,0,.1);
      --ytq-soft:rgba(0,0,0,.05); --ytq-hover:rgba(0,0,0,.1); --ytq-accent:#065fd4; --ytq-on:#0f0f0f; --ytq-on-fg:#fff;
      --ytq-danger:#c00; --ytq-ok:#1a7f37;
      font-family: Roboto, Arial, sans-serif; font-size: 14px; color: var(--ytq-fg);
    }
    :host-context(html[dark]) { ${DARK_VARS} }
    @media (prefers-color-scheme: dark) { .ytq-root.ytq-auto-dark { ${DARK_VARS} } }
    * { box-sizing: border-box; }
    button { font: inherit; color: inherit; }
    .ytq-muted { color: var(--ytq-muted); }
    .ytq-icon-btn {
      display: inline-flex; align-items: center; justify-content: center; width: 36px; height: 36px;
      border: 2px solid currentColor; border-radius: 50%; background: var(--ytq-raised); cursor: pointer; padding: 0; flex: none;
    }
    .ytq-icon-btn:hover { background: var(--ytq-hover); }
    .ytq-icon-btn:focus-visible, .ytq-chip:focus-visible, .ytq-seg button:focus-visible { outline: 2px solid var(--ytq-accent); outline-offset: 2px; }
    .ytq-icon-btn.small { width: 28px; height: 28px; }
    .ytq-icon-btn.small svg { width: 15px; height: 15px; }
    .ytq-icon-btn.on { background: var(--ytq-on); color: var(--ytq-on-fg); border-color: var(--ytq-on); }
    .ytq-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
    .ytq-chip {
      display: inline-flex; align-items: center; gap: 4px; border: 1px solid var(--ytq-line); background: var(--ytq-soft);
      border-radius: 16px; padding: 5px 10px 5px 8px; cursor: pointer; font-size: 13px;
    }
    .ytq-chip svg { opacity: 0; width: 0; transition: width .1s; }
    .ytq-chip[aria-pressed="true"] { background: var(--ytq-on); color: var(--ytq-on-fg); border-color: var(--ytq-on); }
    .ytq-chip[aria-pressed="true"] svg { opacity: 1; width: 14px; }
    .ytq-chip[aria-pressed="true"] .ytq-tag-count { color: currentColor; }
    .ytq-tag-list { max-height: 180px; overflow-y: auto; align-content: flex-start; }
    .ytq-tag-count { color: var(--ytq-muted); font-size: 11px; }
    .ytq-tag-note { display: block; margin-top: 6px; font-size: 12px; }
    .ytq-text {
      width: 100%; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--ytq-line);
      background: var(--ytq-bg); color: var(--ytq-fg); font: inherit;
    }
    .ytq-text:focus { outline: none; border-color: var(--ytq-accent); }
    .ytq-mix { display: flex; align-items: center; gap: 8px; }
    .ytq-mix-range { flex: 1; accent-color: var(--ytq-accent); }
    .ytq-mix-end { font-size: 12px; color: var(--ytq-muted); }
    .ytq-mix-value { font-weight: 500; min-width: 40px; text-align: right; font-variant-numeric: tabular-nums; }
    .ytq-primary {
      border: none; border-radius: 18px; padding: 8px 16px; background: var(--ytq-on); color: var(--ytq-on-fg);
      font-weight: 500; cursor: pointer;
    }
    .ytq-primary:disabled { opacity: .5; cursor: default; }
    .ytq-seg { display: inline-flex; border: 1px solid var(--ytq-line); border-radius: 16px; overflow: hidden; flex: none; }
    .ytq-seg button {
      border: none; background: transparent; padding: 4px 10px; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; font-size: 12px;
    }
    .ytq-seg button + button { border-left: 1px solid var(--ytq-line); }
    .ytq-seg button[aria-pressed="true"] { background: var(--ytq-on); color: var(--ytq-on-fg); }
    .ytq-seg button svg { width: 14px; height: 14px; }
  `;

  // A small group of mutually exclusive options: [{ value, label, icon }]
  function segmented(options, initial, onChange) {
    let current = initial;
    const buttons = options.map((o) => {
      const b = h('button', { type: 'button', title: o.title ?? o.label ?? '', 'aria-label': o.title ?? o.label ?? '', 'aria-pressed': String(o.value === current) },
        o.icon ? icon(o.icon, 14) : null, o.label ? h('span', {}, o.label) : null);
      b.addEventListener('click', () => {
        current = o.value;
        buttons.forEach((x, i) => x.setAttribute('aria-pressed', String(options[i].value === current)));
        onChange?.(current);
      });
      return b;
    });
    return { el: h('div', { class: 'ytq-seg', role: 'group' }, buttons), get: () => current };
  }

  globalThis.YTQ = { h, icon, iconButton, segmented, MIX_STEPS, mixIndex, mixLabel, mixSlider, tagPicker, applySession, formatDuration, thumbnail, CSS };
})();
