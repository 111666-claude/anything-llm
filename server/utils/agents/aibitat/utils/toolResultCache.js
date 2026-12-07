/**
 * Short-lived result cache for agent tools that are *explicitly* marked
 * read-only (`readOnly: true` on the registered function config).
 *
 * Why this exists
 * ---------------
 * AIBitat invokes a tool's `handler` every time the model emits a tool call.
 * When an agent repeats the same read-only external call (same user, same
 * workspace, same tool version, equivalent arguments) inside the cache TTL,
 * the upstream tool is not called again - the cached value is returned.
 *
 * Safety rules enforced here
 * --------------------------
 * 1. Only tool configs with `readOnly === true` are wrapped. Tools with side
 *    effects (writes, sends, moves, approvals-gated mutations, ...) are never
 *    cached because `wrapReadOnlyToolHandler` returns them untouched.
 * 2. The cache key is scoped by user + workspace + tool name + tool version
 *    plus a canonical (order-insensitive) serialization of the arguments, so
 *    results never leak across users/workspaces/tool versions.
 * 3. Only fulfilled, cacheable results are stored. Thrown errors, wrapper
 *    timeouts, and calls whose approval was denied/timed out are never cached
 *    (the approval gate marks the in-flight call through
 *    `createToolCallBypassMarker` / `markCurrentToolResultNonCacheable`).
 * 4. Revocation and configuration changes invalidate immediately through the
 *    scoped invalidation methods (`invalidateUser`, `invalidateWorkspace`,
 *    `invalidateTool`, `invalidateAll`). The same singleton is wired into the
 *    permission/settings mutation paths and the mid-session tool toggle.
 *
 * The cache is an in-process, bounded, TTL map. It is intentionally
 * dependency-free so the acceptance harness (`server/scripts/verify-tool-result-cache.js`)
 * can exercise the exact wrapper used by `AIbitat.function()` without booting
 * the whole server.
 *
 * @module utils/agents/aibitat/utils/toolResultCache
 */

const { AsyncLocalStorage } = require("async_hooks");

/**
 * Bump this when the on-disk key shape / value envelope changes incompatibly.
 * It is the cache-format component of every key and is separate from the
 * per-tool `toolVersion` so key evolution never collides with tool releases.
 */
const CACHE_KEY_FORMAT = "tool-result-cache-v1";

const DEFAULT_TTL_MS = 60_000; // 60s - deliberately short ("短期结果缓存")
const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_EXECUTION_TIMEOUT_MS = 0; // disabled unless opted in

const ENABLED_ENV = "AGENT_TOOL_CACHE_ENABLED";
const TTL_ENV = "AGENT_TOOL_CACHE_TTL_MS";
const MAX_ENTRIES_ENV = "AGENT_TOOL_CACHE_MAX_ENTRIES";
const EXECUTION_TIMEOUT_ENV = "AGENT_TOOL_CACHE_EXECUTION_TIMEOUT_MS";

/**
 * Sentinel wrapper returned by a tool handler to explicitly say "do not cache
 * this value even though the call succeeded". The wrapper unwraps it before
 * returning the inner value to the agent.
 */
class NonCacheableToolResult {
  /**
   * @param {*} value - The value the tool wants returned to the agent.
   */
  constructor(value) {
    this.value = value;
    this.__nonCacheableToolResult = true;
  }
}

/**
 * Wrap a tool result so the cache layer returns it verbatim without storing
 * it. Use this for successful-but-unstable outcomes (e.g. an approval denial
 * encoded as a normal string return by a read-only tool).
 * @param {*} value
 * @returns {NonCacheableToolResult}
 */
function skipToolResultCache(value) {
  return new NonCacheableToolResult(value);
}

function isNonCacheableToolResult(value) {
  return (
    value instanceof NonCacheableToolResult ||
    (value && value.__nonCacheableToolResult === true)
  );
}

