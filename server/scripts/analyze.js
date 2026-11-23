// Regenerate data/analysis.md by hand (the server also does this daily and after imports).
//
//   node scripts/analyze.js [--months 12]

import { openDb } from '../src/db.js';
import { writeAnalysis } from '../src/analysis.js';

const i = process.argv.indexOf('--months');
const { file, report } = writeAnalysis(openDb(), { months: i > 0 ? Number(process.argv[i + 1]) : 12 });
console.log(report);
console.log(`\n(saved to ${file})`);
