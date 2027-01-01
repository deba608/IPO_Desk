import { NextResponse } from "next/server";
import { findCalendarIPO } from "@/features/ipo-calendar/lib/calendar.service";
import { generateReport } from "@/services/report.service";

export const dynamic = "force-dynamic";

interface RouteParams {
  params: Promise<{ id: string }>;
}

export async function GET(_request: Request, { params }: RouteParams) {
  const { id } = await params;
  let ipo;
  try {
    ipo = await findCalendarIPO(id);
  } catch (error) {
    // Catalogue down (only sample data): answer JSON, not a crash page.
    console.error(`[report] catalogue unavailable for ${id}:`, error);
    return NextResponse.json(
      { error: "IPO data is temporarily unavailable. Please try again." },
      { status: 503 }
    );
  }
  if (!ipo) {
    return NextResponse.json({ error: "IPO not found" }, { status: 404 });
  }

  const report = generateReport(ipo);
  return NextResponse.json(report);
}
