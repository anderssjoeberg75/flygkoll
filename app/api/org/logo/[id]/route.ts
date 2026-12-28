import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getActiveUser } from "@/lib/auth";
import { imageDataUrlResponse } from "@/lib/media";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const user = await getActiveUser();
  if (!user) return new NextResponse("Unauthorized", { status: 401 });
  const { id } = await params;
  // bara den egna organisationens logotyp (#28)
  if (id !== user.org_id) return new NextResponse("Not found", { status: 404 });

  const row = db
    .prepare("SELECT logo_url FROM orgs WHERE id = ?")
    .get(id) as { logo_url: string | null } | undefined;

  if (!row?.logo_url) return new NextResponse("Not found", { status: 404 });

  return imageDataUrlResponse(row.logo_url, "Invalid logo");
}
