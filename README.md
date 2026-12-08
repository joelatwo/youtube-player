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
| Start of a new session | After an hour without YouTube activity, the first video brings up a direction picker. It keeps playing while you choose what to watch. |
| Top of the sidebar | **Up next**: the next 25 from your mixed queue (Saved / Again / New), in a scrolling list. Click to play; hover for not now / remove; drag to reorder. Your order decides what plays next, until you change direction or mix. Buttons: auto-advance on/off, check in, refresh. |
| When a video ends | Your next queued video plays instead of YouTube's pick. If your queue is empty, YouTube's autoplay goes ahead. Real playlists you start are left alone. |
| Every 3 videos, or 3 skips in a row | The **check-in**: recap (✓ or ↻ watch again, ＋ for YouTube picks), decisions (default Keep), direction chips plus a text box, and the mix slider. ✕, Esc and Continue all apply what's shown. |
| Toolbar button | Directions, mix slider and auto-advance, any time. |
| Options page | The server address (later: your home box). |

"New" videos come from two places, and only those that fit a ticked direction are queued. The
default mix is three new videos for each saved video. Matching new videos are ranked using both
their order in YouTube's recommendations (70% of the ranking) and their fit to your selected
directions (30%). Starting a video outside a real playlist marks it watched and removes it from
the queue; use
**Watch again** or **＋ Save** to add it back.
- **Pages you browse**: the extension reports the videos on the home page, the sidebar next to
  a video, your subscriptions feed, search results and channel pages. Shorts and live streams
  are left out.
- **Your subscriptions**: the server reads each subscribed channel's public uploads feed and adds
  uploads from the last 45 days (no Shorts). It does this when you press **refresh** in Up next
  (at most every 30 minutes) or run `npm run fetch`. A video from a channel you subscribe to
  ranks a little higher.

To load your subscriptions, save youtube.com/feed/channels (scroll to the bottom first, then
Ctrl+S) and run `node scripts/import-html.js "All subscriptions - YouTube.html"`, or drop the
page into `data/inbox/` before a review. After that, opening that page with the extension on
adds any new subscriptions by itself.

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

Directions are seeded from `data/directions.json` with `npm run seed`.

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
| PUT | `/api/queue/order` | The order you dragged Up next into (`{ ids: [...] }`) |
| POST | `/api/videos` | Save a video to the backlog (`{ id, title, channelId, channelTitle, durationSec }`) |
| POST | `/api/videos/:id/started` | Mark a video watched as soon as playback begins |
| POST | `/api/recommendations` | Report recommendations seen on YouTube (`{ videos: [...] }`) |
| POST | `/api/videos/:id/action` | `{ action }`: `done`, `skip`, `remove`, `rewatch`, `save` or `keep` |
| POST | `/api/decisions` | Several actions at once (check-in modal) |
| GET/POST/PATCH/DELETE | `/api/directions` | Saved directions |
| GET/PUT | `/api/session` | Ticked directions and the mix slider (`{ directionIds, mix: { backlog, new } }`) |
| GET | `/api/checkin` | Data for the check-in modal |
| GET/POST | `/api/subscriptions` | Subscribed channels; add some (`{ channels: [{ channelId or handle, title }] }`) |
| POST | `/api/subscriptions/fetch` | Check subscribed channels for new uploads (`{ force: true }` skips the 30-minute limit) |

Rules: skip = back to the backlog with a 24-hour cooldown. Watch again = back in the queue after
14 days. The backlog plays oldest first among equally good matches.
