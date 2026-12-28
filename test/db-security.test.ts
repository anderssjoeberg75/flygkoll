import "./setup";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { initDatabase } from "@/lib/db";
import { blockedFor, takeSlot, release, reset, type Limit } from "@/lib/ratelimit";
import { imageDataUrlResponse } from "@/lib/media";
import { displayName, rotateSessionInDb } from "@/lib/auth";
import { setMemberRole, disableMember } from "@/lib/members";
import { deleteBriefingRecord, renameBriefingRecord } from "@/lib/access";
import { droneHours, updateScheduleAfterMaintenance } from "@/lib/fleet";

function freshDb(): Database.Database {
  const d = new Database(":memory:");
  initDatabase(d);
  return d;
}

function seedTwoOrgs(d: Database.Database) {
  d.prepare("INSERT INTO orgs (id, name) VALUES ('orgA', 'Org A'), ('orgB', 'Org B')").run();
  d.prepare(
    `INSERT INTO users (id, org_id, email, password_hash, first_name, last_name, role) VALUES
     ('adminA1', 'orgA', 'a1@a.se', 'hash', 'Anna', 'Admin', 'admin'),
     ('adminA2', 'orgA', 'a2@a.se', 'hash', 'Bertil', 'Admin', 'admin'),
     ('pilotA',  'orgA', 'p@a.se',  'hash', 'Pelle', 'Pilot', 'pilot'),
     ('adminB',  'orgB', 'b@b.se',  'hash', 'Beda', 'Admin', 'admin'),
     ('pilotB',  'orgB', 'pb@b.se', 'hash', 'Bo', 'Pilot', 'pilot')`
  ).run();
}

/* ---------- #46 & #40: Atomär spärr mot samtidiga inloggnings-/lösenordsförsök ---------- */

test("takeSlot reserverar försök atomärt före await så samtidiga anrop inte kringgår gränsen (#46, #40)", async () => {
  const d = freshDb();
  const now = 1_700_000_000_000;
  const limits: Limit[] = [{ key: "login:user@ex.se|1.2.3.4", max: 10, windowMs: 15 * 60e3 }];

  // Simulera 50 samtidiga försök som alla anropar takeSlot innan await verifyPassword
  let allowed = 0;
  let blocked = 0;
  await Promise.all(
    Array.from({ length: 50 }, async () => {
      const wait = takeSlot(limits, now, d);
      if (wait > 0) {
        blocked++;
        return;
      }
      allowed++;
      await new Promise((r) => setTimeout(r, 1));
    })
  );

  assert.equal(allowed, 10, "Endast max (10) samtidiga försök får släppas igenom till verifyPassword");
  assert.equal(blocked, 40);
  assert.ok(blockedFor(limits, now, d) > 0);

  // release() lämnar tillbaka ett reserverat försök (t.ex. för login-ip vid lyckad inloggning)
  const ipLimits: Limit[] = [{ key: "login-ip:1.2.3.4", max: 2, windowMs: 15 * 60e3 }];
  assert.equal(takeSlot(ipLimits, now, d), 0);
  release(["login-ip:1.2.3.4"], d);
  assert.equal(takeSlot(ipLimits, now, d), 0);
  release(["login-ip:1.2.3.4"], d);
  assert.equal(takeSlot(ipLimits, now, d), 0);
  assert.equal(blockedFor(ipLimits, now, d), 0);

  // reset() nollställer helt vid lyckat byte / lyckad inloggning (#40)
  reset(["login:user@ex.se|1.2.3.4"], d);
  assert.equal(blockedFor(limits, now, d), 0);
  d.close();
});

/* ---------- #41, #44(4), #60, #61, #79: Avatar- och logotyp-API ---------- */

