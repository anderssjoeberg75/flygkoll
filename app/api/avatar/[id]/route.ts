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

  const row = db
    .prepare("SELECT photo FROM users WHERE id = ? AND org_id = ?")
    .get(id, user.org_id) as { photo: string | null } | undefined;

  if (!row?.photo) return new NextResponse("Not found", { status: 404 });

  return imageDataUrlResponse(row.photo, "Invalid photo");
}
