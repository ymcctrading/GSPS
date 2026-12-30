import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The currency feed is licensed for the owner's own use, so its history may be
 * read only by the files named here. Adding one means checking that everything
 * it shows, stores or sends stays behind `ownerOf` (`lib/auth/owner.ts`).
 */
const READERS: string[] = [];

const ROOT = join(__dirname, "..", "..");
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === "node_modules" || e.name === "__tests__" || e.name.startsWith(".")) return [];
    const path = join(dir, e.name);
    return e.isDirectory() ? sources(path) : /\.(ts|tsx|mjs|js)$/.test(e.name) ? [path] : [];
  });
}

describe("currency history stays private", () => {
  it("is imported only by the listed owner-only files", () => {
    const found = ["app", "components", "lib", "scripts"]
      .flatMap((d) => sources(join(ROOT, d)))
      .filter((p) => /["'][^"']*\/oandaCandles(\.ts)?["']/.test(readFileSync(p, "utf8")))
      .map((p) => relative(ROOT, p));
    expect(found.sort()).toEqual([...READERS].sort());
  });
});
