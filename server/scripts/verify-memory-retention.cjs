/**
 * Frozen-clock acceptance verification for workspace memory retention.
 *
 * Scenario (matches the task's required check):
 *   - ONE frozen clock drives every retention decision in the Memory model and
 *     in prompt injection (Memory.setClock).
 *   - TWO users (A and B) in one workspace.
 *   - ONE memory created as a WORKSPACE memory for A and then PROMOTED to
 *     global (its retention deadline travels with the row).
 *
 * It verifies, against the real SQLite database and the real
 * promptWithMemories injection path:
 *   1. Request context at T0 includes every active memory of A (workspace +
 *      the promoted global) and never B's memories.
 *   2. User-level disable (B) makes B's request context the bare system prompt.
 *   3. After advancing the frozen clock past the TTLs, expired memories vanish
 *      from injection and from the active management list, but remain visible
 *      with an `expired` flag in status=all.
 *   4. A single expired workspace memory can be individually extended and
 *      re-enters the request context.
 *   5. The retryable cleanup sweep deletes exactly the expired rows (including
 *      A's expired promoted GLOBAL row and B's expired global row) while
 *      leaving B's non-expired GLOBAL memory and all permanent/extended rows
 *      untouched; a second sweep is a no-op (idempotent retry convergence).
 *   6. Final records match the expected set.
 *
 * Run:  node scripts/verify-memory-retention.cjs   (from server/ or anywhere)
 * Set VERIFY_KEEP_DATA=1 to leave the created rows in the database for inspection.
 */
const path = require("path");
const SERVER_ROOT = path.resolve(__dirname, "..");
const { Memory } = require(path.join(SERVER_ROOT, "models/memory"));
const { promptWithMemories } = require(
  path.join(SERVER_ROOT, "utils/memories")
);
const prisma = require(path.join(SERVER_ROOT, "utils/prisma"));

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 7, 12, 0, 0); // 2026-12-07T12:00:00Z (frozen)
const T1 = T0 + 3 * DAY_MS; // advance 3 days for the expiry phase
const RUN_ID = `${Date.now().toString(36)}${Math.random()
  .toString(36)
  .slice(2, 6)}`;
const USER_A = `verify_uid34_${RUN_ID}_a`;
const USER_B = `verify_uid34_${RUN_ID}_b`;
const SLUG = `verify-uid34-${RUN_ID}`;
const TAG = `[verify-${RUN_ID}]`;

const checks = [];
function check(name, condition, detail = "") {
  checks.push({ name, ok: Boolean(condition), detail });
  console.log(
    `${condition ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`
  );
}

function section(title) {
  console.log(`\n===== ${title} =====`);
}

function excerpt(text) {
  if (!text) return "(empty context)";
  const lines = text.split("\n");
  const kept = lines.filter(
    (l) => l.startsWith("##") || l.startsWith("- ") || l.includes("BASE_PROMPT")
  );
  return kept.join("\n");
}

async function purgePriorRuns() {
  const oldUsers = await prisma.users.findMany({
    where: { username: { startsWith: "verify_uid34_" } },
    select: { id: true },
  });
  for (const u of oldUsers) {
    await prisma.memories.deleteMany({ where: { userId: u.id } });
  }
  await prisma.users.deleteMany({
    where: { username: { startsWith: "verify_uid34_" } },
  });
  await prisma.workspaces.deleteMany({
    where: { slug: { startsWith: "verify-uid34-" } },
  });
}

