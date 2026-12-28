import "server-only";
import type Database from "better-sqlite3";
import { db } from "./db";
import { displayName } from "./auth";

export function orgMembers(orgId: string) {
  const rows = db
    .prepare(
      `SELECT id, first_name, last_name, email, role,
              (CASE WHEN photo IS NOT NULL AND photo != '' THEN ('/api/avatar/' || id) ELSE NULL END) AS photo,
              license_number, license_expiry, license_classes, disabled_at
       FROM users
       WHERE org_id = ? AND (disabled_at IS NULL OR disabled_at = '')
       ORDER BY first_name, email`
    )
    .all(orgId) as {
    id: string;
    first_name: string;
    last_name: string;
    email: string;
    role: string;
    photo: string | null;
    license_number: string | null;
    license_expiry: string | null;
    license_classes: string;
    disabled_at: string | null;
  }[];
  return rows.map((r) => ({ ...r, name: displayName(r) }));
}

/** Inaktiverade medlemmar – visas för administratörer så att de kan återaktiveras (#36). */
export function disabledMembers(orgId: string) {
  const rows = db
    .prepare(
      `SELECT id, first_name, last_name, email, role, disabled_at FROM users
       WHERE org_id = ? AND disabled_at IS NOT NULL AND disabled_at != ''
       ORDER BY disabled_at DESC`
    )
    .all(orgId) as { id: string; first_name: string; last_name: string; email: string; role: string; disabled_at: string }[];
  return rows.map((r) => ({ ...r, name: displayName(r) }));
}

const VALID_ROLES = new Set(["admin", "pilot", "viewer"]);

/**
 * Ändrar roll på en medlem i samma organisation i en transaktion.
 * Kontrollerar att anroparen fortfarande är aktiv admin och att minst en annan aktiv admin
 * alltid finns kvar om målanvändaren degraderas från admin (#45, #58).
 */
export function setMemberRole(
  admin: { id: string; org_id: string },
  userId: string,
  roleRaw: string,
  database: Database.Database = db
): boolean {
  if (userId === admin.id || !VALID_ROLES.has(roleRaw)) return false;
  return database.transaction(() => {
    const actor = database
      .prepare("SELECT 1 FROM users WHERE id = ? AND org_id = ? AND role = 'admin' AND (disabled_at IS NULL OR disabled_at = '')")
      .get(admin.id, admin.org_id);
    if (!actor) return false;

    const target = database
      .prepare("SELECT role, disabled_at FROM users WHERE id = ? AND org_id = ?")
      .get(userId, admin.org_id) as { role: string; disabled_at: string | null } | undefined;
    if (!target) return false;

    const targetIsActiveAdmin = target.role === "admin" && (!target.disabled_at || target.disabled_at === "");
    if (targetIsActiveAdmin && roleRaw !== "admin") {
      const otherAdmins = (
        database
          .prepare("SELECT COUNT(*) AS n FROM users WHERE org_id = ? AND role = 'admin' AND (disabled_at IS NULL OR disabled_at = '') AND id != ?")
          .get(admin.org_id, userId) as { n: number }
      ).n;
      if (otherAdmins < 1) return false;
    }

    const res = database.prepare("UPDATE users SET role = ? WHERE id = ? AND org_id = ?").run(roleRaw, userId, admin.org_id);
    return res.changes === 1;
  })();
}

/**
 * Inaktiverar en medlem i samma organisation och avslutar endast dennes sessioner om användaren
 * faktiskt tillhör organisationen. Säkerställer också att minst en aktiv admin alltid finns kvar (#45, #49, #58).
 */
export function disableMember(
  admin: { id: string; org_id: string },
  userId: string,
  database: Database.Database = db
): boolean {
  if (userId === admin.id) return false;
  return database.transaction(() => {
    const actor = database
      .prepare("SELECT 1 FROM users WHERE id = ? AND org_id = ? AND role = 'admin' AND (disabled_at IS NULL OR disabled_at = '')")
      .get(admin.id, admin.org_id);
    if (!actor) return false;

    const target = database
      .prepare("SELECT role, disabled_at FROM users WHERE id = ? AND org_id = ?")
      .get(userId, admin.org_id) as { role: string; disabled_at: string | null } | undefined;
    if (!target) return false;

    const targetIsActiveAdmin = target.role === "admin" && (!target.disabled_at || target.disabled_at === "");
    if (targetIsActiveAdmin) {
      const otherAdmins = (
        database
          .prepare("SELECT COUNT(*) AS n FROM users WHERE org_id = ? AND role = 'admin' AND (disabled_at IS NULL OR disabled_at = '') AND id != ?")
          .get(admin.org_id, userId) as { n: number }
      ).n;
      if (otherAdmins < 1) return false;
    }

    const res = database.prepare("UPDATE users SET disabled_at = datetime('now') WHERE id = ? AND org_id = ?").run(userId, admin.org_id);
    if (res.changes !== 1) return false;
    database.prepare("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE id = ? AND org_id = ?)").run(userId, admin.org_id);
    return true;
  })();
}
