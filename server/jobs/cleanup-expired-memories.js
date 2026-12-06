/**
 * Cleanup expired memories (optional retention / TTL).
 *
 * Runs on the BackgroundWorkers schedule (default hourly; override with
 * MEMORY_CLEANUP_INTERVAL). The actual sweep lives in
 * Memory.cleanupExpiredMemories and is:
 *   - time-driven only (expires_at <= now), across ALL users and both scopes,
 *     so it can never delete another user's non-expired global memories;
 *   - batched with per-batch retries and an expiry re-check at delete time;
 *   - idempotent, so re-running (this job's outer retry loop, the next
 *     scheduled tick, or the admin POST /memories/cleanup endpoint) safely
 *     retries any rows left by a transient failure.
 *
 * Rows with expires_at NULL (manual memories, individually extended/retained
 * memories, and every pre-migration row) are never touched.
 */
const { log, conclude } = require("./helpers/index.js");
const { Memory } = require("../models/memory.js");

const MAX_ATTEMPTS = Number(process.env.MEMORY_CLEANUP_ATTEMPTS || 3);
const RETRY_DELAY_MS = Number(
  process.env.MEMORY_CLEANUP_RETRY_DELAY_MS || 1000
);
const BATCH_SIZE = Number(
  process.env.MEMORY_CLEANUP_BATCH_SIZE || Memory.CLEANUP_BATCH_SIZE
);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

(async () => {
  let summary = null;
  try {
    log("Starting expired memory cleanup.");

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      try {
        summary = await Memory.cleanupExpiredMemories({
          batchSize: BATCH_SIZE,
        });
        if (summary.errors.length === 0 && !summary.stopped) break;
        log(
          `Cleanup attempt ${attempt}/${MAX_ATTEMPTS} incomplete: ${summary.deleted} deleted so far, ${summary.errors.length} error(s), stopped=${summary.stopped}.`
        );
      } catch (error) {
        log(
          `Cleanup attempt ${attempt}/${MAX_ATTEMPTS} raised: ${error.message}`
        );
        summary = {
          selected: summary?.selected ?? 0,
          deleted: summary?.deleted ?? 0,
          batches: summary?.batches ?? 0,
          errors: [{ phase: "sweep", error: error.message }],
          stopped: true,
        };
      }

      if (attempt < MAX_ATTEMPTS) await sleep(RETRY_DELAY_MS * attempt);
    }

    if (!summary || summary.selected === 0) {
      log("No expired memories to clean.");
    } else {
      log(
        `Expired memory cleanup complete: ${summary.selected} expired selected, ${summary.deleted} deleted in ${summary.batches} batch(es), ${summary.errors.length} error(s).`
      );
      for (const err of summary.errors.slice(0, 10)) {
        log(
          `  cleanup error [${err.phase}${err.batch ? ` batch ${err.batch}` : ""}${err.attempt ? ` attempt ${err.attempt}` : ""}]: ${err.error}`
        );
      }
      if (summary.errors.length > 0)
        log(
          "Remaining expired rows will be retried on the next scheduled run or via POST /memories/cleanup."
        );
    }
  } catch (error) {
    console.error(error);
    log(`cleanup-expired-memories errored with ${error.message}`);
  } finally {
    conclude();
  }
})();
