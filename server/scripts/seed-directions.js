// Load starting directions from data/directions.json:
//   [{ "name": "Rust / systems", "keywords": ["rust", "zig"], "channels": ["No Boilerplate"] }]
// Existing directions with the same name get their keywords and channels updated.

import fs from 'node:fs';
import path from 'node:path';
import { openDb, DATA_DIR, nowIso } from '../src/db.js';
import { keywordsFromText } from '../src/text.js';

const file = path.resolve(process.argv[2] ?? path.join(DATA_DIR, 'directions.json'));
const directions = JSON.parse(fs.readFileSync(file, 'utf8'));
const db = openDb();
const upsert = db.prepare(`INSERT INTO directions (name, keywords, channels, created_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(name) DO UPDATE SET keywords = excluded.keywords, channels = excluded.channels`);
for (const d of directions) {
  upsert.run(d.name, JSON.stringify(d.keywords ?? keywordsFromText(d.name)), JSON.stringify(d.channels ?? []), nowIso());
  console.log(`- ${d.name}`);
}
console.log(`${directions.length} directions loaded.`);
