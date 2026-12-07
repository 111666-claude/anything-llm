/* eslint-env jest */
/**
 * Verification for the read-only agent tool result cache.
 *
 * The headline scenario drives the REAL AIbitat streaming execution path
 * (`handleAsyncExecution`) with a scripted fake provider and a fake search
 * tool registered through the real `aibitat.function()` chokepoint. It uses
 * two users/workspaces, one permission revocation
 * (`ToolResultCache.invalidateUser`, the same hook wired into User
 * suspension/deletion and workspace-membership removal), and a fixed clock,
 * asserting exact upstream call counts and returned values.
 *
 * A second group drives the REAL websocket approval gate (mock socket) to
 * prove approval denials are not cached, and a third group covers the cache
 * primitives, TTL, scoped invalidation, single-flight coalescing, timeout and
 * side-effect-tool exclusion.
 */
jest.mock("../../../../../models/telemetry", () => ({
  Telemetry: { sendTelemetry: jest.fn() },
}));
jest.mock("../../../../../models/systemSettings", () => ({
  SystemSettings: { isMultiUserMode: jest.fn().mockResolvedValue(false) },
}));
jest.mock("../../../../../models/agentSkillWhitelist", () => ({
  AgentSkillWhitelist: { isWhitelisted: jest.fn().mockResolvedValue(false) },
}));

const AIbitat = require("../../../../../utils/agents/aibitat");
const {
  websocket,
} = require("../../../../../utils/agents/aibitat/plugins/websocket");
const {
  ToolResultCache,
  buildToolCacheKey,
  wrapReadOnlyToolHandler,
  ToolResultTimeoutError,
} = require("../../../../../utils/agents/aibitat/utils/toolResultCache");

const USER_1 = 1001;
const WORKSPACE_1 = 2001;
const USER_2 = 1002;
const WORKSPACE_2 = 2002;

const flushPromises = () => new Promise((resolve) => setImmediate(resolve));

/** A manual clock so TTL behaviour is deterministic without jest fake timers. */
function manualClock(start = 1_700_000_000_000) {
  let now = start;
  return {
    now: () => now,
    advance(ms) {
      now += ms;
      return now;
    },
    set(value) {
      now = value;
    },
  };
}

/**
 * Scripted provider: the first `stream` call emits one tool call; the
 * follow-up (after the tool result is fed back) returns the final text so
 * `handleAsyncExecution` recurses once and terminates.
 */
function makeScriptedProvider(toolArguments) {
  let streamCalls = 0;
  return {
    model: "fake-model",
    isModelLoaded: jest.fn().mockResolvedValue(true),
    resetCumulativeUsage: jest.fn(),
    getCumulativeUsage: jest.fn().mockReturnValue({}),
    stream: jest.fn(async () => {
      streamCalls += 1;
      if (streamCalls === 1) {
        return {
          uuid: `tool-turn-${streamCalls}`,
          functionCall: { name: "fake-search", arguments: toolArguments },
        };
      }
      return { uuid: "final-turn", textResponse: "final answer" };
    }),
  };
}

function makeAibitat({ userId, workspaceId, cache }) {
  const aibitat = new AIbitat({
    provider: "openai",
    model: "fake-model",
    handlerProps: {
      invocation: { user_id: userId, workspace_id: workspaceId },
      log: jest.fn(),
    },
    toolResultCache: cache,
  });
  aibitat.introspect = jest.fn();
  return aibitat;
}

/** Register the shared fake search tool on an aibitat (fresh config per session). */
function registerFakeSearch(aibitat, backend, { toolVersion = "1" } = {}) {
  const config = {
    name: "fake-search",
    readOnly: true,
    toolVersion,
    description: "Fake search tool for cache verification.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" }, region: { type: "string" } },
    },
    handler: async function ({ query, region = "us" }) {
      backend.calls += 1;
      return `search(${query}/${region})->upstream-call-${backend.calls}`;
    },
  };
  aibitat.function(config);
  return config;
}

