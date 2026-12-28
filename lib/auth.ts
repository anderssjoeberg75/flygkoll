import "server-only";
import crypto from "node:crypto";
import util from "node:util";
import type Database from "better-sqlite3";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { db } from "./db";
import { pickClientIp, trustedProxyHops } from "./net";

const COOKIE = "flygkoll_session";
const SESSION_DAYS = 30;

const scryptAsync = util.promisify(crypto.scrypt);

export type User = {
  id: string;
  org_id: string;
  email: string;
  first_name: string;
  last_name: string;
  role: "admin" | "pilot" | "viewer";
  photo: string | null;
  default_drone_id: string | null;
  theme: string;
  license_number: string | null;
  license_expiry: string | null;
  license_classes: string;
  org_name: string;
  wind_yellow: number;
  wind_red: number;
  logo_url: string | null;
  must_change_password?: number;
  disabled_at?: string | null;
};

/* ---------- Klientens IP (för spärr av försök, #27, #31) ---------- */
/**
 * Klientens adress från X-Forwarded-For/X-Real-IP – men bara om FLYGKOLL_TRUST_PROXY anger att en
 * reverse proxy står framför appen. Annars null: utan proxy kan klienten själv skicka valfri header.
 */
export async function clientIp(): Promise<string | null> {
  const hops = trustedProxyHops(process.env.FLYGKOLL_TRUST_PROXY);
  if (hops === 0) return null;
  const h = await headers();
  return pickClientIp(h.get("x-forwarded-for"), h.get("x-real-ip"), hops);
}

/* ---------- Asynkron Scrypt (#6) ---------- */
export async function hashPassword(pw: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const hash = (await scryptAsync(pw, salt, 64)) as Buffer;
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [, saltHex, hashHex] = stored.split("$");
  if (!saltHex || !hashHex) return false;
  const hash = (await scryptAsync(pw, Buffer.from(saltHex, "hex"), 64)) as Buffer;
  const expected = Buffer.from(hashHex, "hex");
  return expected.length === hash.length && crypto.timingSafeEqual(hash, expected);
}

/* ---------- Sessioner (#5, #8) ---------- */
export async function currentSessionToken(): Promise<string | null> {
  const jar = await cookies();
  return jar.get(COOKIE)?.value ?? null;
}

let lastCleanup = 0;
export function cleanupExpiredSessions() {
  const now = Date.now();
  if (now - lastCleanup > 3600e3) {
    lastCleanup = now;
    try {
      db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(new Date().toISOString());
    } catch (e) {
      // ska inte stoppa inloggningen, men får inte heller försvinna tyst (#28)
      console.error("[flygkoll] kunde inte rensa utgångna sessioner:", e);
    }
  }
}

/** Skapar ett nytt sessionstoken och avslutar eventuellt tidigare token i samma transaktion (#43). */
export function rotateSessionInDb(
  userId: string,
  prevToken: string | null | undefined,
  expiresIso: string,
  database: Database.Database = db
): string {
  const token = crypto.randomBytes(32).toString("base64url");
  database.transaction(() => {
    if (prevToken) database.prepare("DELETE FROM sessions WHERE token = ?").run(prevToken);
    database.prepare("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)").run(token, userId, expiresIso);
  })();
  return token;
}

export async function createSession(userId: string): Promise<string> {
  cleanupExpiredSessions();
  const jar = await cookies();
  const prevToken = jar.get(COOKIE)?.value;
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5);
  const token = rotateSessionInDb(userId, prevToken, expires.toISOString());
  jar.set(COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production" && process.env.FLYGKOLL_INSECURE_COOKIE !== "1",
    path: "/",
    expires,
  });
  return token;
}

export async function destroySession() {
  const jar = await cookies();
  const token = jar.get(COOKIE)?.value;
  if (token) db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
  jar.delete(COOKIE);
}

export async function getUser(): Promise<User | null> {
  cleanupExpiredSessions();
  const token = (await cookies()).get(COOKIE)?.value;
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT u.id, u.org_id, u.email, u.first_name, u.last_name, u.role,
              (CASE WHEN u.photo IS NOT NULL AND u.photo != '' THEN ('/api/avatar/' || u.id) ELSE NULL END) AS photo,
              u.default_drone_id, u.theme, u.license_number, u.license_expiry, u.license_classes,
              u.must_change_password, u.disabled_at,
              o.name AS org_name, o.wind_yellow, o.wind_red,
              (CASE WHEN o.logo_url LIKE 'data:%' THEN ('/api/org/logo/' || o.id) ELSE NULL END) AS logo_url
       FROM sessions s JOIN users u ON u.id = s.user_id JOIN orgs o ON o.id = u.org_id
       WHERE s.token = ? AND s.expires_at > ? AND (u.disabled_at IS NULL OR u.disabled_at = '')`
    )
    .get(token, new Date().toISOString()) as User | undefined;
  return row ?? null;
}

/**
 * För API-routes: inloggad användare, eller null. Konton med tillfälligt lösenord räknas som
 * ej inloggade tills lösenordet är bytt, precis som i requireUser (#37).
 */
export async function getActiveUser(): Promise<User | null> {
  const u = await getUser();
  return u && u.must_change_password !== 1 ? u : null;
}

/* ---------- Behörigheter (#4, #20) ---------- */
export async function requireUser(allowMustChange = false): Promise<User> {
  const u = await getUser();
  if (!u) redirect("/login");
  if (u.must_change_password === 1 && !allowMustChange) {
    redirect("/settings?must_change=1");
  }
  return u;
}

/** Tillåter endast admin och pilot. Läsare (viewer) omdirigeras (#4). */
export async function requireWriter(): Promise<User> {
  const u = await requireUser();
  if (u.role === "viewer") {
    redirect("/");
  }
  return u;
}

export async function requireAdmin(): Promise<User> {
  const u = await requireUser();
  if (u.role !== "admin") redirect("/");
  return u;
}

export const displayName = (
  u: { first_name?: string | null; last_name?: string | null; email?: string | null },
  fallback = "Okänd pilot"
) => `${u.first_name ?? ""} ${u.last_name ?? ""}`.trim() || u.email || fallback;
