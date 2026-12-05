/* One-off: insert the four citation-version translation keys right after the
 * chat_window.similarity_match key in every non-English locale so the
 * translation parity verifier keeps passing. English text is used as the
 * fallback pending human translation - structure parity is what the verifier
 * enforces. Run with: node scripts/sync-version-keys.mjs */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const localesDir = path.resolve(here, "..", "src", "locales");

const KEYS = [
  ["citation_version_current", "Current version"],
  ["citation_version_superseded", "Superseded version"],
  ["citation_version_deleted", "Document version deleted"],
  ["citation_version_legacy", "Version unknown"],
];

const langs = fs
  .readdirSync(localesDir, { withFileTypes: true })
  .filter((e) => e.isDirectory() && e.name !== "en")
  .map((e) => e.name);

let updated = 0;
for (const lang of langs) {
  const file = path.join(localesDir, lang, "common.js");
  let src = fs.readFileSync(file, "utf8");
  if (src.includes("citation_version_current")) continue;

  const anchor = /^([ \t]*)similarity_match:[^\n]*\n/m;
  const match = src.match(anchor);
  if (!match) {
    console.error(`no similarity_match anchor in ${lang}`);
    continue;
  }
  const indent = match[1];
  const insert = KEYS.map(
    ([key, val]) => `${indent}${key}: ${JSON.stringify(val)},`
  ).join("\n");
  src = src.replace(anchor, `${match[0]}${insert}\n`);
  fs.writeFileSync(file, src);
  updated += 1;
}
console.log(`updated ${updated} locales: ${langs.join(", ")}`);