/**
 * Run one agent turn through the real streaming execution path and capture
 * the value the engine handed back from the tool.
 */
async function runSearchTurn(aibitat, args, toolName = "fake-search") {
  const provider = makeScriptedProvider(args);
  // The scripted provider always names fake-search; allow other tools by
  // swapping the functionCall name via a small wrapper.
  if (toolName !== "fake-search") {
    const originalStream = provider.stream;
    provider.stream = jest.fn(async () => {
      const completion = await originalStream();
      if (completion.functionCall)
        completion.functionCall = {
          ...completion.functionCall,
          name: toolName,
        };
      return completion;
    });
  }
  aibitat.providerInstance = provider;

  const toolResults = [];
  const onResult = ({ result }) => toolResults.push(result);
  aibitat.emitter.on("toolCallResult", onResult);
  const finalResponse = await aibitat.handleAsyncExecution([], [], "@agent");
  aibitat.emitter.off("toolCallResult", onResult);
  return {
    finalResponse,
    toolResult: toolResults[0],
    streamCalls: provider.stream.mock.calls.length,
  };
}

describe("read-only tool result cache - two users / revocation / fixed clock (real AIbitat path)", () => {
  let clock;
  let cache;
  let backend;
  let a1;
  let a2;

  beforeEach(() => {
    clock = manualClock();
    cache = new ToolResultCache({
      ttlMs: 60_000,
      maxEntries: 100,
      now: clock.now,
    });
    backend = { calls: 0 };
    a1 = makeAibitat({ userId: USER_1, workspaceId: WORKSPACE_1, cache });
    a2 = makeAibitat({ userId: USER_2, workspaceId: WORKSPACE_2, cache });
    registerFakeSearch(a1, backend);
    registerFakeSearch(a2, backend);
  });

  it("dedupes repeated equivalent calls, isolates users/workspaces, and invalidates on revocation and TTL", async () => {
    // User 1, first call -> real upstream execution #1.
    const first = await runSearchTurn(a1, { query: "weather", region: "us" });
    expect(backend.calls).toBe(1);
    expect(first.toolResult).toBe("search(weather/us)->upstream-call-1");
    expect(first.finalResponse).toBe("final answer");

    // Same params, different key order -> normalized cache hit.
    const reordered = await runSearchTurn(a1, {
      region: "us",
      query: "weather",
    });
    expect(backend.calls).toBe(1);
    expect(reordered.toolResult).toBe(first.toolResult);

    // JSON-string arguments (some provider paths) normalize to the same key.
    const asString = await runSearchTurn(
      a1,
      JSON.stringify({ query: "weather", region: "us" })
    );
    expect(backend.calls).toBe(1);
    expect(asString.toolResult).toBe(first.toolResult);

    // User 2 / workspace 2 with identical params -> separate scoped entry.
    const u2First = await runSearchTurn(a2, { query: "weather", region: "us" });
    expect(backend.calls).toBe(2);
    expect(u2First.toolResult).toBe("search(weather/us)->upstream-call-2");

    const u2Repeat = await runSearchTurn(a2, {
      query: "weather",
      region: "us",
    });
    expect(backend.calls).toBe(2);
    expect(u2Repeat.toolResult).toBe(u2First.toolResult);

    // The key carries all four required dimensions.
    const keyU1 = buildToolCacheKey({
      userId: USER_1,
      workspaceId: WORKSPACE_1,
      toolName: "fake-search",
      toolVersion: "1",
      args: { query: "weather", region: "us" },
    });
    expect(keyU1).toContain(`user=${USER_1}`);
    expect(keyU1).toContain(`workspace=${WORKSPACE_1}`);
    expect(keyU1).toContain("tool=fake-search");
    expect(keyU1).toContain("version=1");
    expect(keyU1).toContain('"query":"weather"');

    // Permission revocation for user 1 (production wiring calls the same
    // invalidateUser from User.update(suspended/role) and WorkspaceUser.delete).
    const removed = cache.invalidateUser(USER_1);
    expect(removed).toBeGreaterThanOrEqual(1);
    // User 2's entry must remain usable.
    const keyU2 = buildToolCacheKey({
      userId: USER_2,
      workspaceId: WORKSPACE_2,
      toolName: "fake-search",
      toolVersion: "1",
      args: { query: "weather", region: "us" },
    });
    expect(cache.get(keyU2)).toBeDefined();

    // Revoked user's next call cannot reuse the old value -> fresh upstream call.
    const afterRevoke = await runSearchTurn(a1, {
      query: "weather",
      region: "us",
    });
    expect(backend.calls).toBe(3);
    expect(afterRevoke.toolResult).toBe("search(weather/us)->upstream-call-3");
    expect(afterRevoke.toolResult).not.toBe(first.toolResult);

    // User 2 is unaffected by user 1's revocation.
    const u2AfterRevoke = await runSearchTurn(a2, {
      query: "weather",
      region: "us",
    });
    expect(backend.calls).toBe(3);
    expect(u2AfterRevoke.toolResult).toBe(u2First.toolResult);

    // Fixed clock past the short TTL -> expiry forces a real refresh.
    clock.advance(60_001);
    const afterTtl = await runSearchTurn(a1, {
      query: "weather",
      region: "us",
    });
    expect(backend.calls).toBe(4);
    expect(afterTtl.toolResult).toBe("search(weather/us)->upstream-call-4");
  });

  it("binds cache scope from handlerProps.invocation and shares one cache across AIbitat sessions", async () => {
    // The two aibitat instances above are stand-ins for two AgentHandler
    // sessions; they share `cache` but each resolves its own invocation scope.
    const r1 = await runSearchTurn(a1, { query: "alpha" });
    const r2 = await runSearchTurn(a2, { query: "alpha" });
    expect(r1.toolResult).toMatch(/upstream-call-\d+/);
    expect(r2.toolResult).toMatch(/upstream-call-\d+/);
    expect(r1.toolResult).not.toBe(r2.toolResult);
    expect(cache.size()).toBe(2);
  });
});

