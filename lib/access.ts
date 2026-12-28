import "server-only";
import type Database from "better-sqlite3";
import { db } from "./db";

/** SQL-villkor för briefingar användaren får se: egna eller delade inom organisationen (#33). */
export const VISIBLE_BRIEFING = "org_id = ? AND (user_id = ? OR shared = 1)";

/**
 * Hämtar en briefing om användaren får se den – annars undefined. Används överallt där ett
 * briefing-id kommer utifrån (formulär, länkar, sparade kopplingar) så att privata briefingar
 * (shared = 0) inte läcker till andra i organisationen.
 */
export function getAccessibleBriefing<T = { id: string }>(user: { id: string; org_id: string }, id: string | null | undefined, cols = "id"): T | undefined {
  if (!id) return undefined;
  return db.prepare(`SELECT ${cols} FROM briefings WHERE id = ? AND ${VISIBLE_BRIEFING}`).get(id, user.org_id, user.id) as T | undefined;
}

/**
 * Raderar en briefing om användaren är ägare eller admin i organisationen, och nollställer
 * eventuella kopplade briefing_id i flights och checklist_runs i samma transaktion (#44).
 */
export function deleteBriefingRecord(
  user: { id: string; org_id: string; role: string },
  id: string,
  database: Database.Database = db
): boolean {
  return database.transaction(() => {
    const res = database
      .prepare("DELETE FROM briefings WHERE id = ? AND org_id = ? AND (user_id = ? OR ? = 'admin')")
      .run(id, user.org_id, user.id, user.role);
    if (res.changes === 0) return false;
    database.prepare("UPDATE flights SET briefing_id = NULL WHERE briefing_id = ? AND org_id = ?").run(id, user.org_id);
    database
      .prepare("UPDATE checklist_runs SET briefing_id = NULL WHERE briefing_id = ? AND checklist_id IN (SELECT id FROM checklists WHERE org_id = ?)")
      .run(id, user.org_id);
    return true;
  })();
}

/** Byter namn på en briefing – endast ägare eller admin i samma organisation får ändra (#45). */
export function renameBriefingRecord(
  user: { id: string; org_id: string; role: string },
  id: string,
  name: string,
  database: Database.Database = db
): boolean {
  if (!name) return false;
  const res = database
    .prepare("UPDATE briefings SET name = ? WHERE id = ? AND org_id = ? AND (user_id = ? OR ? = 'admin')")
    .run(name, id, user.org_id, user.id, user.role);
  return res.changes > 0;
}
