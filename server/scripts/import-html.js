// Import pages saved from the browser. See src/importHtml.js for what is supported.
//
//   node scripts/import-html.js <file.htm> [more files...] [--dry-run]
//
// The server also does this on its own: drop saved pages into data/inbox/.

import { openDb } from '../src/db.js';
import { importHtmlFile } from '../src/importHtml.js';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const files = args.filter((a) => !a.startsWith('--'));
if (!files.length) {
  console.error('usage: node scripts/import-html.js <file.htm> [...] [--dry-run]');
  process.exit(1);
}

const db = openDb();
for (const file of files) {
  const result = importHtmlFile(db, file, { dryRun });
  if (!result) { console.warn(`${file}: not a page this script recognises, skipped`); continue; }
  console.log(result.summary);
  if (result.sample) console.log(result.sample);
}
