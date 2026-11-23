// Small text helpers shared by the queue matcher and the analysis script.

export const STOPWORDS = new Set(`
a an and are as at be but by can do does for from get got has have how i if in into is it its
just me my no not of on or our out so than that the their them then there these they this to
too up us was we what when where which who why will with you your vs ft feat official video
videos full new best part episode ep live shorts short trailer review reaction reacts first
ever every one two all more most very really make made making use using way things thing
youtube channel watch here now today week day year years time vs. about after before over
under again back still only also off down like know need want should could would 2019 2020
2021 2022 2023 2024 2025 2026
`.trim().split(/\s+/));

export function tokenize(text) {
  return (text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}+#]+/gu, ' ')
    .split(' ')
    .filter((t) => t.length > 2 && !/^\d+$/.test(t));
}

export function keywordsFromText(text) {
  return [...new Set(tokenize(text).filter((t) => !STOPWORDS.has(t)))];
}

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.map((r) => r.map((v) => v.trim())).filter((r) => r.some(Boolean));
}

// Some YouTube layouts run the channel and stats into the title text, e.g.
// "How to design X*Top 10*Adam in Wales - Board Game Design11K 7y ago". Cut that tail off.
const STATS_TAIL = /^[\s•·]*(?:\d[\d.,]*\s*[KMB]?\s*(?:views?)?)?[\s•·]*(?:Streamed\s+)?(?:\d+\s*\w+\s+ago)?\s*$/i;
export function cleanTitle(title, channelTitle) {
  if (!title || !channelTitle) return title ?? null;
  const at = title.lastIndexOf(channelTitle);
  if (at <= 0) return title;
  return STATS_TAIL.test(title.slice(at + channelTitle.length)) ? title.slice(0, at).trim() : title;
}
