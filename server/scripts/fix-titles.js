// One-off: trim channel and stats that an older extension build ran into recommendation titles.
import { openDb } from '../src/db.js';
import { cleanTitle } from '../src/text.js';

const db = openDb();
const update = db.prepare('UPDATE videos SET title = ? WHERE id = ?');
let fixed = 0;
for (const v of db.prepare('SELECT id, title, channel_title FROM videos WHERE title IS NOT NULL').all()) {
  const t = cleanTitle(v.title, v.channel_title);
  if (t !== v.title) { update.run(t, v.id); fixed++; console.log(`${v.title}\n  -> ${t}`); }
}
console.log(`Fixed ${fixed} titles.`);
