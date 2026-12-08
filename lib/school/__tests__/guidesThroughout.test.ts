/**
 * Mr. Bull and Mrs. Bear in every lesson (owner, 2026-12-08: "School should
 * have Mrs. Bear and Mr. Bull ingrained throughout"). Every lesson the School
 * shows, in the curriculum and in the recertification program, carries at
 * least one line spoken by each guide, so the lesson player draws both of
 * them (`speakerOf`, `components/school/lesson-player.tsx`,
 * `components/school/school-flow.tsx`). A paired line ("Mr. Bull and Mrs.
 * Bear ...") counts for both.
 */

import { describe, expect, it } from "vitest";
import { ACADEMIES } from "@/lib/school/curriculum";
import { LIVE_TRADING_RECERTIFICATION_LESSONS } from "@/lib/school/content";
import { speakerOf } from "@/lib/guides/speaker";

function guidesIn(instruction: readonly string[]) {
  const speakers = instruction.map(speakerOf);
  return {
    bull: speakers.some((s) => s === "bull" || s === "both"),
    bear: speakers.some((s) => s === "bear" || s === "both"),
  };
}

const curriculum = ACADEMIES.flatMap((a) => a.courses.flatMap((c) => c.lessons));

describe("Mr. Bull and Mrs. Bear throughout the School", () => {
  it("covers lessons in every academy", () => {
    expect(curriculum.length).toBeGreaterThan(30);
    expect(LIVE_TRADING_RECERTIFICATION_LESSONS.length).toBeGreaterThan(0);
  });

  it.each(curriculum.map((l) => [l.id, l.instruction] as const))("curriculum lesson %s has both guides", (_id, instruction) => {
    expect(guidesIn(instruction)).toEqual({ bull: true, bear: true });
  });

  it.each(LIVE_TRADING_RECERTIFICATION_LESSONS.map((l) => [l.id, l.instruction] as const))(
    "recertification lesson %s has both guides",
    (_id, instruction) => {
      expect(guidesIn(instruction)).toEqual({ bull: true, bear: true });
    },
  );

  it("does not count a guide only named later in a line", () => {
    expect(guidesIn(["A trader listens to Mr. Bull and Mrs. Bear."])).toEqual({ bull: false, bear: false });
  });
});