test("imageDataUrlResponse skickar Cache-Control: private, tillåter inte redirect och blockerar SVG (#41, #44, #60, #61, #79)", async () => {
  const png1x1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const okRes = imageDataUrlResponse(png1x1, "Invalid");
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get("Content-Type"), "image/png");
  assert.match(okRes.headers.get("Cache-Control") || "", /^private\b/);
  assert.doesNotMatch(okRes.headers.get("Cache-Control") || "", /\bpublic\b/);
  assert.equal(okRes.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(okRes.headers.get("Content-Security-Policy"), "default-src 'none'; sandbox");

  // Öppen redirect får ALDRIG ske för http/https/relativa URL:er (#44, #60, #61, #79)
  for (const bad of ["https://evil.example/phish", "http://evil.example/x.png", "//evil.example/x", "/local-redirect", "javascript:alert(1)"]) {
    const r = imageDataUrlResponse(bad, "Invalid");
    assert.equal(r.status, 400, `Förväntade 400 (ingen redirect) för ${bad}, fick ${r.status}`);
    assert.equal(r.headers.get("Location"), null);
  }

  // SVG blockeras med 415
  const svgRes = imageDataUrlResponse("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", "Invalid");
  assert.equal(svgRes.status, 415);
});

test("avatar- och logo-routes använder getActiveUser och inga redirect-grenar (#41, #60, #61, #79)", () => {
  for (const rel of ["app/api/avatar/[id]/route.ts", "app/api/org/logo/[id]/route.ts"]) {
    const src = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
    assert.match(src, /\bgetActiveUser\b/, `${rel} ska använda getActiveUser()`);
    assert.doesNotMatch(src, /\bgetUser\b/, `${rel} får inte använda getUser()`);
    assert.doesNotMatch(src, /NextResponse\.redirect/, `${rel} får inte göra öppen redirect`);
    assert.doesNotMatch(src, /Cache-Control.*public/i, `${rel} får inte skicka Cache-Control: public`);
  }
});

/* ---------- #42: Flygningar utan pilot (pilot_id NULL) ---------- */

test("displayName faller tillbaka till 'Okänd pilot' när pilot saknas (#42)", () => {
  assert.equal(displayName({ first_name: null, last_name: null, email: null }), "Okänd pilot");
  assert.equal(displayName({ first_name: "", last_name: "", email: "" }), "Okänd pilot");
  assert.equal(displayName({ first_name: "Anna", last_name: "Lind", email: "a@b.se" }), "Anna Lind");
  assert.equal(displayName({ first_name: "", last_name: "", email: "a@b.se" }), "a@b.se");
});

test("loggboks-, detalj- och drönarsidor använder LEFT JOIN mot users så pilot_id NULL inte döljs (#42)", () => {
  for (const rel of [
    "app/(app)/logbook/page.tsx",
    "app/(app)/logbook/[id]/page.tsx",
    "app/(app)/fleet/[id]/page.tsx",
  ]) {
    const src = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
    assert.doesNotMatch(src, /(?<!LEFT\s)JOIN\s+users\s+u\s+ON\s+u\.id\s*=\s*f\.pilot_id/i, `${rel} måste använda LEFT JOIN users`);
  }
});

/* ---------- #43: Sessionsrotation vid inloggning + rate-limit på addMember ---------- */

test("rotateSessionInDb avslutar tidigare sessionstoken och skapar ett nytt (#43)", () => {
  const d = freshDb();
  seedTwoOrgs(d);
  const exp = new Date(Date.now() + 3600e3).toISOString();
  d.prepare("INSERT INTO sessions (token, user_id, expires_at) VALUES ('old-tok', 'pilotA', ?)").run(exp);

  const newTok = rotateSessionInDb("pilotA", "old-tok", exp, d);
  assert.notEqual(newTok, "old-tok");
  assert.equal(d.prepare("SELECT token FROM sessions WHERE token = 'old-tok'").get(), undefined, "Gammal session ska tas bort vid ny inloggning");
  assert.ok(d.prepare("SELECT token FROM sessions WHERE token = ? AND user_id = 'pilotA'").get(newTok));
  d.close();
});

/* ---------- #44(3): Hängande briefing_id nollställs vid deleteBriefing ---------- */

