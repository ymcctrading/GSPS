import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();
const SELF = join("lib", "setups", "support");

function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.name === "node_modules" || path === SELF) return [];
    if (e.isDirectory()) return sources(path);
    return /\.(tsx?|mjs|js)$/.test(e.name) ? [path] : [];
  });
}

describe("support-first setups are switched off", () => {
  it("nothing outside the folder imports it", () => {
    const users = ["app", "components", "lib", "scripts"].flatMap(sources).filter((f) => /setups\/support\b/.test(readFileSync(join(ROOT, f), "utf8")));
    expect(users.map((f) => relative(ROOT, join(ROOT, f)))).toEqual([]);
  });
});
