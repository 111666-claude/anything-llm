#!/usr/bin/env node
/**
 * Acceptance harness for the read-only agent tool result cache
 * (server/utils/agents/aibitat/utils/toolResultCache.js).
 *
 * It uses a FAKE search tool with a real upstream-call counter, two users in
 * two workspaces, one permission revocation, and a manual (fixed) clock to
 * verify the exact call counts and return values the feature guarantees:
 *
 *   1. Repeated equivalent calls for one user hit the cache (upstream called once).
 *   2. Equivalent params are normalized (key order / JSON-string arguments).
 *   3. The same query for a second user/workspace is a separate cache entry.
 *   4. Revoking user 1 (the same invalidateUser hook wired to User suspension
 *      and workspace-membership removal) purges only that user's entries.
 *   5. A revoked user's next call goes upstream again and gets a fresh value;
 *      the other user keeps hitting its cache.
 *   6. TTL expiry (fixed clock advanced past the TTL) forces a real refresh.
 *   7. Thrown errors, execution timeouts, and approval denials are never cached.
 *   8. Tools without `readOnly: true` (side-effect tools) are never wrapped/cached.
 *   9. The cache key embeds user, workspace, tool version and normalized args.
 *
 * Run:  node server/scripts/verify-tool-result-cache.js
 * Exit code 0 = every assertion passed; 1 = a guarantee was violated.
 *
 * This script intentionally requires only the cache module (no server deps) so
 * the core contract can be checked in a clean environment. The Jest suite
 * (server/__tests__/utils/agents/aibitat/utils/toolResultCache.test.js) drives
 * the same wrapper through the real AIbitat execution path and the real
 * websocket approval gate.
 */

const assert = require("assert");
const path = require("path");
const {
  ToolResultCache,
  buildToolCacheKey,
  wrapReadOnlyToolHandler,
  createToolCallBypassMarker,
  ToolResultTimeoutError,
} = require(
  path.join(
    __dirname,
    "..",
    "utils",
    "agents",
    "aibitat",
    "utils",
    "toolResultCache.js"
  )
);

const failures = [];
const ledger = [];
function check(name, fn) {
  try {
    fn();
    ledger.push(`  PASS  ${name}`);
  } catch (error) {
    failures.push({ name, error });
    ledger.push(
      `  FAIL  ${name}\n        ${error && error.stack ? error.stack.split("\n").slice(0, 3).join("\n        ") : error}`
    );
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    ledger.push(`  PASS  ${name}`);
  } catch (error) {
    failures.push({ name, error });
    ledger.push(
      `  FAIL  ${name}\n        ${error && error.stack ? error.stack.split("\n").slice(0, 3).join("\n        ") : error}`
    );
  }
}

// ---------------------------------------------------------------------------
// Fixed clock + shared cache (short TTL so the scenario stays fast/deterministic)
// ---------------------------------------------------------------------------
const TTL_MS = 60_000;
let fixedNow = 1_700_000_000_000;
const clock = () => fixedNow;
const cache = new ToolResultCache({
  name: "acceptance-cache",
  ttlMs: TTL_MS,
  maxEntries: 100,
  now: clock,
});

const USER_1 = 1001;
const WORKSPACE_1 = 2001;
const USER_2 = 1002;
const WORKSPACE_2 = 2002;

/** Build an AIbitat-like scope object exactly like AgentHandler passes. */
function makeAibitat(userId, workspaceId) {
  const logs = [];
  return {
    toolResultCache: cache,
    handlerProps: {
      invocation: { user_id: userId, workspace_id: workspaceId },
      log: (...args) => logs.push(args.join(" ")),
    },
    _pendingCitations: [],
    _toolAttachments: [],
    addCitation(citation) {
      this._pendingCitations.push(citation);
    },
    addToolAttachment(attachment) {
      this._toolAttachments.push(attachment);
    },
    logs,
  };
}

// Shared fake external search backend: every REAL upstream execution bumps
// this counter and returns a value unique to that execution, so a cache hit
// is observable both via the counter and via the returned string.
const searchBackend = { calls: 0 };
function fakeSearchHandler({ query, region = "us" }) {
  searchBackend.calls += 1;
  return `search(${query}/${region})->upstream-call-${searchBackend.calls}`;
}

