/**
 * Runnable entry for the document-version identity acceptance protocol.
 * Writes machine-readable artifacts and exits non-zero on any failed check.
 *
 *   STORAGE_DIR=<isolated storage> node server/acceptance/runCitationVersionAcceptance.cli.js
 */
const fs = require("fs");
const path = require("path");
const { runAcceptance } = require("./runCitationVersionAcceptance");

(async () => {
  const { results, artifacts } = await runAcceptance();
  const reportDir = path.resolve(
    __dirname,
    "..",
    "..",
    "artifacts",
    "version-identity"
  );
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(
    path.join(reportDir, "acceptance-result.json"),
    JSON.stringify(results, null, 2)
  );
  fs.writeFileSync(
    path.join(reportDir, "retrieval-v1.json"),
    JSON.stringify(artifacts?.v1Sources ?? [], null, 2)
  );
  fs.writeFileSync(
    path.join(reportDir, "retrieval-v2.json"),
    JSON.stringify(artifacts?.v2Sources ?? [], null, 2)
  );
  fs.writeFileSync(
    path.join(reportDir, "acceptance-artifacts.json"),
    JSON.stringify(
      {
        ...artifacts,
        v1SourcesCount: artifacts?.v1Sources?.length ?? 0,
        v2SourcesCount: artifacts?.v2Sources?.length ?? 0,
      },
      null,
      2
    )
  );

  const passed = results.checks.filter((c) => c.ok).length;
  const failed = results.checks.filter((c) => !c.ok).length;
  console.log("\n=== Document-version identity acceptance ===");
  for (const step of results.steps)
    console.log(`${step.ok ? "PASS" : "FAIL"} step: ${step.step}`);
  for (const c of results.checks)
    console.log(`${c.ok ? "PASS" : "FAIL"} check: ${c.name}`);
  console.log(`\nchecks: ${passed} passed, ${failed} failed`);
  if (!results.ok) {
    console.error("\nACCEPTANCE ERROR:", results.error);
    process.exit(1);
  }
  console.log("\nAll acceptance checks passed.");
  process.exit(0);
})().catch((e) => {
  console.error("Acceptance runner crashed:", e);
  process.exit(1);
});
