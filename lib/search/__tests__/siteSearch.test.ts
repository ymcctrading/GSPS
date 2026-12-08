import { describe, expect, it } from "vitest";
import { searchSite } from "@/lib/search/siteSearch";
import { ACADEMIES } from "@/lib/school/curriculum";
import { GLOSSARY_ENTRIES, glossarySlug } from "@/components/glossary";

const lessons = [
  { id: "a/one", title: "Trailing Stops and Letting Winners Run", objectives: ["Move a stop only in the trade's favour."] },
  { id: "a/two", title: "Cutting Losses Short", objectives: ["Place a stop before every trade."] },
  { id: "a/three", title: "Order Types", objectives: ["Know a stop order from a limit order."] },
];
const terms = [
  { term: "Stop loss (red line)", plain: "Your emergency exit. Decided before you get in." },
  { term: "Volume", plain: "How many shares changed hands." },
];
const slug = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, "-");

describe("searchSite", () => {
  it("needs three characters", () => {
    expect(searchSite("st", lessons, terms, slug)).toEqual([]);
  });

  it("puts glossary terms first, then lessons, each with its link", () => {
    const hits = searchSite("stop", lessons, terms, slug);
    expect(hits[0]).toMatchObject({ kind: "term", title: "Stop loss (red line)", href: "/glossary#stop-loss-red-line-" });
    expect(hits.filter((h) => h.kind === "lesson").map((h) => h.href)).toEqual(["/school/lesson/a/one", "/school/lesson/a/two", "/school/lesson/a/three"]);
  });

  it("ranks a title that starts with the query, then every word in the title, then a body match, keeping source order on ties", () => {
    const hits = searchSite("cutting", lessons, terms, slug).filter((h) => h.kind === "lesson");
    expect(hits.map((h) => h.title)).toEqual(["Cutting Losses Short"]);
    const withPrefix = [...lessons, { id: "a/four", title: "Stop Orders Explained", objectives: [] }];
    const order = searchSite("stop", withPrefix, [], slug).map((h) => h.title);
    // Starts with "stop", then "stop" in the title, then in the body only (source order on the tie).
    expect(order).toEqual(["Stop Orders Explained", "Trailing Stops and Letting Winners Run", "Cutting Losses Short", "Order Types"]);
  });

  it("needs every word to match somewhere", () => {
    expect(searchSite("volume climax", lessons, terms, slug)).toEqual([]);
  });

  it("caps each kind at the limit", () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ id: `x/${i}`, title: `Stop ${i}`, objectives: [] }));
    expect(searchSite("stop", many, [], slug, 5)).toHaveLength(5);
  });

  it("finds real lessons and glossary entries", () => {
    const real = ACADEMIES.flatMap((a) => a.courses.flatMap((c) => c.lessons));
    const hits = searchSite("trailing", real, GLOSSARY_ENTRIES, glossarySlug);
    expect(hits.some((h) => h.kind === "lesson" && h.href === "/school/lesson/academy-4/reading-the-swings/managing-a-winner")).toBe(true);
    const sup = searchSite("support", real, GLOSSARY_ENTRIES, glossarySlug);
    expect(sup.some((h) => h.kind === "term" && h.title === "Support and resistance")).toBe(true);
  });
});