describe("cache safety: errors, timeouts, approval denials and side-effect tools", () => {
  let clock;
  let cache;

  beforeEach(() => {
    clock = manualClock();
    cache = new ToolResultCache({ ttlMs: 60_000, now: clock.now });
    delete process.env.AGENT_AUTO_APPROVED_SKILLS;
  });

  it("does not cache a throwing tool: the engine surfaces the error and re-executes", async () => {
    const aibitat = makeAibitat({
      userId: USER_1,
      workspaceId: WORKSPACE_1,
      cache,
    });
    const backend = { calls: 0 };
    aibitat.function({
      name: "fake-error-search",
      readOnly: true,
      toolVersion: "1",
      handler: async () => {
        backend.calls += 1;
        throw new Error("upstream search 500");
      },
    });

    const provider = makeScriptedProvider({ query: "boom" });
    const rename = provider.stream;
    provider.stream = jest.fn(async () => {
      const completion = await rename();
      // Only rename an actual tool call - the follow-up stream returns the
      // final text with no functionCall and must not be turned into one.
      if (completion.functionCall)
        completion.functionCall = {
          ...completion.functionCall,
          name: "fake-error-search",
        };
      return completion;
    });

    aibitat.providerInstance = provider;
    await expect(
      aibitat.handleAsyncExecution([], [], "@agent")
    ).rejects.toThrow("upstream search 500");

    // Second turn: the failed outcome must not have been cached.
    const provider2 = makeScriptedProvider({ query: "boom" });
    const rename2 = provider2.stream;
    provider2.stream = jest.fn(async () => {
      const completion = await rename2();
      if (completion.functionCall)
        completion.functionCall = {
          ...completion.functionCall,
          name: "fake-error-search",
        };
      return completion;
    });
    aibitat.providerInstance = provider2;
    await expect(
      aibitat.handleAsyncExecution([], [], "@agent")
    ).rejects.toThrow("upstream search 500");

    expect(backend.calls).toBe(2);
    expect(cache.size()).toBe(0);
  });

  it("does not cache a handler execution timeout", async () => {
    const aibitat = makeAibitat({
      userId: USER_1,
      workspaceId: WORKSPACE_1,
      cache,
    });
    const backend = { calls: 0 };
    aibitat.function({
      name: "fake-timeout-search",
      readOnly: true,
      toolVersion: "1",
      cacheExecutionTimeoutMs: 25,
      handler: async () => {
        backend.calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 80));
        return "late";
      },
    });

    for (let i = 0; i < 2; i += 1) {
      const provider = makeScriptedProvider({ query: "slow" });
      const rename = provider.stream;
      provider.stream = jest.fn(async () => {
        const completion = await rename();
        if (completion.functionCall)
          completion.functionCall = {
            ...completion.functionCall,
            name: "fake-timeout-search",
          };
        return completion;
      });
      aibitat.providerInstance = provider;
      await expect(
        aibitat.handleAsyncExecution([], [], "@agent")
      ).rejects.toBeInstanceOf(ToolResultTimeoutError);
    }
    expect(backend.calls).toBe(2);
    expect(cache.size()).toBe(0);
  });

  it("does not cache an approval denial coming through the real websocket approval gate", async () => {
    const socket = { send: jest.fn(), close: jest.fn() };
    const aibitat = makeAibitat({
      userId: USER_1,
      workspaceId: WORKSPACE_1,
      cache,
    });
    // Attach the REAL websocket plugin so requestToolApproval is the production
    // implementation (whitelist mocked to "not whitelisted").
    const wsPlugin = websocket.plugin.call(websocket, {
      socket,
      introspection: false,
      userId: USER_1,
    });
    aibitat.use(wsPlugin);

    const backend = { calls: 0 };
    aibitat.function({
      name: "fake-approval-search",
      readOnly: true,
      toolVersion: "1",
      super: aibitat,
      handler: async function ({ query }) {
        backend.calls += 1;
        const approval = await this.super.requestToolApproval({
          skillName: this.name,
          payload: { query },
        });
        if (!approval.approved) return approval.message;
        return `approved-result-${backend.calls}`;
      },
    });

    async function runDeniedTurn() {
      const provider = makeScriptedProvider({ query: "secret" });
      const rename = provider.stream;
      provider.stream = jest.fn(async () => {
        const completion = await rename();
        if (completion.functionCall)
          completion.functionCall = {
            ...completion.functionCall,
            name: "fake-approval-search",
          };
        return completion;
      });
      aibitat.providerInstance = provider;

      const toolResults = [];
      const onResult = ({ result }) => toolResults.push(result);
      aibitat.emitter.on("toolCallResult", onResult);

      // Only consider frames sent after this turn started (the mock accumulates
      // frames across the two turns).
      const callsBefore = socket.send.mock.calls.length;
      const runPromise = aibitat.handleAsyncExecution([], [], "@agent");

      // Wait for the approval card frame, then reject it exactly like the UI.
      await waitForFrame(socket.send, /"type":"toolApprovalRequest"/, {
        afterCallCount: callsBefore,
      });
      const frameCall = socket.send.mock.calls
        .slice(callsBefore)
        .find((call) => /"type":"toolApprovalRequest"/.test(String(call[0])));
      const frame = JSON.parse(frameCall[0]);
      expect(frame.type).toBe("toolApprovalRequest");
      expect(frame.skillName).toBe("fake-approval-search");
      socket.handleToolApproval(
        JSON.stringify({
          type: "toolApprovalResponse",
          requestId: frame.requestId,
          approved: false,
          message: "rejected",
        })
      );

      const finalResponse = await runPromise;
      aibitat.emitter.off("toolCallResult", onResult);
      return { finalResponse, deniedResult: toolResults[0] };
    }

    const first = await runDeniedTurn();
    expect(first.deniedResult).toMatch(/rejected by the user/);
    expect(backend.calls).toBe(1);

    // Second identical turn: the denial was not cached -> approval is asked
    // again and the real tool runs again.
    const second = await runDeniedTurn();
    expect(second.deniedResult).toBe(first.deniedResult);
    expect(backend.calls).toBe(2);
    expect(
      cache.keys().some((key) => key.includes("fake-approval-search"))
    ).toBe(false);
  }, 10000);

  it("never wraps or caches tools without readOnly:true, even with identical args", async () => {
    const aibitat = makeAibitat({
      userId: USER_1,
      workspaceId: WORKSPACE_1,
      cache,
    });
    const backend = { calls: 0 };
    const originalHandler = async function () {
      backend.calls += 1;
      return "file-moved";
    };
    const sideEffectConfig = {
      name: "filesystem-move-file",
      readOnly: false,
      handler: originalHandler,
    };
    aibitat.function(sideEffectConfig);
    expect(sideEffectConfig.handler).toBe(originalHandler); // untouched

    for (let i = 0; i < 2; i += 1) {
      const provider = makeScriptedProvider({
        source: "a.txt",
        destination: "b.txt",
      });
      const rename = provider.stream;
      provider.stream = jest.fn(async () => {
        const completion = await rename();
        if (completion.functionCall)
          completion.functionCall = {
            ...completion.functionCall,
            name: "filesystem-move-file",
          };
        return completion;
      });
      aibitat.providerInstance = provider;
      const results = [];
      const onResult = ({ result }) => results.push(result);
      aibitat.emitter.on("toolCallResult", onResult);
      await aibitat.handleAsyncExecution([], [], "@agent");
      aibitat.emitter.off("toolCallResult", onResult);
      expect(results[0]).toBe("file-moved");
    }
    expect(backend.calls).toBe(2);
    expect(cache.size()).toBe(0);
  });
});