/**
 * Envelope stored for a cached tool call. The handler's return value is the
 * cached payload; `citations` carries the small citation metadata the producing
 * call registered on its AIbitat (`addCitation`), which is replayed on a cache
 * hit so source cards still render. Large per-call payloads such as image
 * attachments are intentionally NOT captured - tools whose primary result is an
 * attachment (e.g. reading an image file) must not opt into this cache.
 */
class CachedToolOutcome {
  /**
   * @param {*} value - The raw handler return value.
   * @param {Array<object>} [citations] - Citations added during the producing call.
   */
  constructor(value, citations = []) {
    this.value = value;
    this.citations = citations;
    this.__cachedToolOutcome = true;
  }
}

function isCachedToolOutcome(value) {
  return (
    value instanceof CachedToolOutcome ||
    (value && value.__cachedToolOutcome === true)
  );
}

/**
 * Snapshot the citation buffer length so only citations produced by this
 * specific call are captured.
 * @param {object|null} aibitat
 * @returns {number}
 */
function citationBufferLength(aibitat) {
  return Array.isArray(aibitat?._pendingCitations)
    ? aibitat._pendingCitations.length
    : -1;
}

/**
 * Collect citations appended during one tool execution.
 * @param {object|null} aibitat
 * @param {number} startLength
 * @returns {Array<object>}
 */
function collectNewCitations(aibitat, startLength) {
  if (startLength < 0 || !Array.isArray(aibitat?._pendingCitations)) return [];
  return aibitat._pendingCitations.slice(startLength);
}

/**
 * Replay cached citations onto the current AIbitat instance on a cache hit.
 * @param {object|null} aibitat
 * @param {CachedToolOutcome} outcome
 */
function replayCachedCitations(aibitat, outcome) {
  for (const citation of outcome?.citations || []) {
    try {
      aibitat?.addCitation?.(citation);
    } catch {
      // Citation replay must never change the cached tool result.
    }
  }
}

/**
 * Error thrown when the optional handler execution timeout races the tool.
 * Timeouts are rejections and therefore never populate the cache.
 */
