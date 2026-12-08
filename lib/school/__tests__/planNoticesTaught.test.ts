/**
 * The School teaches every notice the product sends about a member's plan
 * (build order 2026-12-08, step 5: the school carries every rule the product
 * shows, in public words). The premarket gap notice
 * (`lib/notifications/premarketGap.ts`) and the open-trade level notices
 * (`lib/notifications/positionLevels.ts`) each name a level and ask for an
 * act; the lesson that introduces those levels says what each one asks, and
 * the trade-management lesson teaches the trailing stop and the parts sold
 * at TP1, TP2 and the MTP.
 */

import { describe, expect, it } from "vitest";
import { ACADEMIES } from "@/lib/school/curriculum";
import { LEVEL_NAMES } from "@/lib/notifications/positionLevels";
import { TERMS } from "@/lib/school/terms";

const lessons = new Map(ACADEMIES.flatMap((a) => a.courses.flatMap((c) => c.lessons)).map((l) => [l.id, l]));

function text(id: string): string {
  const lesson = lessons.get(id);
  if (!lesson) throw new Error(`no lesson ${id}`);
  return [...lesson.instruction, ...lesson.objectives, ...lesson.quiz.map((q) => q.question)].join(" ");
}

describe("the School teaches the plan's notices", () => {
  const levels = text(TERMS.stopLoss.lessonId);

  it("teaches the premarket gap notice where the levels are introduced", () => {
    expect(levels).toMatch(/before the open/i);
    expect(levels).toMatch(/premarket price is not a fill/i);
    expect(levels).toMatch(/not chased/i);
    expect(levels).toMatch(/plan is broken/i);
  });

  it("names every level an open-trade notice can name, in that same lesson", () => {
    for (const name of Object.values(LEVEL_NAMES)) expect(levels).toContain(name);
    expect(levels).toMatch(/never moved further away/i);
  });

  it("teaches the trailing stop and the parts sold at each target", () => {
    const managing = text("academy-4/reading-the-swings/managing-a-winner");
    expect(managing).toMatch(/trailing stop/i);
    for (const t of ["TP1", "TP2", "MTP"]) expect(managing).toContain(t);
    expect(managing).toMatch(/exit settings/i);
  });
});
