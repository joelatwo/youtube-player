# YouTube queue

A personal backlog and queue that runs alongside YouTube. A Firefox extension adds save and
triage buttons to youtube.com and plays the next video from your own queue. A small Node
server keeps the data in SQLite.

## Quick start (on this PC)

1. Start the server and leave it running:
   ```
   cd server
   npm install
   npm start
   ```
2. In Firefox, install the Mozilla-signed XPI using the [self-distribution steps](#firefox-self-distribution).
3. Open YouTube. For development, reload the add-on in `about:debugging` and refresh the YouTube tab.

### Firefox self-distribution

The extension is signed by Mozilla for permanent installation in Firefox, but is not publicly
listed on AMO. To create the signed XPI:

1. Run `npm install` from the project root.
2. Create an AMO account and generate API credentials at
   [AMO API keys](https://addons.mozilla.org/developers/addon/api/key/).
3. In PowerShell, set the credentials for this terminal session and run the linter and signer:
   ```
   $env:WEB_EXT_API_KEY = "your AMO JWT issuer"
   $env:WEB_EXT_API_SECRET = "your AMO JWT secret"
   npm run extension:lint
   npm run extension:sign
   ```
4. Install the resulting `.xpi` from `web-ext-artifacts` in Firefox via **Add-ons and themes**
   → gear menu → **Install Add-on From File…**.

Keep the API credentials private; they are read from environment variables and are not saved
in the repository. Firefox may require Mozilla to review the first submission before the XPI
is available.

### What you get

| Where | What |
|---|---|
| Any thumbnail | **＋ Add** saves the video to your backlog. The button stays visible; it shows Added or Retry, with a clear success/error message. Shorts and playlists don't get one. |
| Under the player | **✓** done · **⏭** skip (back to the backlog for 24 h) · **✕** remove · **↻** watch again (back in 14 days) · **＋ Save for later**. The first three play your next video. |
| Start of a new session | After an hour without YouTube activity, the first video brings up generated topic tags from your saved videos. It keeps playing while you choose what to watch. |
| Top of the sidebar | **Up next**: the next 12 from your mixed queue (Saved / Again / New), in a scrolling list. Click to play; hover for save for later / not now / remove; drag to reorder. Saving keeps it in the current list so you can still play it now; future queue refreshes treat it as saved. Your order decides what plays next, until you change topics or mix. Buttons: auto-advance on/off, check in, refresh YouTube recommendations. |
| When a video ends | Your next queued video plays instead of YouTube's pick. If your queue is empty, YouTube's autoplay goes ahead. Real playlists you start are left alone. |
| Every 3 videos, or 3 skips in a row | The **check-in**: recap (✓ or ↻ watch again, ＋ for YouTube picks), decisions (default Keep), generated topic tags, and the mix slider. ✕, Esc and Continue all apply what's shown. |
| Toolbar button | Saved-video topic tags, mix slider and auto-advance, any time. |
| Options page | The server address (later: your home box). |

The queue uses saved backlog and due rewatch videos, plus YouTube recommendations seen on the
home page, the related sidebar, search results and channel pages. Subscription-feed and RSS
uploads are no longer added to the queue. Older YouTube candidates do not record which page
they came from, so any previously captured from the subscription feed cannot be distinguished
retroactively. Shorts and live streams are left out. Topic tags are generated from
saved-video titles and channel names; selecting tags filters both saved videos and YouTube
recommendations, while leaving them unselected shows all. The default mix is three new videos for
each saved video. Matching recommendations are ranked using both their order in YouTube's
recommendations (70% of the ranking) and their fit to the selected topics (30%). Starting a video
outside a real playlist marks it watched and removes it from the queue; use **Watch again** or
**＋ Save** to add it back.

Subscription names can still be imported for historical review reports. Save
youtube.com/feed/channels (scroll to the bottom first, then Ctrl+S) and run
`node scripts/import-html.js "All subscriptions - YouTube.html"`, or drop the page into
`data/inbox/` before a review. After that, opening the page with the extension on records new
subscriptions for reports; it does not add their uploads to the queue.

## 1. Export your YouTube data

1. Go to https://takeout.google.com and click **Deselect all**.
2. Tick **YouTube and YouTube Music**.
3. Click **Multiple formats** and set **history** to **JSON** (the default is HTML).
4. Click **All YouTube data included** and keep at least: history, playlists, subscriptions.
5. **Next step**, then **Export once**, **.zip**, then **Create export**. Google emails you when it is ready (minutes to hours).
6. Extract the zip into the `takeout/` folder here (you should end up with `takeout/Takeout/...`).

## 2. Import and analyse (on this PC)

```
cd server
npm install
npm run import        # Takeout -> data/youtube.db (looks up Watch Later titles)
npm run analyze       # writes data/analysis.md
```

**No Takeout?** Save the pages from the browser instead (Ctrl+S, "Webpage, Complete"). Scroll
to the bottom first, because a saved page only holds what was loaded:
- History: myactivity.google.com/product/youtube
- Watch Later: youtube.com/playlist?list=WL

```
node scripts/import-html.js "path/to/YouTube History.htm" "path/to/Watch later - YouTube.htm"
```

### Keeping it current

Nothing runs on a schedule. When you want to look at what you've been watching, run a review:

```
npm run review               # videos added since the last review
npm run review -- --days 14  # look back 14 days (doesn't move the "last review" marker)
npm run review -- --all      # look back over everything
```

A review:
1. Imports any saved pages you dropped into `data/inbox/` (duplicates are skipped; pages move
   to `data/inbox/imported/`).
2. Lists the recently watched videos by direction, and those that no direction covers, with a
   hint for the closest direction. Saved as `data/reviews/<date>.md`.
3. Rebuilds the full report, `data/analysis.md`.

`POST /api/review` does the same thing, so a button can trigger it later. Videos you finish
through the queue go into history as you watch, so there is always something new to review.
- **Shorts are never kept**: anything 3 minutes or under, a `/shorts/` link, or a `#shorts` tag is
  left out of history and recommendations. Videos you save yourself are always kept.

Historical review categories are seeded from `data/directions.json` with `npm run seed`.
Queue topics are generated dynamically from saved-video titles and channel names instead.

## 3. Run on the home box (Windows + Docker)

Copy this folder, including `data/`, to the box, then:

```
docker compose up -d --build
```

The API listens on port 4600. Allow it through Windows Firewall on the box:

```
New-NetFirewallRule -DisplayName "yt-queue" -Direction Inbound -Protocol TCP -LocalPort 4600 -Action Allow
```

Check it from your PC: `http://<box-name>:4600/api/health`.

## API (for the extension)

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/queue?count=5&exclude=id1,id2` | Mixed queue for the current session |
| GET | `/api/tags` | Generated topic tags from saved backlog and due rewatch videos |
| PUT | `/api/queue/order` | The order you dragged Up next into (`{ ids: [...] }`) |
| POST | `/api/videos` | Save a video to the backlog (`{ id, title, channelId, channelTitle, durationSec }`) |
| POST | `/api/videos/:id/started` | Mark a video watched as soon as playback begins |
| POST | `/api/recommendations` | Report recommendations seen on YouTube (`{ videos: [...] }`) |
| POST | `/api/videos/:id/action` | `{ action }`: `done`, `skip`, `remove`, `rewatch`, `save` or `keep` |
| POST | `/api/decisions` | Several actions at once (check-in modal) |
| GET/POST/PATCH/DELETE | `/api/directions` | Saved directions |
| GET/PUT | `/api/session` | Selected generated tags and the mix slider (`{ tags, mix: { backlog, new } }`) |
| GET | `/api/checkin` | Data for the check-in modal |
| GET/POST | `/api/subscriptions` | Subscribed channels; add some (`{ channels: [{ channelId or handle, title }] }`) |
| POST | `/api/subscriptions/fetch` | Import subscribed-channel uploads as RSS candidates; these are excluded from the queue |

Rules: skip = back to the backlog with a 24-hour cooldown. Watch again = back in the queue after
14 days. Due rewatches stay first; saved videos are shuffled in batches of five most recent,
three random and two oldest, then mixed with YouTube recommendations using the selected ratio.