class ToolResultTimeoutError extends Error {
  /**
   * @param {string} toolName
   * @param {number} timeoutMs
   */
  constructor(toolName, timeoutMs) {
    super(
      `Tool "${toolName}" exceeded the ${timeoutMs}ms result cache execution timeout.`
    );
    this.name = "ToolResultTimeoutError";
    this.code = "TOOL_RESULT_TIMEOUT";
    this.toolName = toolName;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Per-tool-call cache context. The store is created by the cache wrapper for
 * every cached invocation and propagated through the whole async call chain
 * via AsyncLocalStorage, so the approval gate (which may settle from a socket
 * event outside the ALS continuation) can still flag the *captured* store.
 */
const toolCallContextStorage = new AsyncLocalStorage();

/**
 * Mark the tool call currently running in this async context as non-cacheable.
 * No-op when called outside a cached tool invocation (e.g. a side-effect tool
 * that is not wrapped).
 * @param {string} [reason]
 * @returns {boolean} Whether a live call context was marked.
 */
function markCurrentToolResultNonCacheable(reason = "explicit-skip") {
  const store = toolCallContextStorage.getStore();
  if (!store) return false;
  store.nonCacheable = true;
  store.reason = reason;
  return true;
}

/**
 * Capture the cache-call context at the moment an approval gate is invoked and
 * return a marker that can be called later (e.g. when the user rejects or the
 * approval times out, possibly from a socket callback with no ALS context).
 * The returned marker is a safe no-op for non-cached tools.
 * @param {string} [reasonPrefix]
 * @returns {(reason?: string) => boolean}
 */
function createToolCallBypassMarker(reasonPrefix = "tool-approval") {
  const store = toolCallContextStorage.getStore() || null;
  return function markCallNonCacheable(reason) {
    if (!store) return false;
    store.nonCacheable = true;
    store.reason = `${reasonPrefix}:${reason || "denied"}`;
    return true;
  };
}

/**
 * Coerce an id dimension (user/workspace/tool version) to a stable string.
 * `null`/`undefined`/empty become the literal `anon` so sessionless
 * invocations still get a deterministic, non-colliding scope.
 * @param {*} value
 * @returns {string}
 */
function normalizeScopeId(value) {
  if (value === null || value === undefined || value === "") return "anon";
  return String(value);
}

/**
 * Stable JSON serialization with object keys sorted recursively. Unlike
 * `JSON.stringify`, this is insensitive to key insertion order and to the
 * whitespace/quoting of a JSON-string argument the model may have emitted.
 *
 * `undefined` object members are omitted (they are equivalent to an absent
 * parameter); `undefined` array elements become `null` to preserve positions.
 * @param {*} value
 * @returns {string}
 */
function stableStringify(value) {
  return JSON.stringify(normalizeForCanonicalJson(value));
}

function normalizeForCanonicalJson(value) {
  if (value === undefined) return null;
  if (value === null) return null;
  if (typeof value === "bigint") return { __bigint__: value.toString() };
  if (typeof value === "function" || typeof value === "symbol") return null;
  if (value instanceof Date) return { __date__: value.toISOString() };
  if (Array.isArray(value))
    return value.map((item) => normalizeForCanonicalJson(item));
  if (typeof value === "object") {
    // Error instances and class instances with enumerable data are treated as
    // plain records; only own enumerable keys participate.
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const normalized = normalizeForCanonicalJson(value[key]);
      if (normalized === undefined) continue;
      out[key] = normalized;
    }
    return out;
  }
  return value;
}

/**
 * Normalize the `arguments` payload handed to a tool handler. Providers usually
 * pass a parsed object, but some paths/helpers pass the raw JSON string. Both
 * converge on the same canonical form; a non-JSON string is preserved as a
 * string value.
 * @param {*} args
 * @returns {*}
 */
function normalizeToolArguments(args) {
  if (args === null || args === undefined) return {};
  if (typeof args === "string") {
    const trimmed = args.trim();
    if (!trimmed) return {};
    try {
      return normalizeForCanonicalJson(JSON.parse(trimmed));
    } catch {
      return args;
    }
  }
  return normalizeForCanonicalJson(args);
}

/**
 * Build the cache key for one tool invocation.
 *
 * The key deliberately embeds all four required dimensions:
 *   1. user id        (`user=<id>`)
 *   2. workspace id   (`workspace=<id>`)
 *   3. tool version   (`version=<toolVersion>`; the tool name is embedded too
 *                      so distinct tools never share a version namespace)
 *   4. normalized params (`args=<canonical JSON>`)
 * plus the cache-format version prefix.
 *
 * @param {Object} params
 * @param {number|string|null} [params.userId]
 * @param {number|string|null} [params.workspaceId]
 * @param {string} params.toolName
 * @param {number|string} [params.toolVersion="1"]
 * @param {*} [params.args={}]
 * @returns {string}
 */
function buildToolCacheKey({
  userId = null,
  workspaceId = null,
  toolName,
  toolVersion = "1",
  args = {},
}) {
  const canonicalArgs = stableStringify(normalizeToolArguments(args));
  return [
    CACHE_KEY_FORMAT,
    `user=${normalizeScopeId(userId)}`,
    `workspace=${normalizeScopeId(workspaceId)}`,
    `tool=${normalizeScopeId(toolName)}`,
    `version=${normalizeScopeId(toolVersion)}`,
    `args=${canonicalArgs}`,
  ].join("|");
}

function readBoolEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || raw === "") return fallback;
  return ["1", "true", "yes", "on", "enabled"].includes(
    String(raw).trim().toLowerCase()
  );
}

