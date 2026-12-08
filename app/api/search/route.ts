/**
 * GSPS — /api/search?q=trailing+stop
 *
 * The header search's second half: School lessons and glossary terms that
 * match the query (`lib/search/siteSearch.ts`). Tickers stay on
 * /api/symbols/search. Public copy only: lesson titles and objectives, and
 * the glossary's plain-word entries, both already readable on their pages.
 */

import { NextRequest, NextResponse } from "next/server";
import { ACADEMIES } from "@/lib/school/curriculum";
import { GLOSSARY_ENTRIES, glossarySlug } from "@/components/glossary";
import { searchSite, type SiteSearchLesson } from "@/lib/search/siteSearch";

const LESSONS: SiteSearchLesson[] = ACADEMIES.flatMap((a) =>
  a.courses.flatMap((c) => c.lessons.map((l) => ({ id: l.id, title: l.title, objectives: l.objectives }))),
);

export async function GET(req: NextRequest) {
  const q = new URL(req.url).searchParams.get("q") ?? "";
  const results = searchSite(q.slice(0, 80), LESSONS, GLOSSARY_ENTRIES, glossarySlug);
  return NextResponse.json({ results }, { headers: { "Cache-Control": "public, max-age=300" } });
}