test("deleteBriefingRecord nollställer briefing_id i flights och checklist_runs i samma transaktion (#44)", () => {
  const d = freshDb();
  seedTwoOrgs(d);
  d.prepare("INSERT INTO briefings (id, org_id, user_id, name, lat, lon, radius_m, flight_time, result) VALUES ('b1', 'orgA', 'pilotA', 'Plats', 59.3, 18.0, 500, '2026-06-01T10:00:00Z', '{}')").run();
  d.prepare("INSERT INTO checklists (id, org_id, name, kind, items) VALUES ('c1', 'orgA', 'Före', 'preflight', '[\"A\"]')").run();
  d.prepare("INSERT INTO flights (id, org_id, pilot_id, briefing_id, started_at) VALUES ('f1', 'orgA', 'pilotA', 'b1', '2026-06-01T10:00:00Z')").run();
  d.prepare("INSERT INTO checklist_runs (id, checklist_id, user_id, briefing_id, checked, completed) VALUES ('r1', 'c1', 'pilotA', 'b1', '[0]', 1)").run();

  // Annan användare i annan org får inte radera eller nollställa
  assert.equal(deleteBriefingRecord({ id: "adminB", org_id: "orgB", role: "admin" }, "b1", d), false);
  assert.equal((d.prepare("SELECT briefing_id FROM flights WHERE id = 'f1'").get() as { briefing_id: string | null }).briefing_id, "b1");

  // Ägaren raderar -> briefing borta och briefing_id nollställd i både flights och checklist_runs
  assert.equal(deleteBriefingRecord({ id: "pilotA", org_id: "orgA", role: "pilot" }, "b1", d), true);
  assert.equal(d.prepare("SELECT id FROM briefings WHERE id = 'b1'").get(), undefined);
  assert.equal((d.prepare("SELECT briefing_id FROM flights WHERE id = 'f1'").get() as { briefing_id: string | null }).briefing_id, null);
  assert.equal((d.prepare("SELECT briefing_id FROM checklist_runs WHERE id = 'r1'").get() as { briefing_id: string | null }).briefing_id, null);
  d.close();
});

/* ---------- #45(1): Andras delade briefingar kan inte döpas om av kollega ---------- */

test("renameBriefingRecord tillåter bara ägare eller admin att byta namn på delad briefing (#45)", () => {
  const d = freshDb();
  seedTwoOrgs(d);
  d.prepare("INSERT INTO users (id, org_id, email, password_hash, first_name, last_name, role) VALUES ('pilotA2', 'orgA', 'p2@a.se', 'hash', 'Pia', 'Pilot', 'pilot')").run();
  d.prepare("INSERT INTO briefings (id, org_id, user_id, name, lat, lon, radius_m, flight_time, shared, result) VALUES ('b1', 'orgA', 'pilotA', 'Original', 59.3, 18.0, 500, '2026-06-01T10:00:00Z', 1, '{}')").run();

  // Kollega (pilot) får INTE döpa om delad briefing
  assert.equal(renameBriefingRecord({ id: "pilotA2", org_id: "orgA", role: "pilot" }, "b1", "Kapad", d), false);
  assert.equal((d.prepare("SELECT name FROM briefings WHERE id = 'b1'").get() as { name: string }).name, "Original");

  // Ägaren får döpa om
  assert.equal(renameBriefingRecord({ id: "pilotA", org_id: "orgA", role: "pilot" }, "b1", "Ägarens namn", d), true);
  assert.equal((d.prepare("SELECT name FROM briefings WHERE id = 'b1'").get() as { name: string }).name, "Ägarens namn");

  // Admin i samma org får döpa om
  assert.equal(renameBriefingRecord({ id: "adminA1", org_id: "orgA", role: "admin" }, "b1", "Admins namn", d), true);
  assert.equal((d.prepare("SELECT name FROM briefings WHERE id = 'b1'").get() as { name: string }).name, "Admins namn");

  // Admin i annan org får INTE döpa om
  assert.equal(renameBriefingRecord({ id: "adminB", org_id: "orgB", role: "admin" }, "b1", "Org B", d), false);
  assert.equal((d.prepare("SELECT name FROM briefings WHERE id = 'b1'").get() as { name: string }).name, "Admins namn");
  d.close();
});

/* ---------- #45(3), #49(1), #58: setMemberRole & disableMember ---------- */

