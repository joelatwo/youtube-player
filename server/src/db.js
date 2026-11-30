import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const DATA_DIR = process.env.DATA_DIR || path.resolve(import.meta.dirname, '../../data');

const SCHEMA = `
PRAGMA journal_mode = WAL;

-- Every video the system knows about: saved backlog, YouTube recommendations, history.
-- state: backlog | candidate | watched | removed | rewatch | unavailable
CREATE TABLE IF NOT EXISTS videos (
  id             TEXT PRIMARY KEY,
  title          TEXT,
  channel_id     TEXT,
  channel_title  TEXT,
  duration_sec   INTEGER,
  source         TEXT NOT NULL,            -- watch_later | saved | youtube | rss
  state          TEXT NOT NULL,
  added_at       TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  skip_count     INTEGER NOT NULL DEFAULT 0,
  seen_count     INTEGER NOT NULL DEFAULT 0, -- times YouTube recommended it to you
  recommendation_rank INTEGER,
  cooldown_until TEXT,
  watched_at     TEXT,
  rewatch_at     TEXT
);
CREATE INDEX IF NOT EXISTS videos_state ON videos(state);

CREATE TABLE IF NOT EXISTS watch_history (
  video_id      TEXT NOT NULL,
  title         TEXT,
  channel_id    TEXT,
  channel_title TEXT,
  duration_sec  INTEGER,
  product       TEXT,                     -- "YouTube" or "YouTube Music"
  watched_at    TEXT NOT NULL,
  PRIMARY KEY (video_id, watched_at)
);
CREATE INDEX IF NOT EXISTS watch_history_video ON watch_history(video_id);

CREATE TABLE IF NOT EXISTS search_history (
  query       TEXT NOT NULL,
  searched_at TEXT NOT NULL,
  PRIMARY KEY (query, searched_at)
);

CREATE TABLE IF NOT EXISTS subscriptions (
  channel_id TEXT PRIMARY KEY,
  title      TEXT,
  url        TEXT
);

CREATE TABLE IF NOT EXISTS playlists (
  name        TEXT PRIMARY KEY,
  video_count INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS directions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE,
  keywords    TEXT NOT NULL DEFAULT '[]',  -- JSON array, matched against title + channel
  channels    TEXT NOT NULL DEFAULT '[]',  -- JSON array of channel ids or titles
  mix_backlog INTEGER NOT NULL DEFAULT 1,  -- remembered slider position for this direction
  mix_new     INTEGER NOT NULL DEFAULT 3,
  selected    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id TEXT NOT NULL,
  action   TEXT NOT NULL,
  at       TEXT NOT NULL
);
`;

export function openDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const db = new DatabaseSync(path.join(DATA_DIR, 'youtube.db'));
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

// Columns added after the first release; CREATE TABLE IF NOT EXISTS won't add them to old files.
function migrate(db) {
  const has = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
  if (!has('watch_history', 'duration_sec')) db.exec('ALTER TABLE watch_history ADD COLUMN duration_sec INTEGER');
  // When a row entered the database (not when it was watched), so a review can pick up
  // everything new since the last one, including older videos from a fresh import.
  for (const col of ['handle', 'added_at', 'fetched_at', 'last_error']) {
    if (!has('subscriptions', col)) db.exec(`ALTER TABLE subscriptions ADD COLUMN ${col} TEXT`);
  }
  if (!has('watch_history', 'recorded_at')) db.exec('ALTER TABLE watch_history ADD COLUMN recorded_at TEXT');
  if (!has('videos', 'recommendation_rank')) db.exec('ALTER TABLE videos ADD COLUMN recommendation_rank INTEGER');
  db.prepare('UPDATE settings SET value = ? WHERE key = ? AND value = ?')
    .run(JSON.stringify({ backlog: 1, new: 3 }), 'mix', JSON.stringify({ backlog: 2, new: 1 }));
  db.prepare('UPDATE directions SET mix_backlog = 1, mix_new = 3 WHERE mix_backlog = 2 AND mix_new = 1').run();
  db.exec(`CREATE TRIGGER IF NOT EXISTS watch_history_recorded AFTER INSERT ON watch_history
    WHEN NEW.recorded_at IS NULL
    BEGIN
      UPDATE watch_history SET recorded_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE video_id = NEW.video_id AND watched_at = NEW.watched_at;
    END`);
}

export const nowIso =() => new Date().toISOString();

export function addHours(iso, hours) {
  return new Date(new Date(iso).getTime() + hours * 3600_000).toISOString();
}

export function transaction(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getSetting(db, key, fallback) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : fallback;
}

export function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value));
}
