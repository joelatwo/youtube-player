// Review what you've watched since the last review. See src/review.js.
//
//   npm run review               videos added since the last review (moves the marker)
//   npm run review -- --days 14  look back over videos watched in the last 14 days
//   npm run review -- --all      look back over all history

import { openDb } from '../src/db.js';
import { runReview } from '../src/review.js';

const args = process.argv.slice(2);
const i = args.indexOf('--days');
const { file, report } = runReview(openDb(), { days: i >= 0 ? Number(args[i + 1]) : null, all: args.includes('--all') });
console.log(report);
console.log(`(saved to ${file}; full report rebuilt in data/analysis.md)`);