test("disableMember raderar aldrig sessioner i en annan organisation (#49, #58)", () => {
  const d = freshDb();
  seedTwoOrgs(d);
  const exp = new Date(Date.now() + 3600e3).toISOString();
  d.prepare("INSERT INTO sessions (token, user_id, expires_at) VALUES ('tokB', 'pilotB', ?)").run(exp);

  // Admin i Org A försöker ta bort pilotB i Org B
  const ok = disableMember({ id: "adminA1", org_id: "orgA" }, "pilotB", d);
  assert.equal(ok, false);
  assert.ok(d.prepare("SELECT token FROM sessions WHERE token = 'tokB'").get(), "Sessionen i Org B får inte raderas av admin i Org A");
  assert.equal((d.prepare("SELECT disabled_at FROM users WHERE id = 'pilotB'").get() as { disabled_at: string | null }).disabled_at, null);
  d.close();
});

test("två administratörer kan inte degradera eller inaktivera varandra så organisationen blir utan aktiv admin (#45)", () => {
  const d = freshDb();
  seedTwoOrgs(d);

  // Admin A1 degraderar Admin A2 -> lyckas (A1 finns kvar som aktiv admin)
  assert.equal(setMemberRole({ id: "adminA1", org_id: "orgA" }, "adminA2", "pilot", d), true);
  // Samtidigt (eller strax efter) försöker Admin A2 (som redan passerat requireAdmin före transaktionen) degradera Admin A1 -> MÅSTE nekas!
  assert.equal(setMemberRole({ id: "adminA2", org_id: "orgA" }, "adminA1", "pilot", d), false);
  assert.equal(disableMember({ id: "adminA2", org_id: "orgA" }, "adminA1", d), false);

  const activeAdmins = (
    d.prepare("SELECT COUNT(*) AS n FROM users WHERE org_id = 'orgA' AND role = 'admin' AND (disabled_at IS NULL OR disabled_at = '')").get() as { n: number }
  ).n;
  assert.equal(activeAdmins, 1, "Organisationen ska alltid ha minst en aktiv administratör kvar");
  d.close();
});

/* ---------- #52 & #57: Checklist-actions kräver requireAdmin ---------- */

test("saveChecklist, duplicateChecklist och deleteChecklist kräver requireAdmin medan saveRun kräver requireWriter (#52, #57)", () => {
  const src = fs.readFileSync(path.join(process.cwd(), "app/(app)/checklists/actions.ts"), "utf8");
  for (const fn of ["saveChecklist", "duplicateChecklist", "deleteChecklist"]) {
    const m = src.match(new RegExp(`export async function ${fn}[\\s\\S]*?(?=export async function|$)`));
    assert.ok(m, `Hittade inte ${fn}`);
    assert.match(m[0], /await requireAdmin\(\)/, `${fn} måste kräva requireAdmin()`);
    assert.doesNotMatch(m[0], /await requireWriter\(\)/, `${fn} får inte nöja sig med requireWriter()`);
  }
  const runMatch = src.match(/export async function saveRun[\s\S]*$/);
  assert.ok(runMatch);
  assert.match(runMatch[0], /await requireWriter\(\)/, "saveRun ska fortsatt kräva requireWriter()");
});

/* ---------- #53(1): Bakåtdaterat underhåll räknar flygtimmar upp till done_at ---------- */

