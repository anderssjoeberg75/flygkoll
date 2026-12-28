import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { buildChecklistQuery, firstParam, safeJson } from "@/lib/validate";
import { db } from "@/lib/db";

const KIND: Record<string, string> = { preflight: "Före flygning", postflight: "Efter flygning", daily: "Daglig kontroll", custom: "Övrigt" };

export default async function Checklists({
  searchParams,
}: {
  searchParams?: Promise<{ briefing?: string | string[]; drone?: string | string[] }>;
}) {
  const user = await requireUser();
  const sp = searchParams ? await searchParams : undefined;
  const briefing = firstParam(sp?.briefing);
  const drone = firstParam(sp?.drone);
  const query = buildChecklistQuery(briefing, drone);
  const lists = db
    .prepare("SELECT c.id, c.name, c.kind, c.items, d.name AS drone_name FROM checklists c LEFT JOIN drones d ON d.id = c.drone_id WHERE c.org_id = ? ORDER BY c.kind, c.name")
    .all(user.org_id) as { id: string; name: string; kind: string; items: string; drone_name: string | null }[];
  const groups = Object.keys(KIND).map((k) => ({ k, items: lists.filter((l) => l.kind === k) })).filter((g) => g.items.length);
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Checklistor</h1>
          <p className="muted" style={{ margin: 0 }}>
            {briefing ? "Kopplad till briefing – välj checklista att genomföra." : "Bocka av punkterna direkt i mobilen. Organisationen kan anpassa listorna och göra drönarspecifika varianter."}
          </p>
        </div>
        {user.role === "admin" && <Link className="btn" href="/checklists/new">＋ Ny checklista</Link>}
      </div>
      {groups.map((g) => (
        <div key={g.k} className="card">
          <h2>{KIND[g.k]}</h2>
          <div className="grid g3">
            {g.items.map((c) => (
              <Link key={c.id} href={`/checklists/${c.id}${query}`} className="card" style={{ color: "inherit", padding: 14 }}>
                <strong>{c.name}</strong>
                <div className="small muted">{safeJson<string[]>(c.items, []).length} punkter{c.drone_name ? ` · ${c.drone_name}` : ""}</div>
              </Link>
            ))}
          </div>
        </div>
      ))}
    </>
  );
}
