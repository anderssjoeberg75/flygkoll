import "server-only";
import type Database from "better-sqlite3";
import { db } from "./db";

/**
 * Räknare för misslyckade försök per nyckel inom ett tidsfönster, lagrade i SQLite så att de
 * överlever omstarter och delas mellan processer.
 */
export type Limit = { key: string; max: number; windowMs: number };

let lastPurge = 0;
function purge(now: number, database: Database.Database) {
  if (database === db) {
    if (now - lastPurge < 10 * 60e3) return;
    lastPurge = now;
  }
  // fönster är som längst ett dygn
  database.prepare("DELETE FROM rate_limits WHERE window_start < ?").run(now - 24 * 3600e3);
}

function current(l: Limit, now: number, database: Database.Database) {
  const row = database.prepare("SELECT count, window_start FROM rate_limits WHERE key = ?").get(l.key) as { count: number; window_start: number } | undefined;
  if (!row || now - row.window_start >= l.windowMs) return { count: 0, windowStart: now };
  return { count: row.count, windowStart: row.window_start };
}

/** Om någon av gränserna är nådd: millisekunder kvar tills den släpper, annars 0. */
export function blockedFor(limits: Limit[], now = Date.now(), database: Database.Database = db): number {
  purge(now, database);
  let wait = 0;
  for (const l of limits) {
    const c = current(l, now, database);
    if (c.count >= l.max) wait = Math.max(wait, c.windowStart + l.windowMs - now);
  }
  return wait;
}

/** Räknar ett försök mot varje gräns. */
export function hit(limits: Limit[], now = Date.now(), database: Database.Database = db) {
  const up = database.prepare(
    `INSERT INTO rate_limits (key, count, window_start) VALUES (?, 1, ?)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN ? - window_start >= ? THEN 1 ELSE count + 1 END,
       window_start = CASE WHEN ? - window_start >= ? THEN ? ELSE window_start END`
  );
  database.transaction(() => {
    for (const l of limits) up.run(l.key, now, now, l.windowMs, now, l.windowMs, now);
  })();
}

/**
 * Kontrollerar spärren och reserverar ett försök i samma SQLite-transaktion (#46, #40).
 * Returnerar kvarvarande väntetid i ms om någon gräns är nådd (utan att räkna upp), annars 0.
 */
export function takeSlot(limits: Limit[], now = Date.now(), database: Database.Database = db): number {
  const up = database.prepare(
    `INSERT INTO rate_limits (key, count, window_start) VALUES (?, 1, ?)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN ? - window_start >= ? THEN 1 ELSE count + 1 END,
       window_start = CASE WHEN ? - window_start >= ? THEN ? ELSE window_start END`
  );
  return database.transaction(() => {
    purge(now, database);
    let wait = 0;
    for (const l of limits) {
      const c = current(l, now, database);
      if (c.count >= l.max) wait = Math.max(wait, c.windowStart + l.windowMs - now);
    }
    if (wait > 0) return wait;
    for (const l of limits) up.run(l.key, now, now, l.windowMs, now, l.windowMs, now);
    return 0;
  })();
}

/** Minskar räknaren med 1 (t.ex. återlämnar en förhandsreserverad IP-plats vid lyckad inloggning, #46). */
export function release(keys: string[], database: Database.Database = db) {
  const dec = database.prepare("UPDATE rate_limits SET count = MAX(0, count - 1) WHERE key = ?");
  database.transaction(() => {
    for (const k of keys) dec.run(k);
  })();
}

export function reset(keys: string[], database: Database.Database = db) {
  const del = database.prepare("DELETE FROM rate_limits WHERE key = ?");
  for (const k of keys) del.run(k);
}