test("bakåtdaterat underhåll räknar bara flygtimmar fram till done_at och skriver inte över nyare service (#53)", () => {
  const d = freshDb();
  seedTwoOrgs(d);
  d.prepare("INSERT INTO drones (id, org_id, name) VALUES ('d1', 'orgA', 'Mavic')").run();
  // 12 h före 1 maj, 8 h efter 1 maj (totalt 20 h idag)
  d.prepare("INSERT INTO flights (id, org_id, pilot_id, drone_id, type, started_at, duration_min) VALUES ('f1', 'orgA', 'pilotA', 'd1', 'standard', '2026-04-20T10:00:00.000Z', 720)").run();
  d.prepare("INSERT INTO flights (id, org_id, pilot_id, drone_id, type, started_at, duration_min) VALUES ('f2', 'orgA', 'pilotA', 'd1', 'standard', '2026-05-10T10:00:00.000Z', 480)").run();
  // Simulatorflygning ska aldrig räknas
  d.prepare("INSERT INTO flights (id, org_id, pilot_id, drone_id, type, started_at, duration_min) VALUES ('f3', 'orgA', 'pilotA', 'd1', 'simulator', '2026-04-25T10:00:00.000Z', 600)").run();
  d.prepare("INSERT INTO maint_schedules (id, drone_id, name, interval_hours, last_done_at, last_done_hours) VALUES ('s1', 'd1', '20h-service', 20, NULL, 0)").run();

  assert.equal(droneHours("d1", undefined, d), 20);
  assert.equal(droneHours("d1", "2026-05-01T12:00:00.000Z", d), 12);

  // Logga bakåtdaterat underhåll per 1 maj -> last_done_hours ska bli 12 (inte 20!)
  updateScheduleAfterMaintenance("d1", "s1", "2026-05-01T12:00:00.000Z", d);
  let sched = d.prepare("SELECT last_done_at, last_done_hours FROM maint_schedules WHERE id = 's1'").get() as { last_done_at: string; last_done_hours: number };
  assert.equal(sched.last_done_at, "2026-05-01T12:00:00.000Z");
  assert.equal(sched.last_done_hours, 12);

  // Lägg in en ännu äldre historisk post (1 april) -> får INTE skriva över schemat från 1 maj!
  updateScheduleAfterMaintenance("d1", "s1", "2026-04-01T12:00:00.000Z", d);
  sched = d.prepare("SELECT last_done_at, last_done_hours FROM maint_schedules WHERE id = 's1'").get() as { last_done_at: string; last_done_hours: number };
  assert.equal(sched.last_done_at, "2026-05-01T12:00:00.000Z");
  assert.equal(sched.last_done_hours, 12);
  d.close();
});

test("login, changePassword och addMember använder atomär takeSlot-spärr före lösenordskontroll/uppslag (#40, #43, #46)", () => {
  const authSrc = fs.readFileSync(path.join(process.cwd(), "app/(auth)/actions.ts"), "utf8");
  const loginBody = authSrc.match(/export async function login[\s\S]*?(?=export async function|$)/)?.[0] || "";
  assert.ok(loginBody.includes("takeSlot("), "login ska använda atomär takeSlot()");
  assert.ok(loginBody.indexOf("takeSlot(") < loginBody.indexOf("await verifyPassword("), "takeSlot() måste anropas FÖRE await verifyPassword()");

  const settingsSrc = fs.readFileSync(path.join(process.cwd(), "app/(app)/settings/actions.ts"), "utf8");
  const chpwBody = settingsSrc.match(/export async function changePassword[\s\S]*?(?=export async function|$)/)?.[0] || "";
  assert.ok(chpwBody.includes("takeSlot("), "changePassword ska använda atomär takeSlot() (#40)");
  assert.ok(chpwBody.includes("chpw:"), "changePassword ska ha nyckel chpw:<userId>");
  assert.ok(chpwBody.indexOf("takeSlot(") < chpwBody.indexOf("await verifyPassword("), "takeSlot() måste anropas FÖRE await verifyPassword()");
  assert.ok(chpwBody.includes("reset("), "changePassword ska nollställa spärren vid giltigt lösenord");

  const addMemberBody = settingsSrc.match(/export async function addMember[\s\S]*?(?=export async function|$)/)?.[0] || "";
  assert.ok(addMemberBody.includes("takeSlot("), "addMember ska vara rate-limitad (#43)");
});

test("initDatabase sätter busy_timeout och använder IMMEDIATE-transaktion så parallella processer inte får SQLITE_BUSY_SNAPSHOT", () => {
  const os = require("node:os") as typeof import("node:os");
  const tmpFile = path.join(os.tmpdir(), `flygkoll-init-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  try {
    const d1 = new Database(tmpFile);
    const d2 = new Database(tmpFile);
    try {
      initDatabase(d1);
      initDatabase(d2);
      const timeout = d1.pragma("busy_timeout", { simple: true }) as number;
      assert.ok(timeout >= 10_000, `Förväntade busy_timeout >= 10000, fick ${timeout}`);
      const ver = d2.pragma("user_version", { simple: true }) as number;
      assert.equal(ver, 2);
    } finally {
      d1.close();
      d2.close();
    }
  } finally {
    for (const suffix of ["", "-wal", "-shm"]) {
      try { fs.unlinkSync(tmpFile + suffix); } catch { /* ignore */ }
    }
  }
});