function makeSearchTool({
  toolVersion = "1",
  cacheExecutionTimeoutMs = 0,
} = {}) {
  return {
    name: "fake-search",
    readOnly: true,
    toolVersion,
    cacheExecutionTimeoutMs,
    // `super` is set per registration below; the handler uses `this` like a
    // real AIBitat plugin method (this.super / this.name).
    handler: async function (args) {
      return fakeSearchHandler(
        typeof args === "string" ? JSON.parse(args) : args
      );
    },
  };
}

const aibitatU1 = makeAibitat(USER_1, WORKSPACE_1);
const aibitatU2 = makeAibitat(USER_2, WORKSPACE_2);
const toolU1 = makeSearchTool();
const toolU2 = makeSearchTool();
toolU1.super = aibitatU1;
toolU2.super = aibitatU2;
wrapReadOnlyToolHandler(toolU1, aibitatU1);
wrapReadOnlyToolHandler(toolU2, aibitatU2);

async function main() {
  console.log("== Tool result cache acceptance scenario ==");
  console.log(`fixed clock start: ${fixedNow} (TTL ${TTL_MS}ms)\n`);

  // ---- 1-3: user 1 repeats equivalent calls; only one real upstream call --
  let r1;
  let r2;
  let r3;
  await checkAsync(
    "u1 first call is a cache miss -> upstream call #1",
    async () => {
      r1 = await toolU1.handler({ query: "weather", region: "us" });
      assert.strictEqual(searchBackend.calls, 1);
      assert.strictEqual(r1, "search(weather/us)->upstream-call-1");
    }
  );

  await checkAsync(
    "u1 repeats with reordered keys -> cache hit, same value, no new call",
    async () => {
      r2 = await toolU1.handler({ region: "us", query: "weather" });
      assert.strictEqual(searchBackend.calls, 1);
      assert.strictEqual(r2, r1);
    }
  );

  await checkAsync(
    "u1 repeats with a JSON-string argument -> normalized key hit",
    async () => {
      r3 = await toolU1.handler(
        JSON.stringify({ query: "weather", region: "us" })
      );
      assert.strictEqual(searchBackend.calls, 1);
      assert.strictEqual(r3, r1);
    }
  );

  // ---- 3: user 2 / workspace 2 is isolated by the key ----------------------
  let rU2First;
  let rU2Repeat;
  await checkAsync(
    "u2 same query -> separate user/workspace key -> upstream call #2",
    async () => {
      rU2First = await toolU2.handler({ query: "weather", region: "us" });
      assert.strictEqual(searchBackend.calls, 2);
      assert.strictEqual(rU2First, "search(weather/us)->upstream-call-2");
    }
  );

  await checkAsync(
    "u2 repeat -> cache hit for u2, upstream count unchanged",
    async () => {
      rU2Repeat = await toolU2.handler({ query: "weather", region: "us" });
      assert.strictEqual(searchBackend.calls, 2);
      assert.strictEqual(rU2Repeat, rU2First);
    }
  );

  check(
    "cache key contains user, workspace, tool version and normalized params",
    () => {
      const key = buildToolCacheKey({
        userId: USER_1,
        workspaceId: WORKSPACE_1,
        toolName: "fake-search",
        toolVersion: "1",
        args: { region: "us", query: "weather" },
      });
      assert.ok(key.includes(`user=${USER_1}`), `key missing user: ${key}`);
      assert.ok(
        key.includes(`workspace=${WORKSPACE_1}`),
        `key missing workspace: ${key}`
      );
      assert.ok(key.includes("tool=fake-search"), `key missing tool: ${key}`);
      assert.ok(key.includes("version=1"), `key missing tool version: ${key}`);
      assert.ok(
        key.includes('"query":"weather"'),
        `key missing normalized params: ${key}`
      );
      const reordered = buildToolCacheKey({
        userId: USER_1,
        workspaceId: WORKSPACE_1,
        toolName: "fake-search",
        toolVersion: "1",
        args: { query: "weather", region: "us" },
      });
      assert.strictEqual(key, reordered);
    }
  );

  // ---- 4: permission revocation for user 1 purges only u1's entries -----------
  let revokedCount;
  check(
    "revoking u1 (cache.invalidateUser - same hook as User suspension / workspace membership removal)",
    () => {
      revokedCount = cache.invalidateUser(USER_1);
      assert.ok(
        revokedCount >= 1,
        "expected at least u1's cached entry to be invalidated"
      );
      // u2's entry must survive.
      const u2Key = buildToolCacheKey({
        userId: USER_2,
        workspaceId: WORKSPACE_2,
        toolName: "fake-search",
        toolVersion: "1",
        args: { query: "weather", region: "us" },
      });
      assert.ok(
        cache.get(u2Key) !== undefined,
        "u2 cache entry must survive u1 revocation"
      );
    }
  );

  // ---- 5: after revocation u1 re-calls -> fresh upstream value ------------
  let rU1AfterRevoke;
  await checkAsync(
    "u1 calls again after revocation -> miss -> upstream call #3 with a fresh value",
    async () => {
      rU1AfterRevoke = await toolU1.handler({ query: "weather", region: "us" });
      assert.strictEqual(searchBackend.calls, 3);
      assert.strictEqual(rU1AfterRevoke, "search(weather/us)->upstream-call-3");
      assert.notStrictEqual(
        rU1AfterRevoke,
        r1,
        "stale pre-revocation value must not be reused"
      );
    }
  );

  await checkAsync(
    "u2 still gets its cached value after u1 revocation (no cross-user invalidation)",
    async () => {
      const again = await toolU2.handler({ query: "weather", region: "us" });
      assert.strictEqual(searchBackend.calls, 3);
      assert.strictEqual(again, rU2First);
    }
  );

  // ---- 6: fixed clock advances past TTL -> expiry forces refresh -----------
  await checkAsync(
    "fixed clock advances beyond TTL -> u1 entry expires -> upstream call #4",
    async () => {
      fixedNow += TTL_MS + 1;
      const refreshed = await toolU1.handler({
        query: "weather",
        region: "us",
      });
      assert.strictEqual(searchBackend.calls, 4);
      assert.strictEqual(refreshed, "search(weather/us)->upstream-call-4");
    }
  );

  // ---- 7a: thrown errors are never cached -----------------------------------
  const errorBackend = { calls: 0 };
  const errorTool = {
    name: "fake-error-search",
    readOnly: true,
    toolVersion: "1",
    handler: async function () {
      errorBackend.calls += 1;
      throw new Error("upstream search 500");
    },
  };
  wrapReadOnlyToolHandler(errorTool, makeAibitat(USER_1, WORKSPACE_1));
  await checkAsync(
    "a throwing tool errors every time and is never cached",
    async () => {
      await assert.rejects(
        () => errorTool.handler({ query: "boom" }),
        /upstream search 500/
      );
      await assert.rejects(
        () => errorTool.handler({ query: "boom" }),
        /upstream search 500/
      );
      assert.strictEqual(
        errorBackend.calls,
        2,
        "failed calls must hit the tool each time"
      );
    }
  );

  // ---- 7b: execution timeouts are never cached -----------------------------
  const timeoutBackend = { calls: 0 };
  const timeoutTool = {
    name: "fake-timeout-search",
    readOnly: true,
    toolVersion: "1",
    cacheExecutionTimeoutMs: 30,
    handler: async function () {
      timeoutBackend.calls += 1;
      // Longer than the wrapper's 30ms race timeout; the orphaned resolution
      // after the race settles is harmless (nothing caches it).
      await new Promise((resolve) => setTimeout(resolve, 80));
      return "late-result";
    },
  };
  wrapReadOnlyToolHandler(timeoutTool, makeAibitat(USER_1, WORKSPACE_1));
  await checkAsync(
    "a timed-out tool rejects with ToolResultTimeoutError and is not cached",
    async () => {
      await assert.rejects(
        () => timeoutTool.handler({ query: "slow" }),
        ToolResultTimeoutError
      );
      await assert.rejects(
        () => timeoutTool.handler({ query: "slow" }),
        ToolResultTimeoutError
      );
      assert.strictEqual(
        timeoutBackend.calls,
        2,
        "timed-out calls must be re-executed"
      );
    }
  );

  // ---- 7c: approval denial is never cached (same marker the websocket gate sets)
  const denialBackend = { calls: 0 };
  const denialAibitat = makeAibitat(USER_1, WORKSPACE_1);
  denialAibitat.requestToolApproval = async function ({ skillName }) {
    // Mirror of websocket.js: capture the ALS cache context at gate entry and
    // mark it non-cacheable when the user rejects (possibly from a socket
    // callback outside the ALS continuation).
    const markNonCacheable = createToolCallBypassMarker("tool-approval");
    await Promise.resolve();
    markNonCacheable("Tool call was rejected by the user.");
    return { approved: false, message: `Approval denied for ${skillName}.` };
  };
  const denialTool = {
    name: "fake-approval-search",
    readOnly: true,
    toolVersion: "1",
    super: denialAibitat,
    handler: async function ({ query }) {
      denialBackend.calls += 1;
      const approval = await this.super.requestToolApproval({
        skillName: this.name,
        payload: { query },
      });
      if (!approval.approved) return approval.message;
      return `approved-search-${denialBackend.calls}`;
    },
  };
  wrapReadOnlyToolHandler(denialTool, denialAibitat);
  await checkAsync(
    "approval denial result is returned but never cached",
    async () => {
      const first = await denialTool.handler({ query: "secret" });
      const second = await denialTool.handler({ query: "secret" });
      assert.strictEqual(first, "Approval denied for fake-approval-search.");
      assert.strictEqual(second, first);
      assert.strictEqual(
        denialBackend.calls,
        2,
        "denied calls must execute the tool each time"
      );
      const denialKey = buildToolCacheKey({
        userId: USER_1,
        workspaceId: WORKSPACE_1,
        toolName: "fake-approval-search",
        toolVersion: "1",
        args: { query: "secret" },
      });
      assert.strictEqual(
        cache.get(denialKey),
        undefined,
        "denial must not be stored"
      );
    }
  );

  // ---- 8: side-effect tools are never wrapped ------------------------------
  const sideEffectBackend = { calls: 0 };
  const originalHandler = async function () {
    sideEffectBackend.calls += 1;
    return "file-written";
  };
  const sideEffectTool = {
    name: "filesystem-write-text-file",
    readOnly: false,
    handler: originalHandler,
  };
  wrapReadOnlyToolHandler(sideEffectTool, makeAibitat(USER_1, WORKSPACE_1));
  check(
    "a tool without readOnly:true keeps its original handler (no cache wrapper)",
    () => {
      assert.strictEqual(sideEffectTool.handler, originalHandler);
    }
  );
  await checkAsync(
    "side-effect tool executes on every repeated call",
    async () => {
      await sideEffectTool.handler({ path: "a.txt", content: "x" });
      await sideEffectTool.handler({ path: "a.txt", content: "x" });
      assert.strictEqual(sideEffectBackend.calls, 2);
    }
  );

  // ---- 9: tool version is part of the identity -----------------------------
  const versionBackend = { calls: 0 };
  const v2Tool = makeSearchTool({ toolVersion: "2" });
  v2Tool.handler = async function ({ query }) {
    versionBackend.calls += 1;
    return `v2-search(${query})->call-${versionBackend.calls}`;
  };
  const aibitatV2 = makeAibitat(USER_1, WORKSPACE_1);
  v2Tool.super = aibitatV2;
  wrapReadOnlyToolHandler(v2Tool, aibitatV2);
  await checkAsync(
    "tool version bump changes the cache key and forces a real call",
    async () => {
      const v1Key = buildToolCacheKey({
        userId: USER_1,
        workspaceId: WORKSPACE_1,
        toolName: "fake-search",
        toolVersion: "1",
        args: { query: "weather", region: "us" },
      });
      const v2Key = buildToolCacheKey({
        userId: USER_1,
        workspaceId: WORKSPACE_1,
        toolName: "fake-search",
        toolVersion: "2",
        args: { query: "weather", region: "us" },
      });
      assert.notStrictEqual(v1Key, v2Key);
      const v2First = await v2Tool.handler({ query: "weather", region: "us" });
      const v2Repeat = await v2Tool.handler({ query: "weather", region: "us" });
      assert.strictEqual(versionBackend.calls, 1);
      assert.strictEqual(v2First, v2Repeat);
      assert.match(v2First, /^v2-search\(weather\)->call-1$/);
    }
  );

  // ---- Ledger + summary -----------------------------------------------------
  console.log(ledger.join("\n"));
  console.log("\nCache stats:", JSON.stringify(cache.stats));
  console.log(
    `Real upstream tool executions across all fake tools: search=${searchBackend.calls}, ` +
      `error=${errorBackend.calls}, timeout=${timeoutBackend.calls}, ` +
      `denial=${denialBackend.calls}, side-effect=${sideEffectBackend.calls}, v2=${versionBackend.calls}`
  );

  if (failures.length > 0) {
    console.error(`\nVERIFICATION FAILED: ${failures.length} check(s) failed.`);
    process.exitCode = 1;
    return;
  }
  console.log(
    "\nALL CHECKS PASSED - call counts and return values match the guarantees."
  );
}

main().catch((error) => {
  console.error("Verification harness crashed:", error);
  process.exitCode = 1;
});
