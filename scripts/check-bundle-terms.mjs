#!/usr/bin/env node
/**
 * The other half of the confidential-terms gate (AGENTS.md, "Confidential
 * sources", 2026-10-28): `check-banned-terms.mjs` reads the copy in the
 * source, but any string a client component imports ships in the browser's
 * JavaScript, identifiers and object keys included. This reads what the
 * browser actually receives, the built `.next/static`, and fails on a name
 * of the sources. Run after `npm run build`.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const STATIC = join(ROOT, ".next", "static");

const TERMS = [
  /gann/i,
  /jensen/i,
  /hermetic/i,
  /dewey/i,
  /hauck/i,
  /kybalion/i,
  /mikula/i,
  /bucholtz/i,
  /\b(planetary|heliocentric|geocentric|astrolog[a-z]*|ephemeris)\b/i,
  /Master Course|Tunnel Thru|Stock Selector|Observation of Cycles/i,
  /level[ _-]?up[ _-]?trading[ _-]?academy|beginning[ _-]?basics[ _-]?(&|&amp;|and)[ _-]?nuggets/i,
  /shanelle[ _-]?da.?monae|deandrea[ _-]?renee/i,
  // Named rules in any identifier spelling (words, camelCase, snake_case,
  // hyphens): "squareOf52" and "overnight_turn" shipped until 2026-11-09.
  // Kept in step with lib/security/confidentialNames.ts.
  /square[ _-]?of[ _-]?(nine|9|144|52|90|12|20)(?![0-9])/i,
  /rule[ _-]?of[ _-]?three/i,
  /seven[ _-]?zones/i,
  /overnight[ _-]?(chart|turn)/i,
  /three[ _-]?day[ _-]?chart/i,
  /space[ _-]?over[ _-]?balanc/i,
  /three[ _-]?adverse[ _-]?closes/i,
  /boiling[ _-]?point/i,
];

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(js|css|html|json|txt)$/.test(entry)) out.push(path);
  }
  return out;
}

let files;
try {
  files = walk(STATIC);
} catch {
  console.error("No .next/static found. Run `npm run build` first.");
  process.exit(1);
}
// An empty or partial build would otherwise read green.
if (!files.some((f) => f.endsWith(".js"))) {
  console.error("No built browser files under .next/static. Run `npm run build` first.");
  process.exit(1);
}

const hits = [];
const MAX_HITS = 50;
scan: for (const file of files) {
  const text = readFileSync(file, "utf8");
  for (const term of TERMS) {
    const global = new RegExp(term.source, term.flags.includes("g") ? term.flags : `${term.flags}g`);
    for (const m of text.matchAll(global)) {
      const start = Math.max(0, m.index - 40);
      hits.push({ file: file.slice(ROOT.length), text: text.slice(start, m.index + m[0].length + 40).replace(/\s+/g, " ") });
      if (hits.length >= MAX_HITS) break scan;
    }
  }
}

if (hits.length > 0) {
  console.error(`\n${hits.length} confidential name(s) in the browser bundle:\n`);
  for (const h of hits) console.error(`  ${h.file}\n    …${h.text}…\n`);
  console.error("A client component imports a string, key or identifier that names a source.");
  console.error("Rename it, or keep it on the server and send the client a neutral field.\n");
  process.exit(1);
}
console.log(`No confidential names in ${files.length} built browser files.`);
