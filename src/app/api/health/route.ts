import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";

// Public liveness/readiness probe (used by the Docker HEALTHCHECK and nginx).
// Intentionally returns only { status, timestamp }: no uptime, no error details.
export async function GET() {
  try {
    const db = await getDb();
    // Run lightweight query to check database connectivity
    await db.$queryRaw`SELECT 1`;

    return NextResponse.json(
      { status: "ok", timestamp: new Date().toISOString() },
      { status: 200 }
    );
  } catch {
    return NextResponse.json(
      { status: "degraded", timestamp: new Date().toISOString() },
      { status: 503 }
    );
  }
}
