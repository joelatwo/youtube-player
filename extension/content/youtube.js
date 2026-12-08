// Runs on youtube.com. Adds:
//   - a + button on every video thumbnail (save to backlog)
//   - an icon bar under the player: done, skip, remove, watch again, save
//   - auto-advance: when a video ends, your next queued video plays instead of YouTube's pick
//   - an "Up next" panel at the top of the sidebar, showing the mixed queue
//   - the check-in modal, after every 3 videos or 3 skips in a row
//   - quietly reports the (non-Shorts) recommendations YouTube shows you, for the "new" side of the mix
(() => {
  const { h, icon, iconButton, segmented, formatDuration, thumbnail, mixLabel } = YTQ;

  // ---------- plumbing ----------

  const api = (method, path, body) => new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type: 'api', method, path, body }, (res) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (res?.ok) resolve(res.data); else reject(new Error(res?.error || 'No response from the extension'));
    });
  });

  const store = {
    get: async (key, fallback) => {
      let values;
      if (globalThis.browser?.storage?.local) {
        values = await globalThis.browser.storage.local.get(key);
      } else {
        values = await new Promise((resolve) => chrome.storage.local.get(key, resolve));
      }
      return values[key] ?? fallback;
    },
    set: (key, value) => {
      if (globalThis.browser?.storage?.local) {
        return globalThis.browser.storage.local.set({ [key]: value });
      }
      return new Promise((resolve) => chrome.storage.local.set({ [key]: value }, resolve));
    },
  };

  const CHECKIN_EVERY = 3;
  const CHECKIN_SKIP_STREAK = 3;
  const freshCheckin = () => ({ count: 0, skipStreak: 0, recap: [] });

  function shadowHost(id, css) {
    const host = h('div', { id });
    const root = host.attachShadow({ mode: 'open' });
    root.append(h('style', {}, YTQ.CSS + css));
    return { host, root };
  }

  let toastHost;
  function toast(message, kind = '') {
    if (!toastHost?.host.isConnected) {
      toastHost = shadowHost('ytq-toast', `
        .toast { position: fixed; left: 24px; bottom: 24px; z-index: 2147483000; background: #0f0f0f; color: #fff;
          padding: 12px 18px; border-radius: 8px; font-size: 14px; font-weight: 500; box-shadow: 0 4px 16px rgba(0,0,0,.3);
          opacity: 0; transform: translateY(8px); transition: opacity .2s, transform .2s; max-width: 420px; }
        .toast.show { opacity: 1; transform: none; }
        .toast.error { background: #a00; }`);
      toastHost.el = h('div', { class: 'toast', role: 'status', 'aria-live': 'polite' });
      toastHost.root.append(toastHost.el);
      document.body.append(toastHost.host);
    }
    const el = toastHost.el;
    el.textContent = message;
    el.className = `toast show ${kind}`;
    el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    el.setAttribute('aria-live', kind === 'error' ? 'assertive' : 'polite');
    clearTimeout(toastHost.timer);
    toastHost.timer = setTimeout(() => { el.className = `toast ${kind}`; }, kind === 'error' ? 8000 : 5000);
  }

  // ---------- reading YouTube's page ----------

  const currentId = () => (location.pathname === '/watch' ? new URLSearchParams(location.search).get('v') : null);
  // Respect real playlists you chose to play; Watch Later and mixes don't count.
  const inPlaylist = () => {
    const list = new URLSearchParams(location.search).get('list');
    return !!list && list !== 'WL' && !list.startsWith('RD');
  };
  const player = () => document.querySelector('#movie_player');
  const videoEl = () => document.querySelector('#movie_player video');
  const DURATION = /^\d{1,2}(?::\d{2}){1,2}$/;
  const toSeconds = (t) => t.split(':').reduce((acc, p) => acc * 60 + Number(p), 0);

  function pageVideo() {
    const meta = document.querySelector('ytd-watch-metadata');
    const title = meta?.querySelector('h1')?.textContent.trim() || document.title.replace(/^\(\d+\)\s*/, '').replace(/ - YouTube$/, '');
    const channel = meta?.querySelector('ytd-channel-name a, #owner ytd-channel-name a') ?? document.querySelector('#owner ytd-channel-name a');
    const v = videoEl();
    return {
      id: currentId(),
      title: title || null,
      channelTitle: channel?.textContent.trim() || null,
      durationSec: v && Number.isFinite(v.duration) && !player()?.classList.contains('ad-showing') ? Math.round(v.duration) : null,
    };
  }

  const CARD = [
    'ytd-rich-item-renderer', 'ytd-video-renderer', 'ytd-compact-video-renderer', 'ytd-grid-video-renderer',
    'ytd-playlist-video-renderer', 'ytd-playlist-panel-video-renderer', 'yt-lockup-view-model', 'ytd-movie-renderer',
  ].join(', ');

  // Thumbnail links to normal videos. Shorts link to /shorts/, so they never match. Playlist and mix
  // cards also link to a video (with &list=), so links with a list only count inside a playlist's own list.
  function thumbnailLinks(root) {
    return [...root.querySelectorAll('a[href*="/watch?v="]')].filter((a) =>
      a.querySelector('img, yt-image, yt-thumbnail-view-model') && !a.closest('#movie_player, #ytq-panel') &&
      (!/[?&]list=/.test(a.getAttribute('href') ?? '') || a.closest('ytd-playlist-video-renderer, ytd-playlist-panel-video-renderer')));
  }

  function linkVideoId(a) {
    try { return new URL(a.href, location.origin).searchParams.get('v'); } catch { return null; }
  }

  function cardVideo(a) {
    const card = a.closest(CARD) ?? a.parentElement;
    // Newer cards (yt-lockup-view-model) use classes like ytLockupMetadataViewModelTitle; older builds
    // used yt-lockup-metadata-view-model__title. Match both by their stable part.
    // Several elements can match (a wrapper around the whole metadata block, the h3, the link inside it),
    // so take the innermost one; otherwise the channel and view count end up in the title.
    const titleEls = [...card.querySelectorAll('#video-title, [class*="MetadataViewModelTitle"], [class*="metadata-view-model__title"], h3 a[title], h3')];
    const titleEl = titleEls.find((e) => !titleEls.some((o) => o !== e && e.contains(o)));
    const titleAttr = card.querySelector('h3[title], #video-title[title]')?.getAttribute('title');
    const title = (titleAttr || titleEl?.getAttribute('title') || titleEl?.textContent || '').trim() || null;
    const channelEl = card.querySelector('ytd-channel-name a, ytd-channel-name #text, ' +
      '[class*="ContentMetadataViewModelMetadataRow"] span, [class*="content-metadata-view-model__metadata-row"] span, a[href^="/@"]:not([href*="/watch"])');
    let durationSec = null;
    const walker = document.createTreeWalker(a, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const t = walker.currentNode.textContent.trim();
      if (DURATION.test(t)) { durationSec = toSeconds(t) || null; break; }
    }
    const live = !!card.querySelector('.badge-style-type-live-now-alternate, [aria-label="LIVE"]') || /\bLIVE\b/.test(a.textContent);
    return { id: linkVideoId(a), title, channelTitle: channelEl?.textContent.trim() || null, durationSec, live };
  }

  // ---------- + on thumbnails ----------

  function addSaveButtons() {
    for (const a of thumbnailLinks(document)) {
      const parent = a.parentElement;
      if (!parent) continue;
      let btn = [...parent.children].find((c) => c.classList?.contains('ytq-add'));
      const id = linkVideoId(a);
      if (btn) {
        // YouTube recycles cards: if this one now shows another video, reset the button.
        if (btn.dataset.video !== id) {
          btn.dataset.video = id;
          btn.disabled = false;
          btn.classList.remove('ytq-saved', 'ytq-error', 'ytq-saving');
          btn.title = 'Add to your backlog';
          btn.setAttribute('aria-label', 'Add to your backlog');
          btn.replaceChildren(icon('plus'), h('span', {}, 'Add'));
        }
        continue;
      }
      if (getComputedStyle(parent).position === 'static') parent.classList.add('ytq-positioned');
      btn = h('button', { type: 'button', class: 'ytq-add', title: 'Add to your backlog', 'aria-label': 'Add to your backlog' },
        icon('plus'), h('span', {}, 'Add'));
      btn.dataset.video = id;
      for (const type of ['pointerdown', 'mousedown', 'mouseup', 'touchstart']) btn.addEventListener(type, (e) => e.stopPropagation());
      btn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const link = [...parent.querySelectorAll('a[href*="/watch?v="]')][0] ?? a;
        const video = cardVideo(link);
        if (!video.id) return;
        const savingId = video.id;
        btn.disabled = true;
        btn.classList.remove('ytq-error', 'ytq-saved');
        btn.classList.add('ytq-saving');
        btn.title = 'Adding to your backlog…';
        btn.setAttribute('aria-label', 'Adding to your backlog');
        btn.replaceChildren(icon('refresh'), h('span', {}, 'Saving…'));
        try {
          await api('POST', '/api/videos', video);
          if (btn.dataset.video === savingId) {
            btn.classList.remove('ytq-saving');
            btn.classList.add('ytq-saved');
            btn.title = 'Added to your backlog';
            btn.setAttribute('aria-label', 'Added to your backlog');
            btn.replaceChildren(icon('check'), h('span', {}, 'Added'));
          }
          toast(`Added to your backlog: ${video.title ?? video.id}`);
          refreshPanel();
        } catch (err) {
          if (btn.dataset.video === savingId) {
            btn.classList.remove('ytq-saving');
            btn.classList.add('ytq-error');
            btn.title = 'Could not add video. Click to retry.';
            btn.setAttribute('aria-label', 'Could not add video. Click to retry.');
            btn.replaceChildren(icon('refresh'), h('span', {}, 'Retry'));
          }
          toast(`Couldn't add ${video.title ?? video.id}: ${err.message}`, 'error');
        } finally {
          if (btn.dataset.video === savingId) btn.disabled = false;
        }
      });
      parent.append(btn);
    }
  }

  // ---------- reporting recommendations ----------

  const reported = new Set();
  let reportTimer;
  function scheduleReport() {
    clearTimeout(reportTimer);
    reportTimer = setTimeout(reportRecommendations, 2500);
  }
  // Pages whose videos are worth offering as "new": home, the sidebar next to a video, your
  // subscriptions feed, search results and channel pages. YouTube keeps pages you left in the DOM
  // (hidden), so only look inside the one on screen.
  function recommendationScope() {
    const p = location.pathname;
    const visibleBrowse = () => document.querySelector('ytd-page-manager > ytd-browse:not([hidden])');
    if (p === '/watch') return document.querySelector('#secondary #related') ?? document.querySelector('#secondary');
    if (p === '/') return document.querySelector('ytd-browse[page-subtype="home"]:not([hidden])') ?? visibleBrowse();
    if (p === '/feed/subscriptions') return visibleBrowse();
    if (p === '/results') return document.querySelector('ytd-page-manager > ytd-search:not([hidden])') ?? document.querySelector('ytd-search');
    if (/^\/(@[^/]+|channel\/UC[\w-]{22}|c\/[^/]+|user\/[^/]+)(\/(featured|videos|streams|playlists|search))?\/?$/.test(p)) return visibleBrowse();
    return null;
  }

  function reportRecommendations() {
    if (location.pathname === '/feed/channels') { reportSubscriptions(); return; }
    const scope = recommendationScope();
    if (!scope) return;
    // Cards on a channel's own page don't name the channel: take it from the page header.
    const pageChannel = location.pathname.startsWith('/@') || location.pathname.startsWith('/channel/')
      ? scope.querySelector('yt-page-header-view-model h1, #page-header h1, ytd-c4-tabbed-header-renderer #channel-name #text, #channel-header #channel-name #text')?.textContent.trim() || null
      : null;
    // Only report cards that have finished rendering (title and length), and never live streams.
    const videos = thumbnailLinks(scope).map(cardVideo).map((v, recommendationRank) => ({
      ...v, channelTitle: v.channelTitle ?? pageChannel, recommendationRank,
    }))
      .filter((v) => v.id && v.title && v.durationSec && !v.live && !reported.has(v.id))
      .slice(0, 50);
    if (!videos.length) return;
    videos.forEach((v) => reported.add(v.id));
    // The panel may have loaded before these existed, so refresh it once they are in.
    api('POST', '/api/recommendations', { videos })
      .then((r) => { if (r?.received) refreshPanel(); })
      .catch(() => { videos.forEach((v) => reported.delete(v.id)); });
  }

  // On youtube.com/feed/channels: keep the server's subscription list current (adds only).
  const reportedChannels = new Set();
  function reportSubscriptions() {
    const channels = [...document.querySelectorAll('ytd-page-manager > ytd-browse:not([hidden]) ytd-channel-renderer')].map((r) => {
      const href = r.querySelector('a#main-link, a.channel-link')?.getAttribute('href') ?? '';
      const path = (() => { try { return decodeURIComponent(new URL(href, location.origin).pathname); } catch { return ''; } })();
      const title = r.querySelector('#channel-title #text, ytd-channel-name #text')?.textContent.trim() || null;
      const id = path.match(/^\/channel\/(UC[\w-]{22})/)?.[1];
      const handle = path.match(/^\/(@[^/]+)/)?.[1];
      return id ? { channelId: id, title } : handle ? { handle, title } : null;
    }).filter((c) => c && !reportedChannels.has(c.channelId ?? c.handle));
    if (!channels.length) return;
    channels.forEach((c) => reportedChannels.add(c.channelId ?? c.handle));
    api('POST', '/api/subscriptions', { channels })
      .then((r) => { if (r?.added) toast(`Added ${r.added} subscription${r.added === 1 ? '' : 's'} to your queue's sources`); })
      .catch(() => channels.forEach((c) => reportedChannels.delete(c.channelId ?? c.handle)));
  }

  // Refresh button: check subscribed channels for new uploads (the server skips this if it
  // checked in the last 30 minutes), then reload the list.
  let checkingFeeds = false;
  async function checkFeedsAndRefresh() {
    if (checkingFeeds) return;
    checkingFeeds = true;
    panel?.refresh.classList.add('busy');
    try {
      const r = await api('POST', '/api/subscriptions/fetch', {});
      if (!r.skipped && r.channels) toast(`Checked ${r.channels} channels: ${r.added} new upload${r.added === 1 ? '' : 's'}`);
    } catch (err) {
      toast(`Couldn't check subscriptions: ${err.message}`, 'error');
    } finally {
      checkingFeeds = false;
      panel?.refresh.classList.remove('busy');
      refreshPanel();
    }
  }

  // ---------- the icon bar under the player ----------

  const BAR_CSS = `
    .bar { display: flex; align-items: center; gap: 8px; margin: 12px 0 4px; flex-wrap: wrap; }
    .save-later { width: auto; padding: 0 12px; border-radius: 18px; gap: 6px; white-space: nowrap; }
    .save-later span { font-size: 13px; font-weight: 500; }
    .status { margin-left: 4px; font-size: 13px; color: var(--ytq-muted); }
    .status b { color: var(--ytq-fg); font-weight: 500; }
    .sep { width: 1px; height: 24px; background: var(--ytq-line); margin: 0 2px; }`;
  let bar;

  function ensureBar() {
    if (location.pathname !== '/watch') { bar?.host.remove(); bar = null; return; }
    if (bar?.host.isConnected) return;
    const below = document.querySelector('ytd-watch-flexy #below');
    if (!below) return;
    bar = shadowHost('ytq-bar', BAR_CSS);
    bar.status = h('span', { class: 'status' });
    bar.root.append(h('div', { class: 'bar' },
      iconButton('check', 'Done: mark watched and play next', () => act('done')),
      iconButton('skip', 'Skip: back to the backlog for later, play next', () => act('skip')),
      iconButton('x', 'Remove: no longer interested, play next', () => act('remove')),
      h('span', { class: 'sep' }),
      iconButton('again', 'Watch again later', () => act('rewatch')),
      h('button', { type: 'button', class: 'ytq-icon-btn save-later', title: 'Save this video for later', 'aria-label': 'Save this video for later', onclick: () => act('save') },
        icon('plus'), h('span', {}, 'Save for later')),
      bar.status));
    below.prepend(bar.host);
    refreshBarStatus();
  }

  const STATE_LABEL = {
    backlog: 'In your backlog', candidate: 'Recommended', watched: 'Watched', removed: 'Removed',
    rewatch: 'Marked to watch again', unavailable: 'Unavailable',
  };

  async function refreshBarStatus() {
    if (!bar) return;
    const id = currentId();
    if (!id) return;
    try {
      const v = await api('GET', `/api/videos/${id}`).catch((err) => (/not found/i.test(err.message) ? null : Promise.reject(err)));
      if (currentId() !== id) return;
      const label = v ? STATE_LABEL[v.state] ?? v.state : 'Not saved';
      const extra = v?.skip_count ? ` · skipped ${v.skip_count}×` : '';
      bar.status.replaceChildren(h('b', {}, label), extra);
    } catch (err) {
      bar.status.replaceChildren(h('span', { title: err.message }, 'Queue server offline'));
    }
  }

  let busy = false;
  async function act(action) {
    const video = pageVideo();
    if (!video.id || busy) return;
    busy = true;
    try {
      let row;
      if (action === 'save') row = await api('POST', '/api/videos', video);
      else if (action === 'done' && startedFor === video.id) {
        row = await startedPromise;
        if (!row) row = await api('POST', `/api/videos/${video.id}/action`, { action, ...video });
      } else row = await api('POST', `/api/videos/${video.id}/action`, { action, ...video });
      if (['done', 'skip', 'remove'].includes(action)) {
        await advance(action, video, row);
      } else {
        toast(action === 'save' ? 'Saved for later' : 'Will come back in 2 weeks');
        refreshBarStatus();
        refreshPanel();
      }
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      busy = false;
    }
  }

  // ---------- moving on to the next video ----------

  // Count the step toward the next check-in. Returns true when one is due.
  async function countStep(action, video, row) {
    const s = await store.get('checkin', freshCheckin());
    s.count += 1;
    s.skipStreak = action === 'skip' ? s.skipStreak + 1 : 0;
    s.recap = [...s.recap.filter((r) => r.id !== video.id), {
      id: video.id, title: video.title, channelTitle: video.channelTitle, durationSec: video.durationSec, action,
      fromYouTube: row?.source === 'youtube',
    }].slice(-CHECKIN_EVERY);
    await store.set('checkin', s);
    return s.count >= CHECKIN_EVERY || s.skipStreak >= CHECKIN_SKIP_STREAK;
  }

  async function advance(action, video, row) {
    const due = await countStep(action, video, row);
    if (due) openCheckin({ then: playNext });
    else playNext();
  }

  async function playNext({ fallbackToYouTube = false } = {}) {
    const current = currentId();
    let next;
    try {
      const q = await api('GET', `/api/queue?count=1&exclude=${current ?? ''}`);
      next = q.queue[0];
    } catch (err) {
      toast(err.message, 'error');
    }
    if (next) {
      location.assign(`/watch?v=${next.id}`);
      return;
    }
    if (fallbackToYouTube) {
      document.querySelector('.ytp-next-button')?.click(); // YouTube's own autoplay pick
    } else {
      toast('Your queue is empty for this direction. Pick another, or let YouTube choose.');
    }
  }

  // When a video ends: stop YouTube's autoplay and play the next one from the queue.
  // Three signals, whichever comes first: the video element's "ended" event; YouTube's player switching
  // to its end state (class "ended-mode", which also arrives after an end-of-video ad); and playback
  // reaching the last half second. Each video is handled once.
  let hookedVideo;
  let hookedPlayer;
  let endedFor = null;
  let startedFor = null;
  let startedPromise = null;
  let lastActivityReportAt = 0;
  function reportYoutubeActivity(promptEligible = false, force = false) {
    const now = Date.now();
    if (!force && now - lastActivityReportAt < 5 * 60_000) return;
    lastActivityReportAt = now;
    chrome.runtime.sendMessage({ type: 'youtube-activity', promptEligible }, (result) => {
      if (chrome.runtime.lastError) {
        if (promptEligible) toast(`Couldn't check your YouTube session: ${chrome.runtime.lastError.message}`, 'error');
        return;
      }
      if (!result?.ok) {
        if (promptEligible) toast(`Couldn't check your YouTube session: ${result?.error || 'No response from the extension'}`, 'error');
        return;
      }
      if (result.showPrompt && currentId() && !inPlaylist()) openCheckin({ sessionStart: true });
    });
  }

  function onVideoStarted() {
    if (location.pathname !== '/watch' || player()?.classList.contains('ad-showing')) return;
    reportYoutubeActivity(!inPlaylist(), true);
    const video = pageVideo();
    if (inPlaylist() || !video.id || startedFor === video.id) return;
    startedFor = video.id;
    startedPromise = api('POST', `/api/videos/${video.id}/started`, video)
      .then((result) => {
        if (!result.started || startedFor !== video.id) return null;
        refreshPanel();
        return result.video;
      })
      .catch((err) => {
        toast(err.message, 'error');
        return null;
      });
  }

  function hookVideoEnd() {
    const v = videoEl();
    if (v && v !== hookedVideo) {
      hookedVideo = v;
      v.addEventListener('ended', () => onVideoEnded('ended'));
      v.addEventListener('playing', onVideoStarted);
      v.addEventListener('timeupdate', () => {
        if (!v.paused) reportYoutubeActivity(!inPlaylist());
        if (!v.paused && Number.isFinite(v.duration) && v.duration > 0 && v.duration - v.currentTime < 0.5) onVideoEnded('time');
      });
      if (!v.paused) onVideoStarted();
    }
    const p = player();
    if (p && p !== hookedPlayer) {
      hookedPlayer = p;
      new MutationObserver(() => { if (p.classList.contains('ended-mode')) onVideoEnded('ended-mode'); })
        .observe(p, { attributes: true, attributeFilter: ['class'] });
    }
  }

  function cancelYouTubeAutoplay() {
    let tries = 0;
    const t = setInterval(() => {
      document.querySelector('.ytp-autonav-endscreen-upnext-cancel-button')?.click();
      if (++tries > 10) clearInterval(t);
    }, 100);
  }

  async function onVideoEnded(signal) {
    if (location.pathname !== '/watch' || player()?.classList.contains('ad-showing')) return;
    const video = pageVideo(); // read now: the page may change under us
    if (!video.id || endedFor === video.id) return;
    endedFor = video.id;
    if (inPlaylist() || !(await store.get('autoAdvance', true))) return;
    cancelYouTubeAutoplay();
    try {
      let row = startedFor === video.id ? await startedPromise : null;
      if (!row) row = await api('POST', `/api/videos/${video.id}/action`, { action: 'done', ...video });
      const due = await countStep('done', video, row);
      if (due) openCheckin({ then: () => playNext({ fallbackToYouTube: true }) });
      else playNext({ fallbackToYouTube: true });
    } catch (err) {
      toast(err.message, 'error');
      document.querySelector('.ytp-next-button')?.click();
    }
  }

  // ---------- Up next panel ----------

  const PANEL_CSS = `
    .panel { border: 1px solid var(--ytq-line); border-radius: 12px; padding: 12px; margin-bottom: 16px; background: var(--ytq-bg); }
    .head { display: flex; align-items: center; gap: 6px; }
    .title { font-weight: 500; font-size: 16px; flex: 1; }
    .session { font-size: 12px; color: var(--ytq-muted); margin: 4px 0 10px; line-height: 1.4; }
    .items { display: flex; flex-direction: column; gap: 8px; max-height: min(60vh, 420px); overflow-y: auto;
      overscroll-behavior: contain; margin-right: -6px; padding-right: 6px; scrollbar-width: thin; }
    .item { display: flex; gap: 8px; align-items: flex-start; cursor: pointer; border-radius: 8px; padding: 4px; position: relative; }
    .item.dragging { opacity: .45; background: var(--ytq-soft); }
    .grip { flex: none; align-self: center; width: 10px; height: 24px; cursor: grab; opacity: .35;
      background-image: radial-gradient(circle, var(--ytq-fg) 1.2px, transparent 1.4px); background-size: 5px 6px; }
    .item:hover .grip { opacity: .7; }
    .item:hover { background: var(--ytq-soft); }
    .thumb { width: 120px; height: 68px; border-radius: 8px; object-fit: cover; flex: none; background: var(--ytq-soft); }
    .meta { flex: 1; min-width: 0; }
    .name { font-size: 13px; font-weight: 500; line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
    .sub { font-size: 12px; color: var(--ytq-muted); margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .tag { display: inline-block; font-size: 11px; font-weight: 500; padding: 1px 6px; border-radius: 4px; margin-right: 4px; }
    .tag.backlog { background: rgba(6, 95, 212, .15); color: var(--ytq-accent); }
    .tag.rewatch { background: rgba(26, 127, 55, .15); color: var(--ytq-ok); }
    .tag.new { background: var(--ytq-soft); color: var(--ytq-muted); }
    .tools { display: none; position: absolute; right: 4px; top: 4px; gap: 4px; }
    .item:hover .tools { display: flex; }
    .tools .ytq-icon-btn { background: var(--ytq-raised); box-shadow: 0 1px 4px rgba(0,0,0,.25); }
    .empty { font-size: 13px; color: var(--ytq-muted); padding: 8px 0; }
    .busy svg { animation: ytq-spin 1s linear infinite; }
    @keyframes ytq-spin { to { transform: rotate(360deg); } }`;
  let panel;

  function ensurePanel() {
    if (location.pathname !== '/watch') { panel?.host.remove(); panel = null; return; }
    if (panel?.host.isConnected) return;
    const secondary = document.querySelector('ytd-watch-flexy #secondary-inner') ?? document.querySelector('ytd-watch-flexy #secondary');
    if (!secondary) return;
    panel = shadowHost('ytq-panel', PANEL_CSS);
    panel.auto = iconButton('play', 'Auto-advance', toggleAutoAdvance, 'small');
    panel.session = h('div', { class: 'session' });
    panel.items = h('div', { class: 'items' });
    initPanelDrag(panel.items);
    panel.root.append(h('div', { class: 'panel' },
      h('div', { class: 'head' },
        h('span', { class: 'title' }, 'Up next'),
        panel.auto,
        iconButton('compass', 'Check in: recap, decisions and direction', () => openCheckin(), 'small'),
        panel.refresh = iconButton('refresh', 'Refresh, and check subscribed channels for new uploads', checkFeedsAndRefresh, 'small')),
      panel.session,
      panel.items));
    secondary.prepend(panel.host);
    refreshPanel();
  }

  async function renderAutoButton() {
    if (!panel) return;
    const on = await store.get('autoAdvance', true);
    panel.auto.classList.toggle('on', on);
    panel.auto.replaceChildren(icon(on ? 'play' : 'pause', 15));
    const label = on ? 'Auto-advance is on: your queue plays next' : 'Auto-advance is off: YouTube picks what plays next';
    panel.auto.title = label;
    panel.auto.setAttribute('aria-label', label);
  }

  async function toggleAutoAdvance() {
    const on = !(await store.get('autoAdvance', true));
    await store.set('autoAdvance', on);
    toast(on ? 'Auto-advance on: your queue plays next' : 'Auto-advance off: YouTube picks what plays next');
  }

  const PANEL_COUNT = 25;
  let panelSeq = 0;
  let dragging = null;
  let refreshAfterDrag = false;
  async function refreshPanel() {
    if (!panel) return;
    if (dragging) { refreshAfterDrag = true; return; } // don't rebuild the list under the pointer
    const seq = ++panelSeq;
    renderAutoButton();
    let q;
    try {
      q = await api('GET', `/api/queue?count=${PANEL_COUNT}&exclude=${currentId() ?? ''}`);
    } catch (err) {
      if (seq !== panelSeq) return;
      panel.session.textContent = '';
      panel.items.replaceChildren(h('div', { class: 'empty' }, `${err.message}. Is the server running?`));
      return;
    }
    if (seq !== panelSeq) return;
    panel.session.textContent = `${q.directions.length ? q.directions.join(' · ') : 'All directions'}  ·  mix ${mixLabel(q.mix)}  ·  ` +
      `${q.available.backlog} saved, ${q.available.new} new`;
    if (!q.queue.length) {
      panel.items.replaceChildren(h('div', { class: 'empty' },
        q.directions.length ? 'Nothing matches the selected directions. Check in to change direction, or YouTube picks next.' : 'Your queue is empty. Save videos with +.'));
      return;
    }
    panel.items.replaceChildren(...q.queue.map((v) => {
      const kind = v.from === 'new' ? 'new' : v.state === 'rewatch' ? 'rewatch' : 'backlog';
      const tagText = { new: 'New', rewatch: 'Again', backlog: 'Saved' }[kind];
      const itemAction = (action, label) => iconButton(action === 'skip' ? 'skip' : 'x', label, async (e) => {
        e.stopPropagation();
        try {
          await api('POST', `/api/videos/${v.id}/action`, { action });
          refreshPanel();
        } catch (err) { toast(err.message, 'error'); }
      }, 'small');
      const row = h('div', { class: 'item', title: v.title ?? '', draggable: 'true', onclick: () => location.assign(`/watch?v=${v.id}`) },
        h('div', { class: 'grip', title: 'Drag to reorder' }),
        h('img', { class: 'thumb', src: thumbnail(v.id), alt: '', loading: 'lazy', draggable: 'false' }),
        h('div', { class: 'meta' },
          h('div', { class: 'name' }, v.title ?? v.id),
          h('div', { class: 'sub' }, h('span', { class: `tag ${kind}` }, tagText),
            [v.channel_title, formatDuration(v.duration_sec)].filter(Boolean).join(' · '))),
        h('div', { class: 'tools' },
          itemAction('skip', 'Not now: back of the queue for a day'),
          itemAction('remove', 'Remove: no longer interested')));
      row.dataset.id = v.id;
      return row;
    }));
  }

  // ---------- drag to reorder Up next ----------

  function initPanelDrag(items) {
    items.addEventListener('dragstart', (e) => {
      const row = e.target.closest?.('.item');
      if (!row) return;
      dragging = row;
      row.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', row.dataset.id);
    });
    items.addEventListener('dragover', (e) => {
      if (!dragging) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      // Put the dragged row before the first row whose middle is below the pointer.
      const rows = [...items.querySelectorAll('.item:not(.dragging)')];
      const after = rows.find((r) => { const b = r.getBoundingClientRect(); return e.clientY < b.top + b.height / 2; });
      if (after) { if (dragging.nextSibling !== after) items.insertBefore(dragging, after); }
      else if (items.lastElementChild !== dragging) items.append(dragging);
    });
    items.addEventListener('drop', (e) => { if (dragging) e.preventDefault(); });
    items.addEventListener('dragend', async () => {
      if (!dragging) return;
      dragging.classList.remove('dragging');
      dragging = null;
      const ids = [...items.querySelectorAll('.item')].map((r) => r.dataset.id);
      try {
        await api('PUT', '/api/queue/order', { ids });
      } catch (err) {
        toast(err.message, 'error');
        refreshAfterDrag = true;
      }
      if (refreshAfterDrag) { refreshAfterDrag = false; refreshPanel(); }
    });
  }

  // ---------- check-in modal ----------

  const MODAL_CSS = `
    .overlay { position: fixed; inset: 0; z-index: 2147483001; background: rgba(0,0,0,.55); display: flex; align-items: center; justify-content: center; }
    .modal { width: min(600px, calc(100vw - 32px)); max-height: calc(100vh - 48px); overflow: auto; background: var(--ytq-bg);
      border-radius: 16px; box-shadow: 0 12px 48px rgba(0,0,0,.4); padding: 20px 24px; }
    .top { display: flex; align-items: center; justify-content: space-between; margin-bottom: 4px; }
    h2 { font-size: 20px; font-weight: 500; margin: 0; }
    h3 { font-size: 14px; font-weight: 500; margin: 18px 0 8px; display: flex; justify-content: space-between; align-items: baseline; }
    h3 small { font-weight: 400; color: var(--ytq-muted); font-size: 12px; }
    .row { display: flex; align-items: center; gap: 10px; padding: 6px 0; border-top: 1px solid var(--ytq-line); }
    .row:first-of-type { border-top: none; }
    .row img { width: 64px; height: 36px; border-radius: 4px; object-fit: cover; flex: none; background: var(--ytq-soft); }
    .row .text { flex: 1; min-width: 0; }
    .row .name { font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .row .sub { font-size: 12px; color: var(--ytq-muted); }
    .why { font-size: 11px; padding: 1px 6px; border-radius: 4px; background: var(--ytq-soft); color: var(--ytq-muted); margin-right: 4px; }
    .ytq-icon-btn.small[aria-pressed="true"] { background: var(--ytq-ok); color: #fff; }
    .empty { font-size: 13px; color: var(--ytq-muted); }
    .actions { display: flex; justify-content: flex-end; margin-top: 20px; }`;
  let modalOpen = false;

  async function openCheckin({ then, sessionStart = false } = {}) {
    if (modalOpen) return;
    modalOpen = true;
    let data;
    try {
      data = await api('GET', '/api/checkin');
    } catch (err) {
      modalOpen = false;
      toast(err.message, 'error');
      then?.();
      return;
    }
    const state = await store.get('checkin', freshCheckin());
    const { host, root } = shadowHost('ytq-checkin', MODAL_CSS);
    const pending = []; // functions that return a decision, or null

    // Recap: ✓ is the default (nothing changes), ↻ marks it to watch again, + saves a YouTube pick.
    const recapRows = (sessionStart ? [] : state.recap.slice().reverse()).map((r) => {
      const choice = segmented([{ value: 'ok', icon: 'check', title: 'Fine as it is' }, { value: 'rewatch', icon: 'again', title: 'Watch again later' }], 'ok');
      let save = false;
      const saveBtn = r.fromYouTube ? iconButton('plus', 'Save to backlog', () => {
        save = !save;
        saveBtn.setAttribute('aria-pressed', String(save));
      }, 'small') : null;
      saveBtn?.setAttribute('aria-pressed', 'false');
      pending.push(() => (choice.get() === 'rewatch' ? { id: r.id, action: 'rewatch' } : save ? { id: r.id, action: 'save' } : null));
      const what = { done: 'Watched', skip: 'Skipped', remove: 'Removed' }[r.action] ?? '';
      return h('div', { class: 'row' },
        h('img', { src: thumbnail(r.id), alt: '' }),
        h('div', { class: 'text' },
          h('div', { class: 'name', title: r.title ?? '' }, r.title ?? r.id),
          h('div', { class: 'sub' }, [what, r.fromYouTube ? 'from YouTube' : null, r.channelTitle, formatDuration(r.durationSec)].filter(Boolean).join(' · '))),
        choice.el, saveBtn);
    });

    // Decisions: Keep is the default, so doing nothing changes nothing.
    const decisionRows = (sessionStart ? [] : data.decisions).map((d) => {
      const choice = segmented([{ value: 'keep', label: 'Keep' }, { value: 'remove', label: 'Remove' }], 'keep');
      pending.push(() => (choice.get() === 'remove' ? { id: d.id, action: 'remove' } : null));
      return h('div', { class: 'row' },
        h('img', { src: thumbnail(d.id), alt: '' }),
        h('div', { class: 'text' },
          h('div', { class: 'name', title: d.title ?? '' }, d.title ?? d.id),
          h('div', { class: 'sub' }, h('span', { class: 'why' }, d.reason === 'skipped' ? `skipped ${d.skip_count}×` : 'new'),
            [d.channel_title, formatDuration(d.duration_sec)].filter(Boolean).join(' · '))),
        choice.el);
    });

    const picker = YTQ.directionPicker({ directions: data.directions, selectedIds: data.session.directions.map((d) => d.id) });
    const slider = YTQ.mixSlider(data.session.mix);
    const sessionSections = sessionStart ? [] : [
      h('h3', {}, 'Recap', h('small', {}, 'since the last check-in')),
      recapRows.length ? recapRows : h('div', { class: 'empty' }, 'Nothing watched since the last check-in.'),
      h('h3', {}, 'Decisions', h('small', {}, 'default: keep')),
      decisionRows.length ? decisionRows : h('div', { class: 'empty' }, 'Nothing to decide right now.'),
    ];

    let closing = false;
    const close = async () => {
      if (closing) return;
      closing = true;
      try {
        const decisions = pending.map((f) => f()).filter(Boolean);
        if (decisions.length) await api('POST', '/api/decisions', { decisions });
        await YTQ.applySession(api, picker, slider);
        await store.set('sessionChangedAt', Date.now());
      } catch (err) {
        toast(err.message, 'error');
      }
      await store.set('checkin', freshCheckin());
      window.removeEventListener('keydown', onKey, true);
      host.remove();
      modalOpen = false;
      then?.();
    };
    // Listen on window, capture phase, so YouTube's shortcuts (k, j, f...) never see keys meant for the modal.
    // Typing still works: stopping propagation doesn't cancel the key's default action.
    const onKey = (e) => {
      if (e.key === 'Escape' || (e.key === 'Enter' && root.activeElement === picker.input)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        close();
      } else if (root.activeElement) {
        e.stopImmediatePropagation();
      }
    };
    window.addEventListener('keydown', onKey, true);

    root.append(h('div', { class: 'overlay' },
      h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': sessionStart ? 'Choose what to watch' : 'Check-in' },
        h('div', { class: 'top' },
          h('h2', {}, sessionStart ? 'What do you want to watch now?' : 'Check-in'),
          iconButton('x', sessionStart ? 'Close (keeps your current direction)' : 'Close (keeps everything as shown)', close)),
        sessionStart ? h('p', { class: 'empty' }, 'Choose a direction for this session. Your video will keep playing while you choose.') : null,
        sessionSections,
        h('h3', {}, sessionStart ? 'Content direction' : 'Direction', h('small', {}, 'tick any, or type a new one')),
        picker.el,
        h('h3', {}, 'Mix'),
        slider.el,
        h('div', { class: 'actions' }, h('button', { type: 'button', class: 'ytq-primary', onclick: close }, sessionStart ? 'Use this direction' : 'Continue')))));
    document.body.append(host);
  }

  // ---------- wiring ----------

  let scanTimer;
  document.addEventListener('pointerdown', () => reportYoutubeActivity(), { passive: true });
  document.addEventListener('keydown', () => reportYoutubeActivity());
  document.addEventListener('scroll', () => reportYoutubeActivity(), { capture: true, passive: true });

  function scan() {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      addSaveButtons();
      ensureBar();
      ensurePanel();
      hookVideoEnd();
      scheduleReport();
    }, 400);
  }

  new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true });

  document.addEventListener('yt-navigate-finish', () => {
    if (currentId() !== endedFor) endedFor = null;
    scan();
    setTimeout(() => { refreshBarStatus(); refreshPanel(); }, 300);
  });

  const storageChanges = globalThis.browser?.storage?.onChanged?.addListener
    ? globalThis.browser.storage.onChanged
    : chrome.storage.onChanged;

  storageChanges.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.sessionChangedAt) refreshPanel();
    if (changes.autoAdvance) renderAutoButton();
    if (changes.serverUrl) { refreshBarStatus(); refreshPanel(); }
  });

  scan();
})();