describe("ToolResultCache primitives", () => {
  it("normalizes parameters order/JSON strings and embeds all key dimensions", () => {
    const clock = manualClock();
    const cache = new ToolResultCache({ now: clock.now });
    const base = {
      userId: 7,
      workspaceId: 8,
      toolName: "fake-search",
      toolVersion: "3",
    };
    const k1 = buildToolCacheKey({
      ...base,
      args: { a: 1, b: { c: 2, d: 3 } },
    });
    const k2 = buildToolCacheKey({
      ...base,
      args: JSON.stringify({ b: { d: 3, c: 2 }, a: 1 }),
    });
    expect(k1).toBe(k2);
    expect(k1).toContain("user=7");
    expect(k1).toContain("workspace=8");
    expect(k1).toContain("version=3");
    expect(k1).toContain('"b":{"c":2,"d":3}');
  });

  it("expires entries by the injected clock and supports scoped invalidation", () => {
    const clock = manualClock(1000);
    const cache = new ToolResultCache({ ttlMs: 1000, now: clock.now });
    const key1 = buildToolCacheKey({
      userId: 1,
      workspaceId: 10,
      toolName: "t",
      toolVersion: "1",
      args: { q: "a" },
    });
    const key2 = buildToolCacheKey({
      userId: 2,
      workspaceId: 20,
      toolName: "t",
      toolVersion: "1",
      args: { q: "a" },
    });
    cache.set(key1, "v1", {
      scope: { userId: 1, workspaceId: 10, toolName: "t", toolVersion: "1" },
    });
    cache.set(key2, "v2", {
      scope: { userId: 2, workspaceId: 20, toolName: "t", toolVersion: "1" },
    });

    expect(cache.get(key1)).toBe("v1");
    clock.advance(999);
    expect(cache.get(key1)).toBe("v1"); // 999ms < 1000ms TTL
    clock.advance(2); // 1001ms
    expect(cache.get(key1)).toBeUndefined(); // expired and removed

    // A fresh user-2 entry is removed by user-scoped revocation.
    clock.set(5000);
    cache.set(key2, "v2-refreshed", {
      ttlMs: 60_000,
      scope: { userId: 2, workspaceId: 20, toolName: "t", toolVersion: "1" },
    });
    expect(cache.invalidateUser(2)).toBe(1);
    expect(cache.get(key2)).toBeUndefined();

    // Workspace-scoped invalidation.
    const key3 = buildToolCacheKey({
      userId: 9,
      workspaceId: 77,
      toolName: "t",
      toolVersion: "1",
      args: { q: "b" },
    });
    cache.set(key3, "v3", {
      ttlMs: 60_000,
      scope: { userId: 9, workspaceId: 77, toolName: "t", toolVersion: "1" },
    });
    expect(cache.invalidateWorkspace(77)).toBe(1);
    expect(cache.get(key3)).toBeUndefined();
  });

  it("invalidates by tool and clears all", () => {
    const cache = new ToolResultCache({ now: manualClock().now });
    const key = buildToolCacheKey({
      userId: 1,
      workspaceId: 1,
      toolName: "web-browsing",
      toolVersion: "1",
      args: { q: "x" },
    });
    cache.set(key, "r", {
      scope: {
        userId: 1,
        workspaceId: 1,
        toolName: "web-browsing",
        toolVersion: "1",
      },
    });
    expect(cache.invalidateTool("web-browsing")).toBe(1);
    expect(cache.size()).toBe(0);

    cache.set("k", "v");
    expect(cache.invalidateAll()).toBe(1);
    expect(cache.size()).toBe(0);
  });

  it("coalesces concurrent identical computations into one producer call", async () => {
    const cache = new ToolResultCache({ now: manualClock().now });
    let producerCalls = 0;
    let resolveProducer;
    const producer = jest.fn(
      () =>
        new Promise((resolve) => {
          producerCalls += 1;
          resolveProducer = () => resolve("shared");
        })
    );
    const p1 = cache.coalesce("key", producer);
    const p2 = cache.coalesce("key", producer);
    await flushPromises();
    expect(producer).toHaveBeenCalledTimes(1);
    resolveProducer();
    await expect(Promise.all([p1, p2])).resolves.toEqual(["shared", "shared"]);
    expect(producerCalls).toBe(1);
  });

  it("replays citations captured from the producing call on a cross-session cache hit", async () => {
    const cache = new ToolResultCache({
      ttlMs: 60_000,
      now: manualClock().now,
    });
    const a1 = makeAibitat({ userId: USER_1, workspaceId: WORKSPACE_1, cache });
    const a2 = makeAibitat({ userId: USER_1, workspaceId: WORKSPACE_1, cache });
    let calls = 0;
    // One raw handler shared by two session-specific configs (mirrors two
    // AgentHandler sessions registering the same tool with one shared cache).
    const rawHandler = async function ({ query }) {
      calls += 1;
      this.super.addCitation({
        id: `cite-${query}`,
        title: "Source",
        text: "x",
      });
      return `result-${query}`;
    };
    const config1 = {
      name: "fake-citation-search",
      readOnly: true,
      toolVersion: "1",
      handler: rawHandler,
      super: a1,
    };
    const config2 = {
      name: "fake-citation-search",
      readOnly: true,
      toolVersion: "1",
      handler: rawHandler,
      super: a2,
    };
    wrapReadOnlyToolHandler(config1, a1);
    wrapReadOnlyToolHandler(config2, a2);

    const r1 = await config1.handler({ query: "docs" });
    expect(r1).toBe("result-docs");
    expect(calls).toBe(1);
    expect(a1._pendingCitations).toHaveLength(1);

    const r2 = await config2.handler({ query: "docs" });
    expect(r2).toBe("result-docs");
    expect(calls).toBe(1); // cache hit -> no upstream execution
    expect(a2._pendingCitations).toHaveLength(1); // citation replayed
    expect(a2._pendingCitations[0].id).toBe("cite-docs");
  });
});

/** Poll a jest mock for a call whose serialized first argument matches `pattern`. */
async function waitForFrame(
  mockFn,
  pattern,
  { afterCallCount = 0, timeoutMs = 2000 } = {}
) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const hit = mockFn.mock.calls
      .slice(afterCallCount)
      .some((call) => pattern.test(String(call[0])));
    if (hit) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for mock frame matching ${pattern}`);
}