async function main() {
  let frozenNow = new Date(T0);
  Memory.setClock(() => frozenNow);
  const advance = (days) => {
    frozenNow = new Date(frozenNow.getTime() + days * DAY_MS);
  };

  const created = {
    userAId: null,
    userBId: null,
    workspaceId: null,
    settingPrev: null,
  };

  try {
    section("Setup: purge stale verification rows, ensure memory_enabled=true");
    await purgePriorRuns();

    created.settingPrev = await prisma.system_settings.findUnique({
      where: { label: "memory_enabled" },
    });
    await prisma.system_settings.upsert({
      where: { label: "memory_enabled" },
      update: { value: "true" },
      create: { label: "memory_enabled", value: "true" },
    });

    const userA = await prisma.users.create({
      data: {
        username: USER_A,
        password: "not-a-real-password-verify",
        role: "default",
      },
    });
    const userB = await prisma.users.create({
      data: {
        username: USER_B,
        password: "not-a-real-password-verify",
        role: "default",
      },
    });
    created.userAId = userA.id;
    created.userBId = userB.id;
    const workspace = await prisma.workspaces.create({
      data: { name: `Verify ${RUN_ID}`, slug: SLUG },
    });
    created.workspaceId = workspace.id;
    console.log(
      `runId=${RUN_ID} userA=${userA.id} userB=${userB.id} workspace=${workspace.id}`
    );
    console.log(`frozen T0=${frozenNow.toISOString()}`);

    // B opts out at user level (column added by the retention migration).
    await prisma.users.update({
      where: { id: userB.id },
      data: { memoryEnabled: false },
    });

    section("Seed memories at T0");
    const legacy = await Memory.create({
      userId: userA.id,
      workspaceId: workspace.id,
      scope: "workspace",
      content: `${TAG} LEGACY-MIGRATION: A's pre-existing memory must survive the migration with no expiry`,
    });
    const wsTtl = await Memory.create({
      userId: userA.id,
      workspaceId: workspace.id,
      scope: "workspace",
      retentionDays: 1,
      content: `${TAG} A-WS-TTL: user A is shipping the uid34 memory retention feature`,
    });
    const manual = await Memory.create({
      userId: userA.id,
      workspaceId: workspace.id,
      scope: "workspace",
      content: `${TAG} A-MANUAL-KEEP: A wants the weekly summary every Monday morning`,
    });
    const bGlobalKeep = await Memory.create({
      userId: userB.id,
      scope: "global",
      content: `${TAG} B-GLOBAL-KEEP: user B prefers dark mode and compact tables`,
    });
    const bGlobalExpire = await Memory.create({
      userId: userB.id,
      scope: "global",
      retentionDays: 1,
      content: `${TAG} B-GLOBAL-EXPIRE: B's temporary conference notes from the retreat`,
    });
    const promoWs = await Memory.create({
      userId: userA.id,
      workspaceId: workspace.id,
      scope: "workspace",
      retentionDays: 2,
      content: `${TAG} A-PROMO-AURORA: A's secret project codename is Aurora`,
    });

    check(
      "legacy row has no expiry (migration-safe)",
      legacy.memory.expiresAt === null
    );
    check(
      "workspace TTL row deadline = T0 + 1d",
      wsTtl.memory.expiresAt?.getTime() === T0 + 1 * DAY_MS,
      wsTtl.memory.expiresAt?.toISOString()
    );
    check("manual row has no expiry", manual.memory.expiresAt === null);
    check(
      "B permanent global has no expiry",
      bGlobalKeep.memory.expiresAt === null
    );
    check(
      "B expiring global deadline = T0 + 1d",
      bGlobalExpire.memory.expiresAt?.getTime() === T0 + 1 * DAY_MS
    );
    check(
      "promo workspace row deadline = T0 + 2d",
      promoWs.memory.expiresAt?.getTime() === T0 + 2 * DAY_MS
    );

    section("Promote the workspace memory to GLOBAL (retention must travel)");
    const promoted = await Memory.promoteToGlobal(promoWs.memory.id);
    check(
      "promotion succeeds",
      promoted.memory !== null,
      promoted.message ?? ""
    );
    check(
      "promoted row is scope=global and workspaceId=null",
      promoted.memory?.scope === "global" &&
        promoted.memory?.workspaceId === null,
      `scope=${promoted.memory?.scope} workspaceId=${promoted.memory?.workspaceId}`
    );
    check(
      "promotion preserves expiresAt (T0+2d)",
      promoted.memory?.expiresAt?.getTime() === T0 + 2 * DAY_MS,
      promoted.memory?.expiresAt?.toISOString()
    );
    const promoId = promoted.memory.id;

    // Model-level owner isolation at T0.
    const aGlobalsT0 = await Memory.globalForUser(userA.id);
    const bGlobalsT0 = await Memory.globalForUser(userB.id);
    check(
      "A's global list contains only the promoted row",
      aGlobalsT0
        .map((m) => m.id)
        .sort((x, y) => x - y)
        .join(",") === String(promoId),
      aGlobalsT0.map((m) => m.id).join(",")
    );
    check(
      "B's active global list contains both B rows (no leakage from A)",
      bGlobalsT0
        .map((m) => m.id)
        .sort((x, y) => x - y)
        .join(",") ===
        [bGlobalKeep.memory.id, bGlobalExpire.memory.id]
          .sort((x, y) => x - y)
          .join(",")
    );

    section("REQUEST CONTEXT at frozen T0 (A active, B user-disabled)");
    const basePrompt = "BASE_PROMPT_MARKER: you are a helpful assistant.";
    const ctxA0 = await promptWithMemories({
      systemPrompt: basePrompt,
      userId: userA.id,
      workspaceId: workspace.id,
      prompt: "What should you remember about me?",
      rawHistory: [],
    });
    console.log(excerpt(ctxA0));
    for (const [label, phrase] of [
      ["LEGACY-MIGRATION", "LEGACY-MIGRATION"],
      ["A-WS-TTL", "A-WS-TTL"],
      ["A-MANUAL-KEEP", "A-MANUAL-KEEP"],
      ["A-PROMO-AURORA (promoted global)", "A-PROMO-AURORA"],
    ]) {
      check(`A context at T0 includes ${label}`, ctxA0.includes(phrase));
    }
    check(
      "A context at T0 never includes B's memories (user isolation)",
      !ctxA0.includes("B-GLOBAL-KEEP") && !ctxA0.includes("B-GLOBAL-EXPIRE")
    );
    check(
      "A context keeps the base system prompt",
      ctxA0.startsWith(basePrompt)
    );

    const ctxB0 = await promptWithMemories({
      systemPrompt: basePrompt,
      userId: userB.id,
      workspaceId: workspace.id,
      prompt: "What do you remember about me?",
      rawHistory: [],
    });
    console.log(`\nB (user-level disabled) context:\n${ctxB0}`);
    check(
      "B context is the bare prompt (user-level opt-out suppresses injection)",
      ctxB0 === basePrompt,
      `length=${ctxB0.length}`
    );

    section("Advance frozen clock to T1 = T0 + 3 days");
    advance(3);
    console.log(`frozen T1=${frozenNow.toISOString()}`);

    const ctxA1 = await promptWithMemories({
      systemPrompt: basePrompt,
      userId: userA.id,
      workspaceId: workspace.id,
      prompt: "What should you remember about me now?",
      rawHistory: [],
    });
    console.log(excerpt(ctxA1));
    check(
      "A context at T1 keeps the permanent legacy row",
      ctxA1.includes("LEGACY-MIGRATION")
    );
    check(
      "A context at T1 keeps the manual permanent row",
      ctxA1.includes("A-MANUAL-KEEP")
    );
    check(
      "A context at T1 excludes expired A-WS-TTL",
      !ctxA1.includes("A-WS-TTL")
    );
    check(
      "A context at T1 excludes the expired promoted GLOBAL row",
      !ctxA1.includes("A-PROMO-AURORA")
    );

    section("Management list semantics at T1");
    const activeWs = await Memory.forUserWorkspace(userA.id, workspace.id, {
      status: "active",
    });
    const allWs = await Memory.forUserWorkspace(userA.id, workspace.id, {
      status: "all",
    });
    const expiredWs = await Memory.forUserWorkspace(userA.id, workspace.id, {
      status: "expired",
    });
    check(
      "active workspace list hides the expired TTL row",
      !activeWs.some((m) => m.id === wsTtl.memory.id)
    );
    check(
      "all workspace list still contains the expired row",
      allWs.some((m) => m.id === wsTtl.memory.id)
    );
    const serializedExpired = Memory.serialize(
      allWs.find((m) => m.id === wsTtl.memory.id),
      frozenNow
    );
    check(
      "management serialization flags the expired row",
      serializedExpired.expired === true &&
        serializedExpired.status === "expired"
    );
    const serializedLegacy = Memory.serialize(
      allWs.find((m) => m.id === legacy.memory.id),
      frozenNow
    );
    check(
      "management serialization flags the permanent legacy row as active",
      serializedLegacy.expired === false && serializedLegacy.status === "active"
    );
    check(
      "expired-only list returns exactly the workspace TTL row",
      expiredWs.map((m) => m.id).join(",") === String(wsTtl.memory.id)
    );

    section("Individually extend the expired workspace memory by 30 days");
    const extended = await Memory.extendRetention(wsTtl.memory.id, {
      days: 30,
      now: frozenNow,
    });
    check(
      "extension succeeds",
      extended.memory !== null,
      extended.message ?? ""
    );
    check(
      "extended deadline restarts from T1 and adds 30d",
      extended.memory?.expiresAt?.getTime() === T1 + 30 * DAY_MS,
      extended.memory?.expiresAt?.toISOString()
    );
    const ctxA1Extended = await promptWithMemories({
      systemPrompt: basePrompt,
      userId: userA.id,
      workspaceId: workspace.id,
      prompt: "What should you remember after I kept that fact?",
      rawHistory: [],
    });
    check(
      "extended memory re-enters A's request context at the same frozen time",
      ctxA1Extended.includes("A-WS-TTL")
    );

    section("Background cleanup (retryable, time-driven, cross-user safe)");
    const clean1 = await Memory.cleanupExpiredMemories({ now: frozenNow });
    console.log("cleanup run #1 summary:", JSON.stringify(clean1, null, 2));
    check(
      "cleanup run #1 reports no errors",
      clean1.errors.length === 0,
      clean1.errors.map((e) => e.error).join("; ")
    );
    check(
      "cleanup deleted the expired promoted GLOBAL row (A)",
      (await Memory.get({ id: promoId })) === null
    );
    check(
      "cleanup deleted B's expired GLOBAL row",
      (await Memory.get({ id: bGlobalExpire.memory.id })) === null
    );
    const bKeepRow = await prisma.memories.findUnique({
      where: { id: bGlobalKeep.memory.id },
    });
    check(
      "B-GLOBAL-KEEP record intact: userB/global/null deadline/content",
      bKeepRow?.userId === userB.id &&
        bKeepRow?.scope === "global" &&
        bKeepRow?.workspaceId === null &&
        bKeepRow?.expiresAt === null &&
        typeof bKeepRow.content === "string" &&
        bKeepRow.content.includes("B-GLOBAL-KEEP"),
      JSON.stringify(bKeepRow?.expiresAt)
    );
    check(
      "A permanent legacy survives cleanup",
      (await Memory.get({ id: legacy.memory.id })) !== null
    );
    check(
      "A manual permanent memory survives cleanup",
      (await Memory.get({ id: manual.memory.id })) !== null
    );
    check(
      "A extended memory survives cleanup with its new deadline",
      (await Memory.get({ id: wsTtl.memory.id }))?.expiresAt?.getTime() ===
        T1 + 30 * DAY_MS
    );

    const clean2 = await Memory.cleanupExpiredMemories({ now: frozenNow });
    console.log(
      "cleanup run #2 (retry/idempotency) summary:",
      JSON.stringify(clean2)
    );
    check(
      "second sweep is a no-op (idempotent retry convergence)",
      clean2.deleted === 0 &&
        clean2.selected === 0 &&
        clean2.errors.length === 0
    );

    section("FINAL RECORDS at frozen T1");
    const finalRows = await prisma.memories.findMany({
      where: { userId: { in: [userA.id, userB.id] } },
      orderBy: [{ userId: "asc" }, { scope: "asc" }, { id: "asc" }],
    });
    for (const m of finalRows) {
      const expired = Memory.isExpired(m, frozenNow);
      console.log(
        `  id=${m.id} user=${m.userId} scope=${m.scope} ws=${m.workspaceId ?? "-"} ` +
          `expiresAt=${m.expiresAt ? m.expiresAt.toISOString() : "null(PERMANENT)"} ` +
          `retentionDays=${m.retentionDays ?? "-"} expired@T1=${expired} ` +
          `content=${m.content.slice(0, 90)}`
      );
    }
    const bUser = await prisma.users.findUnique({
      where: { id: userB.id },
      select: { memoryEnabled: true },
    });
    console.log(
      `  userB.memoryEnabled=${bUser.memoryEnabled} (user-level disable persisted)`
    );

    const aFinalIds = finalRows
      .filter((m) => m.userId === userA.id)
      .map((m) => m.id)
      .sort((x, y) => x - y);
    const bFinalIds = finalRows
      .filter((m) => m.userId === userB.id)
      .map((m) => m.id)
      .sort((x, y) => x - y);
    check(
      "A final records = legacy + manual + extended TTL (promoted expired row swept)",
      aFinalIds.join(",") ===
        [legacy.memory.id, manual.memory.id, wsTtl.memory.id]
          .sort((x, y) => x - y)
          .join(","),
      `A ids=${aFinalIds.join(",")}`
    );
    check(
      "B final records = only the permanent global memory",
      bFinalIds.join(",") === String(bGlobalKeep.memory.id),
      `B ids=${bFinalIds.join(",")}`
    );
    check(
      "no final record is expired at T1",
      finalRows.every((m) => !Memory.isExpired(m, frozenNow))
    );
    check(
      "user-level disable flag persisted for B",
      bUser.memoryEnabled === false
    );

    const failed = checks.filter((c) => !c.ok);
    console.log(
      `\n===== VERIFICATION ${failed.length === 0 ? "PASSED" : "FAILED"}: ${checks.length - failed.length}/${checks.length} checks passed =====`
    );
    if (failed.length > 0) {
      console.log("Failed checks:");
      for (const c of failed)
        console.log(`  - ${c.name}${c.detail ? ` (${c.detail})` : ""}`);
      process.exitCode = 1;
    }
  } catch (error) {
    console.error("VERIFICATION SCRIPT ERROR:", error);
    process.exitCode = 1;
  } finally {
    Memory.setClock(null);
    if (process.env.VERIFY_KEEP_DATA !== "1") {
      try {
        if (created.userAId)
          await prisma.memories.deleteMany({
            where: { userId: created.userAId },
          });
        if (created.userBId)
          await prisma.memories.deleteMany({
            where: { userId: created.userBId },
          });
        if (created.userAId)
          await prisma.users.deleteMany({ where: { id: created.userAId } });
        if (created.userBId)
          await prisma.users.deleteMany({ where: { id: created.userBId } });
        if (created.workspaceId)
          await prisma.workspaces.deleteMany({
            where: { id: created.workspaceId },
          });
        if (created.settingPrev) {
          await prisma.system_settings.update({
            where: { label: "memory_enabled" },
            data: { value: created.settingPrev.value },
          });
        } else {
          await prisma.system_settings.deleteMany({
            where: { label: "memory_enabled" },
          });
        }
        console.log(
          "\nCleanup: verification rows removed (set VERIFY_KEEP_DATA=1 to retain)."
        );
      } catch (cleanupError) {
        console.error("Cleanup failed:", cleanupError);
      }
      await prisma.$disconnect();
    } else {
      console.log("\nVERIFY_KEEP_DATA=1: retaining verification rows.");
      await prisma.$disconnect();
    }
  }
}

main();