function readIntEnv(name, fallback) {
  const raw = process.env[name];
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Bounded TTL cache with scoped invalidation and optional in-flight
 * coalescing. Clock and timers are injectable for deterministic tests.
 */
class ToolResultCache {
  /**
   * @param {Object} [options]
   * @param {boolean} [options.enabled] - Defaults to `AGENT_TOOL_CACHE_ENABLED` (on).
   * @param {number} [options.ttlMs] - Defaults to `AGENT_TOOL_CACHE_TTL_MS` or 60s.
   * @param {number} [options.maxEntries] - Defaults to `AGENT_TOOL_CACHE_MAX_ENTRIES` or 500.
   * @param {number} [options.executionTimeoutMs] - Optional handler race timeout (0 = off).
   * @param {() => number} [options.now] - Clock in epoch ms (inject a fixed/manual clock in tests).
   * @param {string} [options.name]
   */
  constructor(options = {}) {
    this.name = options.name || "tool-result-cache";
    this.enabled = options.enabled ?? readBoolEnv(ENABLED_ENV, true);
    this.ttlMs = options.ttlMs ?? readIntEnv(TTL_ENV, DEFAULT_TTL_MS);
    this.maxEntries =
      options.maxEntries ?? readIntEnv(MAX_ENTRIES_ENV, DEFAULT_MAX_ENTRIES);
    this.executionTimeoutMs =
      options.executionTimeoutMs ??
      readIntEnv(EXECUTION_TIMEOUT_ENV, DEFAULT_EXECUTION_TIMEOUT_MS);
    this.now =
      typeof options.now === "function" ? options.now : () => Date.now();

    /** @type {Map<string, {value:*, expiresAt:number, createdAt:number, scope:object|null, hits:number}>} */
    this._entries = new Map();
    /** @type {Map<string, Promise<*>>} */
    this._inflight = new Map();

    this.stats = {
      hits: 0,
      misses: 0,
      writes: 0,
      evictions: 0,
      invalidations: 0,
      coalesced: 0,
    };
  }

  /**
   * @param {string} key
   * @returns {*} The cached value, or `undefined` on a miss/expiry.
   */
  get(key) {
    const entry = this._entries.get(key);
    if (!entry) {
      this.stats.misses += 1;
      return undefined;
    }
    if (this.now() >= entry.expiresAt) {
      this._entries.delete(key);
      this.stats.misses += 1;
      return undefined;
    }
    entry.hits += 1;
    this.stats.hits += 1;
    return entry.value;
  }

  /**
   * Store a successful result. Refreshes TTL and enforces the entry cap by
   * evicting the oldest entries (expired first, then insertion order).
   * @param {string} key
   * @param {*} value
   * @param {Object} [options]
   * @param {number} [options.ttlMs]
   * @param {object|null} [options.scope] - Scope metadata for scoped invalidation.
   */
  set(key, value, { ttlMs = this.ttlMs, scope = null } = {}) {
    if (!this.enabled) return;
    const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : this.ttlMs;

    if (this._entries.has(key)) this._entries.delete(key);
    this._purgeExpired();
    while (this._entries.size >= this.maxEntries) {
      const oldestKey = this._entries.keys().next().value;
      this._entries.delete(oldestKey);
      this.stats.evictions += 1;
    }

    const ts = this.now();
    this._entries.set(key, {
      value,
      createdAt: ts,
      expiresAt: ts + ttl,
      scope,
      hits: 0,
    });
    this.stats.writes += 1;
  }

  /**
   * @param {string} key
   * @returns {boolean}
   */
  delete(key) {
    return this._entries.delete(key);
  }

  /**
   * Run `producer` once per key while an identical computation is in flight;
   * concurrent callers share the same promise and therefore the same upstream
   * tool invocation. The producer owns cache write decisions.
   * @param {string} key
   * @param {() => Promise<*>} producer
   * @returns {Promise<*>}
   */
  coalesce(key, producer) {
    const existing = this._inflight.get(key);
    if (existing) {
      this.stats.coalesced += 1;
      return existing;
    }
    const promise = Promise.resolve()
      .then(producer)
      .finally(() => {
        if (this._inflight.get(key) === promise) this._inflight.delete(key);
      });
    this._inflight.set(key, promise);
    return promise;
  }

  /**
   * Remove every entry whose scope matches `predicate(scope, key)`.
   * @param {(scope: object|null, key: string) => boolean} predicate
   * @returns {number} Number of entries removed.
   */
  invalidate(predicate) {
    let removed = 0;
    for (const [key, entry] of this._entries) {
      let match = false;
      try {
        match = !!predicate(entry.scope || null, key);
      } catch {
        match = false;
      }
      if (match) {
        this._entries.delete(key);
        removed += 1;
      }
    }
    this.stats.invalidations += removed;
    return removed;
  }

  /** Invalidate all cached results for one user (permission revocation/suspension/deletion). */
  invalidateUser(userId) {
    const id = normalizeScopeId(userId);
    return this.invalidate(
      (scope) => scope && normalizeScopeId(scope.userId) === id
    );
  }

  /** Invalidate all cached results for one workspace (access removal/workspace deletion/config). */
  invalidateWorkspace(workspaceId) {
    const id = normalizeScopeId(workspaceId);
    return this.invalidate(
      (scope) => scope && normalizeScopeId(scope.workspaceId) === id
    );
  }

  /**
   * Invalidate one tool (and optionally one version) across all users and
   * workspaces - used when the tool's configuration/handler changes or the
   * tool is toggled off mid-session.
   */
  invalidateTool(toolName, toolVersion = null) {
    const name = normalizeScopeId(toolName);
    const version =
      toolVersion === null || toolVersion === undefined
        ? null
        : normalizeScopeId(toolVersion);
    return this.invalidate((scope) => {
      if (!scope || normalizeScopeId(scope.toolName) !== name) return false;
      if (version === null) return true;
      return normalizeScopeId(scope.toolVersion) === version;
    });
  }

  /** Invalidate entries matching every provided scope dimension. */
  invalidateScope({ userId, workspaceId, toolName, toolVersion = null } = {}) {
    return this.invalidate((scope) => {
      if (!scope) return false;
      if (
        userId !== undefined &&
        userId !== null &&
        normalizeScopeId(scope.userId) !== normalizeScopeId(userId)
      )
        return false;
      if (
        workspaceId !== undefined &&
        workspaceId !== null &&
        normalizeScopeId(scope.workspaceId) !== normalizeScopeId(workspaceId)
      )
        return false;
      if (
        toolName !== undefined &&
        toolName !== null &&
        normalizeScopeId(scope.toolName) !== normalizeScopeId(toolName)
      )
        return false;
      if (
        toolVersion !== null &&
        toolVersion !== undefined &&
        normalizeScopeId(scope.toolVersion) !== normalizeScopeId(toolVersion)
      )
        return false;
      return true;
    });
  }

  /** Invalidate the whole cache (global agent-skill/settings change). */
  invalidateAll() {
    const count = this._entries.size;
    this._entries.clear();
    this.stats.invalidations += count;
    return count;
  }

  /** @returns {number} Number of live (non-expired) entries. */
  size() {
    this._purgeExpired();
    return this._entries.size;
  }

  /** @returns {string[]} Cache keys (expired entries purged first). */
  keys() {
    this._purgeExpired();
    return [...this._entries.keys()];
  }

  /** Test/debug view of entries with their scope and expiry. */
  snapshot() {
    this._purgeExpired();
    return [...this._entries.entries()].map(([key, entry]) => ({
      key,
      value: entry.value,
      scope: entry.scope,
      expiresAt: entry.expiresAt,
      hits: entry.hits,
    }));
  }

  _purgeExpired() {
    for (const [key, entry] of this._entries) {
      if (this.now() >= entry.expiresAt) this._entries.delete(key);
    }
  }
}

let defaultCache = null;

/**
 * Process-wide singleton shared by every AgentHandler/AIbitat instance.
 * Short TTL + user/workspace scoping keeps cross-session reuse safe.
 * @returns {ToolResultCache}
 */
function getDefaultToolResultCache() {
  if (!defaultCache) defaultCache = new ToolResultCache();
  return defaultCache;
}

/**
 * Replace the singleton (tests / isolated runtimes). Pass `null` to reset to
 * lazy creation on the next {@link getDefaultToolResultCache} call.
 * @param {ToolResultCache|null} cache
 */
function setDefaultToolResultCache(cache) {
  defaultCache = cache;
}

/**
 * Resolve the user/workspace scope for a registered tool call from the live
 * AIbitat handler props. Falls back to the config's `super` reference, which
 * every built-in/imported/MCP plugin sets to its AIbitat instance.
 * @param {object} functionConfig
 * @param {object|null} aibitat
 * @returns {{userId: number|string|null, workspaceId: number|string|null}}
 */
function resolveToolCallScope(functionConfig, aibitat) {
  const invocation =
    aibitat?.handlerProps?.invocation ||
    functionConfig?.super?.handlerProps?.invocation ||
    null;
  return {
    userId: invocation?.user_id ?? invocation?.userId ?? null,
    workspaceId:
      invocation?.workspace_id ??
      invocation?.workspace?.id ??
      invocation?.workspaceId ??
      null,
  };
}

function withHandlerTimeout(promise, timeoutMs, toolName) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    // Keep the timer referenced: the deadline must actually fire even in
    // short-lived runtimes (CLI harnesses, unit tests) that have no other
    // event-loop handles. It is cleared as soon as the race settles below.
    timer = setTimeout(
      () => reject(new ToolResultTimeoutError(toolName, timeoutMs)),
      timeoutMs
    );
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

const TOOL_CACHE_WRAPPED = Symbol("toolResultCacheWrapped");

/**
 * Wrap a registered tool config's `handler` with the read-only result cache.
 *
 * This is the single chokepoint called from `AIbitat.function()`, so the
 * streaming and non-streaming execution paths (and any direct handler use)
 * are covered. The original config object is mutated in place and its handler
 * is replaced, preserving `this` binding semantics for plugin methods that
 * live on the same config (`this.search`, `this.super`, `this.caller`, ...).
 *
 * Tools without `readOnly: true` are returned completely untouched - there is
 * no caching path for tools with side effects.
 *
 * @param {object} functionConfig - The config passed to `aibitat.function()`.
 * @param {object|null} [aibitat] - The owning AIbitat instance.
 * @returns {object} The same functionConfig (possibly with a wrapped handler).
 */
function wrapReadOnlyToolHandler(functionConfig, aibitat = null) {
  if (!functionConfig || typeof functionConfig !== "object")
    return functionConfig;
  if (functionConfig[TOOL_CACHE_WRAPPED]) return functionConfig;

  // Hard gate: only tools explicitly marked read-only are cacheable.
  if (functionConfig.readOnly !== true) return functionConfig;
  if (typeof functionConfig.handler !== "function") return functionConfig;

  const cache = aibitat?.toolResultCache || getDefaultToolResultCache();
  if (!cache || cache.enabled === false) return functionConfig;
  if (aibitat?.toolCacheEnabled === false) return functionConfig;

  const ttlMs =
    Number.isFinite(functionConfig.cacheTtlMs) && functionConfig.cacheTtlMs > 0
      ? functionConfig.cacheTtlMs
      : cache.ttlMs;
  if (!ttlMs || ttlMs <= 0) return functionConfig;

  const executionTimeoutMs =
    Number.isFinite(functionConfig.cacheExecutionTimeoutMs) &&
    functionConfig.cacheExecutionTimeoutMs > 0
      ? functionConfig.cacheExecutionTimeoutMs
      : cache.executionTimeoutMs || 0;

  const originalHandler = functionConfig.handler;
  const toolName = String(functionConfig.name || "unnamed-tool");
  const toolVersion = String(
    functionConfig.toolVersion ?? functionConfig.version ?? "1"
  );
  const log = aibitat?.handlerProps?.log || null;

  functionConfig.handler = function cachedReadOnlyToolHandler(args) {
    const scope = resolveToolCallScope(functionConfig, aibitat);
    const key = buildToolCacheKey({ ...scope, toolName, toolVersion, args });

    const cached = cache.get(key);
    if (cached !== undefined) {
      if (isCachedToolOutcome(cached)) replayCachedCitations(aibitat, cached);
      log?.(
        `[tool-cache] HIT ${toolName}@${toolVersion} user=${normalizeScopeId(scope.userId)} workspace=${normalizeScopeId(scope.workspaceId)}`
      );
      return Promise.resolve(
        isCachedToolOutcome(cached) ? cached.value : cached
      );
    }

    return cache.coalesce(key, () =>
      toolCallContextStorage.run(
        { nonCacheable: false, reason: null },
        async () => {
          // Capture the citation buffer before the tool runs so only this
          // call's citations are attached to the cached outcome.
          const citationStart = citationBufferLength(aibitat);
          try {
            const invocation = Promise.resolve().then(() =>
              originalHandler.call(functionConfig, args)
            );
            const result =
              executionTimeoutMs > 0
                ? await withHandlerTimeout(
                    invocation,
                    executionTimeoutMs,
                    toolName
                  )
                : await invocation;

            // Tool explicitly declined caching for this outcome.
            if (isNonCacheableToolResult(result)) {
              return result.value;
            }

            // The approval gate (user rejection, approval timeout, session
            // abort) flagged this call through the captured ALS store.
            const callContext = toolCallContextStorage.getStore();
            if (callContext?.nonCacheable) {
              log?.(
                `[tool-cache] SKIP (${callContext.reason}) ${toolName}@${toolVersion} - result not cached`
              );
              return result;
            }

            // Per-tool predicate for outcome-specific cache decisions.
            if (
              typeof functionConfig.shouldCacheResult === "function" &&
              !functionConfig.shouldCacheResult(result, { args, key, ...scope })
            ) {
              return result;
            }

            const citations = collectNewCitations(aibitat, citationStart);
            cache.set(key, new CachedToolOutcome(result, citations), {
              ttlMs,
              scope: {
                userId: scope.userId,
                workspaceId: scope.workspaceId,
                toolName,
                toolVersion,
              },
            });
            log?.(
              `[tool-cache] MISS->SET ${toolName}@${toolVersion} user=${normalizeScopeId(scope.userId)} workspace=${normalizeScopeId(scope.workspaceId)} ttl=${ttlMs}ms citations=${citations.length}`
            );
            return result;
          } catch (error) {
            // Errors and timeouts propagate to the engine exactly as before
            // and are never written to the cache.
            log?.(
              `[tool-cache] MISS->ERROR ${toolName}@${toolVersion}: ${error?.message || error} - not cached`
            );
            throw error;
          }
        }
      )
    );
  };

  try {
    Object.defineProperty(functionConfig, TOOL_CACHE_WRAPPED, {
      value: true,
      enumerable: false,
      configurable: true,
    });
  } catch {
    // Symbol marker is best-effort; the wrapper closure is idempotent per
    // config object because registration creates a fresh config per plugin.
  }
  return functionConfig;
}

module.exports = {
  // Core cache
  ToolResultCache,
  getDefaultToolResultCache,
  setDefaultToolResultCache,
  // Key / normalization
  buildToolCacheKey,
  normalizeToolArguments,
  stableStringify,
  normalizeScopeId,
  // Wrapper
  wrapReadOnlyToolHandler,
  // Non-cacheable signaling
  NonCacheableToolResult,
  skipToolResultCache,
  isNonCacheableToolResult,
  CachedToolOutcome,
  isCachedToolOutcome,
  ToolResultTimeoutError,
  markCurrentToolResultNonCacheable,
  createToolCallBypassMarker,
  // Constants (useful for tests and wiring)
  CACHE_KEY_FORMAT,
  DEFAULT_TTL_MS,
  DEFAULT_MAX_ENTRIES,
  ENABLED_ENV,
  TTL_ENV,
};
