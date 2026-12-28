"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { requireAdmin, requireWriter } from "@/lib/auth";
import { db, newId } from "@/lib/db";
import { getAccessibleBriefing } from "@/lib/access";
import { CHECKLIST_KINDS, checkedItems, isChecklistCompleted, oneOf, safeJson, text } from "@/lib/validate";

function items(fd: FormData) {
  return String(fd.get("items") || "")
    .split(/\r?\n/)
    .map((s) => s.trim().slice(0, 500))
    .filter(Boolean)
    .slice(0, 200);
}

export async function saveChecklist(fd: FormData) {
  const user = await requireAdmin();
  const id = String(fd.get("id") || "").trim();
  const name = text(fd.get("name"), 200) || "Checklista";
  const kind = oneOf(fd.get("kind"), CHECKLIST_KINDS, "custom");

  let drone = String(fd.get("drone_id") || "").trim() || null;
  if (drone) {
    const valid = db.prepare("SELECT id FROM drones WHERE id = ? AND org_id = ?").get(drone, user.org_id);
    if (!valid) drone = null;
  }

  if (id) {
    const existing = db.prepare("SELECT id FROM checklists WHERE id = ? AND org_id = ?").get(id, user.org_id);
    if (existing) {
      db.prepare("UPDATE checklists SET name=?, kind=?, drone_id=?, items=? WHERE id=? AND org_id=?").run(name, kind, drone, JSON.stringify(items(fd)), id, user.org_id);
      revalidatePath(`/checklists/${id}`);
      redirect(`/checklists/${id}`);
    }
  }
  const nid = newId();
  db.prepare("INSERT INTO checklists (id, org_id, name, kind, drone_id, items) VALUES (?, ?, ?, ?, ?, ?)").run(nid, user.org_id, name, kind, drone, JSON.stringify(items(fd)));
  redirect(`/checklists/${nid}`);
}

export async function duplicateChecklist(id: string) {
  const user = await requireAdmin();
  const c = db.prepare("SELECT * FROM checklists WHERE id = ? AND org_id = ?").get(id, user.org_id) as { name: string; kind: string; items: string } | undefined;
  if (!c) return;
  const nid = newId();
  db.prepare("INSERT INTO checklists (id, org_id, name, kind, items) VALUES (?, ?, ?, ?, ?)").run(nid, user.org_id, `${c.name} (kopia)`, c.kind, c.items);
  redirect(`/checklists/${nid}/edit`);
}

export async function deleteChecklist(id: string) {
  const user = await requireAdmin();
  db.prepare("DELETE FROM checklists WHERE id = ? AND org_id = ?").run(id, user.org_id);
  redirect("/checklists");
}

export async function saveRun(checklistId: string, droneId: string | null, checked: number[], briefingId?: string | null) {
  const user = await requireWriter();
  const c = db.prepare("SELECT items FROM checklists WHERE id = ? AND org_id = ?").get(checklistId, user.org_id) as { items: string } | undefined;
  if (!c) return { error: "Checklistan finns inte." };

  let validDrone = typeof droneId === "string" ? droneId : null;
  if (validDrone) {
    const vd = db.prepare("SELECT id FROM drones WHERE id = ? AND org_id = ?").get(validDrone, user.org_id);
    if (!vd) validDrone = null;
  }

  // en privat briefing (shared = 0) får bara ägaren koppla körningar till (#33)
  const validBriefing = typeof briefingId === "string" && getAccessibleBriefing(user, briefingId) ? briefingId : null;

  // listan från klienten kan innehålla dubbletter och ogiltiga index – räkna bara unika punkter som finns (#32)
  const n = safeJson<string[]>(c.items, []).length;
  const valid = checkedItems(checked, n);
  const nid = newId();
  db.prepare("INSERT INTO checklist_runs (id, checklist_id, user_id, drone_id, briefing_id, checked, completed) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    nid, checklistId, user.id, validDrone, validBriefing, JSON.stringify(valid), isChecklistCompleted(valid, n) ? 1 : 0
  );
  revalidatePath(`/checklists/${checklistId}`);
  return { ok: true, id: nid };
}
