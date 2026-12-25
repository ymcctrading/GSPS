import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The currency feed is licensed for the owner's own use, so its history may be
 * read only by the files named here. Adding one means checking that everything
 * it shows, stores or sends stays behind `ownerOf` (`lib/auth/owner.ts`).
 */
const READERS: string[] = [
  "app/(app)/currencies/page.tsx", // 404 to anyone but the owner
  "lib/backtest/forexReplay.ts", // imported by the test alone
  "lib/backtest/forexTest.ts", // imported by the script alone
  "lib/scan/forexScan.ts", // imported by the page alone
  "scripts/forex-test.mjs", // writes only to the folder it is given, never the repository
];

/** What is built on that history, and who may import each. */
const BUILT_ON: Record<string, string[]> = {
  forexScan: ["app/(app)/currencies/page.tsx"],
  forexReplay: ["lib/backtest/forexTest.ts", "scripts/forex-test.mjs"],
  forexTest: ["scripts/forex-test.mjs"],
  oandaAccount: ["app/(app)/currencies/page.tsx"],
};

const ROOT = join(__dirname, "..", "..");
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === "node_modules" || e.name === "__tests__" || e.name.startsWith(".")) return [];
    const path = join(dir, e.name);
    return e.isDirectory() ? sources(path) : /\.(ts|tsx|mjs|js)$/.test(e.name) ? [path] : [];
  });
}

const FILES = ["app", "components", "lib", "scripts"]
  .flatMap((d) => sources(join(ROOT, d)))
  .map((p) => ({ path: relative(ROOT, p), text: readFileSync(p, "utf8") }));
const importersOf = (module: string) =>
  FILES.filter((f) => new RegExp(`["'][^"']*/${module}(\\.ts)?["']`).test(f.text))
    .map((f) => f.path)
    .sort();

describe("currency history stays private", () => {
  it("is imported only by the listed owner-only files", () => {
    expect(importersOf("oandaCandles")).toEqual([...READERS].sort());
  });

  it.each(Object.entries(BUILT_ON))("%s is imported only where listed", (module, allowed) => {
    expect(importersOf(module)).toEqual([...allowed].sort());
  });

  it("the page answers 404 to anyone but the owner before it reads a price", () => {
    const page = FILES.find((f) => f.path === "app/(app)/currencies/page.tsx")!.text;
    const body = page.slice(page.indexOf("export default"));
    expect(body.indexOf("if (!ownerOf(user)) notFound();")).toBeGreaterThan(-1);
    expect(body.indexOf("ownerOf(user)")).toBeLessThan(body.indexOf("readOandaAccount("));
    expect(body.indexOf("ownerOf(user)")).toBeLessThan(body.indexOf("<Pair"));
    expect(page).not.toContain("metadata");
  });
});
