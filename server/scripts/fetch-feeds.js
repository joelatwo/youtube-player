// Check every subscribed channel for new uploads (last 45 days, no Shorts) and add them as
// "new" candidates. Same as the refresh button in Up next, but never skipped.
//
//   npm run fetch

import { openDb } from '../src/db.js';
import { fetchSubscriptionFeeds } from '../src/subscriptions.js';

const db = openDb();
const count = db.prepare('SELECT COUNT(*) n FROM subscriptions').get().n;
if (!count) {
  console.log('No subscriptions yet. Save youtube.com/feed/channels (scroll to the bottom first) and import it:');
  console.log('  node scripts/import-html.js "All subscriptions - YouTube.html"');
  process.exit(0);
}
console.log(`Checking ${count} channels...`);
const r = await fetchSubscriptionFeeds(db);
console.log(`${r.added} new videos from ${r.channels} channels in ${r.seconds}s; left out ${r.skippedShorts} Shorts.`);
if (r.failed.length) console.log(`Failed (${r.failed.length}):\n  ${r.failed.join('\n  ')}`);
