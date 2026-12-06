const prisma = require("../utils/prisma");

/**
 * @typedef {Object} Memory
 * @property {number} id
 * @property {number|null} userId
 * @property {number|null} workspaceId
 * @property {"workspace"|"global"} scope
 * @property {string} content
 * @property {Date|null} lastUsedAt
 * @property {Date|null} expiresAt
 * @property {number|null} retentionDays
 * @property {Date} createdAt
 * @property {Date} updatedAt
 */

const DAY_MS = 24 * 60 * 60 * 1000;

// Retention (in days) applied to AUTO-EXTRACTED memories when no explicit
// `memory_retention_days` setting / MEMORY_RETENTION_DAYS env is configured.
// 90 days keeps auto-extracted facts from living in context forever while
// giving them a useful lifetime. Manual memories are always indefinite
// (expiresAt = null) unless the caller opts into a retention period.
const DEFAULT_AUTO_RETENTION_DAYS = 90;

// Sanity ceiling for user-supplied retention/extension lengths (~10 years).
const MAX_RETENTION_DAYS = 3650;

// Background cleanup batching. The sweep loops batches until no expired rows
// remain, so a large backlog is removed across runs without one giant query.
const CLEANUP_BATCH_SIZE = 200;
const CLEANUP_MAX_BATCHES = 100;
const CLEANUP_DELETE_ATTEMPTS = 3;

/**
 * Injectable clock. Production uses the wall clock; tests and the frozen-clock
 * acceptance verification replace it with a fixed function via
 * `Memory.setClock`. Every time-derived predicate and timestamp in this module
 * goes through `Memory.now()` so a single freeze controls the whole lifecycle.
 * @type {() => Date}
 */
let clock = () => new Date();

function toInt(v) {
  const n = Number(v);
  if (!Number.isInteger(n))
    throw new Error(`Expected integer, got ${JSON.stringify(v)}`);
  return n;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const Memory = {
  GLOBAL_LIMIT: 5,
  WORKSPACE_LIMIT: 20,
  MAX_INJECTED_WORKSPACE_LIMIT: 5,
  VALID_SCOPES: ["workspace", "global"],
  DEFAULT_AUTO_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  CLEANUP_BATCH_SIZE,

  validations: {
    id: (v) => toInt(v),
    userId: (v = null) => (v === null || v === undefined ? null : toInt(v)),
    workspaceId: (v = null) =>
      v === null || v === undefined ? null : toInt(v),
    scope: (v = "workspace") => {
      if (!Memory.VALID_SCOPES.includes(v))
        throw new Error(`Invalid scope: ${JSON.stringify(v)}`);
      return v;
    },
    content: (v) => {
      if (typeof v !== "string" || v.trim().length === 0)
        throw new Error("Content must be a non-empty string");
      return v;
    },
    /**
     * Validate a retention length in days.
     * @param {number|string|null|undefined} v
     * @returns {number|null} positive integer days, or null for "no retention"
     *   (null/undefined/empty/0).
     */
    retentionDays: (v) => {
      if (v === null || v === undefined || v === "") return null;
      const days = Number(v);
      if (!Number.isInteger(days) || days < 0)
        throw new Error("Retention days must be a non-negative integer");
      if (days === 0) return null;
      if (days > Memory.MAX_RETENTION_DAYS)
        throw new Error(
          `Retention days cannot exceed ${Memory.MAX_RETENTION_DAYS}`
        );
      return days;
    },
    /**
     * Validate an explicit expiry deadline (Date or ISO-ish string).
     * @param {Date|string|null|undefined} v
     * @returns {Date|null}
     */
    expiresAt: (v) => {
      if (v === null || v === undefined || v === "") return null;
      const date = v instanceof Date ? v : new Date(v);
      if (Number.isNaN(date.getTime()))
        throw new Error(`Invalid expiresAt: ${JSON.stringify(v)}`);
      return date;
    },
  },

  /**
   * Replace the time source used by all retention logic. Pass `null` to
   * restore the wall clock.
   * @param {(() => Date)|null} fn
   */
  setClock: function (fn) {
    clock = typeof fn === "function" ? fn : () => new Date();
  },

  /** Current time from the active clock (frozen in tests). @returns {Date} */
  now: function () {
    return clock();
  },

  /**
   * A memory is expired when it carries a deadline and that deadline has
   * passed. The boundary is inclusive: `expiresAt <= now` is expired, so a
   * memory expiring exactly at the frozen instant is already out of context.
   * Rows with `expiresAt = null` (manual, extended, migrated legacy) never
   * expire.
   * @param {{expiresAt?: Date|string|null}|null|undefined} memory
   * @param {Date} [referenceNow]
   * @returns {boolean}
   */
  isExpired: function (memory, referenceNow = clock()) {
    if (!memory?.expiresAt) return false;
    const expires =
      memory.expiresAt instanceof Date
        ? memory.expiresAt
        : new Date(memory.expiresAt);
    if (Number.isNaN(expires.getTime())) return false;
    return expires.getTime() <= referenceNow.getTime();
  },

  /** @returns {boolean} true when the memory is currently injectable/usable. */
  isActive: function (memory, referenceNow = clock()) {
    return !Memory.isExpired(memory, referenceNow);
  },

  /**
   * Prisma where fragment selecting memories that are visible at `now`:
   * indefinite rows plus rows whose deadline is strictly in the future.
   * @param {"active"|"expired"|"all"} [status]
   * @param {Date} [referenceNow]
   * @returns {object} Prisma expiry filter fragment
   */
  expiryWhere: function (status = "active", referenceNow = clock()) {
    if (status === "all") return {};
    if (status === "expired")
      return { expiresAt: { not: null, lte: referenceNow } };
    return {
      OR: [{ expiresAt: null }, { expiresAt: { gt: referenceNow } }],
    };
  },

  /**
   * Add the derived `expired`/`status` fields to a memory row for the
   * management list. The stored row is not mutated.
   * @param {object} memory
   * @param {Date} [referenceNow]
   */
  serialize: function (memory, referenceNow = clock()) {
    if (!memory) return memory;
    const expired = Memory.isExpired(memory, referenceNow);
    return { ...memory, expired, status: expired ? "expired" : "active" };
  },

  /**
   * Resolve an expiry deadline from either an explicit `expiresAt` or a
   * retention length. Explicit expiry wins; otherwise `retentionDays` is added
   * to the reference time; neither yields `null` (indefinite).
   * @param {{retentionDays?: number|string|null, expiresAt?: Date|string|null}} params
   * @param {Date} [referenceNow]
   * @returns {Date|null}
   */
  resolveExpiresAt: function (
    { retentionDays = null, expiresAt = null } = {},
    referenceNow = clock()
  ) {
    const explicit = Memory.validations.expiresAt(expiresAt);
    if (explicit) return explicit;
    const days = Memory.validations.retentionDays(retentionDays);
    if (!days) return null;
    return new Date(referenceNow.getTime() + days * DAY_MS);
  },

  /**
   * List a user's workspace-scoped memories, newest first.
   * By default only ACTIVE (non-expired) memories are returned so retrieval
   * injection and extraction context never see expired rows. Pass
   * `{ status: "all" }` for the management list (rows carry an `expired`
   * flag via {@link Memory.serialize}) or `{ status: "expired" }` to inspect
   * the pending-cleanup set.
   * @param {number|null} userId
   * @param {number} workspaceId
   * @param {{status?: "active"|"expired"|"all", now?: Date}} [options]
   * @returns {Promise<Memory[]>}
   */
  forUserWorkspace: async function (userId, workspaceId, options = {}) {
    try {
      const { status = "active", now = clock() } = options;
      const memories = await prisma.memories.findMany({
        where: {
          userId: this.validations.userId(userId),
          workspaceId: this.validations.id(workspaceId),
          scope: "workspace",
          ...this.expiryWhere(status, now),
        },
        orderBy: { createdAt: "desc" },
      });
      return memories;
    } catch (error) {
      console.error(error.message);
      return [];
    }
  },

  /**
   * List a user's global-scoped memories, newest first. Same active-by-default
   * expiry semantics as {@link Memory.forUserWorkspace}.
   * @param {number|null} userId
   * @param {{status?: "active"|"expired"|"all", now?: Date}} [options]
   * @returns {Promise<Memory[]>}
   */
  globalForUser: async function (userId, options = {}) {
    try {
      const { status = "active", now = clock() } = options;
      const memories = await prisma.memories.findMany({
        where: {
          userId: this.validations.userId(userId),
          scope: "global",
          ...this.expiryWhere(status, now),
        },
        orderBy: { createdAt: "desc" },
      });
      return memories;
    } catch (error) {
      console.error(error.message);
      return [];
    }
  },

  /**
   * Create a memory, enforcing per-scope limits (global: 5, workspace: 20).
   * Manual creates default to indefinite retention; pass `retentionDays` or
   * `expiresAt` to give the memory an optional lifetime.
   * @param {Object} params
   * @param {number|null} params.userId
   * @param {number|null} [params.workspaceId]
   * @param {"workspace"|"global"} [params.scope]
   * @param {string} params.content
   * @param {number|string|null} [params.retentionDays]
   * @param {Date|string|null} [params.expiresAt]
   * @returns {Promise<{memory: Memory|null, message: string|null}>}
   */
  create: async function ({
    userId,
    workspaceId = null,
    scope = "workspace",
    content,
    retentionDays = null,
    expiresAt = null,
  }) {
    try {
      const validScope = this.validations.scope(scope);
      const count = await this.countForScope(userId, workspaceId, validScope);
      const limit =
        validScope === "global" ? this.GLOBAL_LIMIT : this.WORKSPACE_LIMIT;
      if (count >= limit)
        return {
          memory: null,
          message: `Maximum ${validScope} memory limit (${limit}) reached.`,
        };

      const referenceNow = clock();
      const retentionDaysValue = this.validations.retentionDays(retentionDays);
      const resolvedExpiresAt = this.resolveExpiresAt(
        { retentionDays: retentionDaysValue, expiresAt },
        referenceNow
      );

      const memory = await prisma.memories.create({
        data: {
          userId: this.validations.userId(userId),
          workspaceId: this.validations.workspaceId(workspaceId),
          scope: validScope,
          content: this.validations.content(content),
          expiresAt: resolvedExpiresAt,
          retentionDays: retentionDaysValue,
        },
      });
      return { memory, message: null };
    } catch (error) {
      console.error(error.message);
      return { memory: null, message: error.message };
    }
  },

  /**
   * Update an existing memory's content. Retention fields are intentionally
   * not changed here — use {@link Memory.extendRetention} for lifetime changes.
   * @param {number} id
   * @param {{content: string}} fields
   * @returns {Promise<{memory: Memory|null, message: string|null}>}
   */
  update: async function (id, { content }) {
    try {
      const memory = await prisma.memories.update({
        where: { id: this.validations.id(id) },
        data: {
          content: this.validations.content(content),
          updatedAt: clock(),
        },
      });
      return { memory, message: null };
    } catch (error) {
      console.error(error.message);
      return { memory: null, message: error.message };
    }
  },

  /**
   * Delete a memory by id.
   * @param {number} id
   * @returns {Promise<boolean>} true on success, false on error
   */
  delete: async function (id) {
    try {
      await prisma.memories.delete({
        where: { id: this.validations.id(id) },
      });
      return true;
    } catch (error) {
      console.error(error.message);
      return false;
    }
  },

  /**
   * Extend (or permanently retain) a single memory.
   *
   * - `{ days: N }` pushes the deadline N days out from the later of the
   *   current deadline (if still in the future) and now — extending an
   *   already-expired row therefore starts from now.
   * - `{ permanent: true }` or `{ days: null }` clears the deadline so the
   *   memory is kept indefinitely ("manual retain").
   *
   * Ownership is enforced by the calling endpoint middleware; this method
   * only operates on the row id.
   * @param {number} id
   * @param {{days?: number|string|null, permanent?: boolean, now?: Date}} [options]
   * @returns {Promise<{memory: Memory|null, message: string|null}>}
   */
  extendRetention: async function (
    id,
    { days = null, permanent = false, now = clock() } = {}
  ) {
    try {
      const memoryId = this.validations.id(id);
      const existing = await prisma.memories.findUnique({
        where: { id: memoryId },
      });
      if (!existing) return { memory: null, message: "Memory not found." };

      let data;
      if (
        permanent === true ||
        days === null ||
        days === undefined ||
        days === ""
      ) {
        data = { expiresAt: null, retentionDays: null, updatedAt: now };
      } else {
        const extraDays = this.validations.retentionDays(days);
        if (extraDays === null) {
          data = { expiresAt: null, retentionDays: null, updatedAt: now };
        } else {
          const currentExpiry = existing.expiresAt
            ? new Date(existing.expiresAt).getTime()
            : null;
          const base =
            currentExpiry !== null && currentExpiry > now.getTime()
              ? new Date(currentExpiry)
              : now;
          data = {
            expiresAt: new Date(base.getTime() + extraDays * DAY_MS),
            retentionDays: extraDays,
            updatedAt: now,
          };
        }
      }

      const memory = await prisma.memories.update({
        where: { id: memoryId },
        data,
      });
      return { memory, message: null };
    } catch (error) {
      console.error(error.message);
      return { memory: null, message: error.message };
    }
  },

  /**
   * Promote a workspace-scoped memory to global scope.
   * Enforces the global limit and clears its workspaceId. Retention fields
   * travel with the row: an expired/near-expiry promoted memory keeps its
   * deadline (the cleanup sweep and context filters apply identically to
   * global rows). Use {@link Memory.extendRetention} after promotion to make
   * the promoted memory permanent if desired.
   * @param {number} id
   * @returns {Promise<{memory: Memory|null, message: string|null}>}
   */
  promoteToGlobal: async function (id) {
    try {
      const existing = await prisma.memories.findUnique({
        where: { id: this.validations.id(id) },
      });
      if (!existing) return { memory: null, message: "Memory not found." };
      if (existing.scope === "global")
        return { memory: existing, message: "Memory is already global." };

      const globalCount = await this.countForScope(
        existing.userId,
        null,
        "global"
      );
      if (globalCount >= this.GLOBAL_LIMIT)
        return {
          memory: null,
          message: `Maximum global memory limit (${this.GLOBAL_LIMIT}) reached.`,
        };

      const memory = await prisma.memories.update({
        where: { id: this.validations.id(id) },
        data: {
          scope: "global",
          workspaceId: null,
          updatedAt: clock(),
        },
      });
      return { memory, message: null };
    } catch (error) {
      console.error(error.message);
      return { memory: null, message: error.message };
    }
  },

  /**
   * Demote a global memory to workspace scope, assigning it to the target workspace.
   * Enforces the per-workspace limit. Retention fields are preserved.
   * @param {number} id
   * @param {number} workspaceId
   * @returns {Promise<{memory: Memory|null, message: string|null}>}
   */
  demoteToWorkspace: async function (id, workspaceId) {
    try {
      const existing = await prisma.memories.findUnique({
        where: { id: this.validations.id(id) },
      });
      if (!existing) return { memory: null, message: "Memory not found." };
      if (existing.scope === "workspace")
        return {
          memory: existing,
          message: "Memory is already workspace-scoped.",
        };

      const wsCount = await this.countForScope(
        existing.userId,
        workspaceId,
        "workspace"
      );
      if (wsCount >= this.WORKSPACE_LIMIT)
        return {
          memory: null,
          message: `Maximum workspace memory limit (${this.WORKSPACE_LIMIT}) reached.`,
        };

      const memory = await prisma.memories.update({
        where: { id: this.validations.id(id) },
        data: {
          scope: "workspace",
          workspaceId: this.validations.id(workspaceId),
          updatedAt: clock(),
        },
      });
      return { memory, message: null };
    } catch (error) {
      console.error(error.message);
      return { memory: null, message: error.message };
    }
  },

  /**
   * Stamp a set of memories as just-used (for recency tracking / reranking).
   * @param {number[]} [ids]
   * @returns {Promise<void>}
   */
  updateLastUsed: async function (ids = []) {
    if (!Array.isArray(ids) || ids.length === 0) return;
    try {
      await prisma.memories.updateMany({
        where: { id: { in: ids.map(this.validations.id) } },
        data: { lastUsedAt: clock() },
      });
    } catch (error) {
      console.error(error.message);
    }
  },

  /**
   * Count a user's memories in a given scope. For "workspace" scope the
   * workspaceId is required. By default only ACTIVE memories are counted so
   * expired rows awaiting cleanup do not consume the user's quota; pass
   * `{ status: "all" }` for a raw total.
   * @param {number|null} userId
   * @param {number|null} workspaceId
   * @param {"workspace"|"global"} scope
   * @param {{status?: "active"|"expired"|"all", now?: Date}} [options]
   * @returns {Promise<number>}
   */
  countForScope: async function (userId, workspaceId, scope, options = {}) {
    try {
      const { status = "active", now = clock() } = options;
      const where = {
        userId: this.validations.userId(userId),
        scope: this.validations.scope(scope),
        ...this.expiryWhere(status, now),
      };
      if (scope === "workspace")
        where.workspaceId = this.validations.workspaceId(workspaceId);
      return await prisma.memories.count({ where });
    } catch (error) {
      console.error(error.message);
      return 0;
    }
  },

  /**
   * Replace all of a user's workspace-scoped memories for a workspace with the given set.
   * Runs in a transaction so a failure mid-write does not leave a partial state.
   * Caps the input at this.WORKSPACE_LIMIT. Replacement rows are created with
   * indefinite retention (they represent an explicit full reset/sync).
   * @param {number|null} userId
   * @param {number} workspaceId
   * @param {string[]} memories - memory contents to insert
   * @returns {Promise<boolean>}
   */
  replaceWorkspaceMemories: async function (userId, workspaceId, memories) {
    try {
      const safeMemories = Array.isArray(memories)
        ? memories.filter((m) => typeof m === "string" && m.trim().length > 0)
        : [];

      await prisma.$transaction(async (tx) => {
        await tx.memories.deleteMany({
          where: {
            userId: this.validations.userId(userId),
            workspaceId: this.validations.id(workspaceId),
            scope: "workspace",
          },
        });

        for (const content of safeMemories.slice(0, this.WORKSPACE_LIMIT)) {
          await tx.memories.create({
            data: {
              userId: this.validations.userId(userId),
              workspaceId: this.validations.id(workspaceId),
              scope: "workspace",
              content,
            },
          });
        }
      });
      return true;
    } catch (error) {
      console.error(error.message);
      return false;
    }
  },

  /**
   * Delete expired memories in id batches.
   *
   * This is the retryable background cleanup primitive. It is deliberately
   * time-driven and has NO user/workspace/scope parameter: the sweep removes
   * every row whose `expires_at <= now`, across all users and both scopes.
   * In particular it can never delete another user's non-expired global
   * memories, and a row that is extended between the select and delete
   * escapes because the delete repeats the expiry predicate.
   *
   * Each batch delete is retried {@link CLEANUP_DELETE_ATTEMPTS} times with
   * backoff; a batch that still fails stops the sweep and reports the error
   * so the scheduled job (or a manual re-run) can retry — the operation is
   * idempotent, so retrying never double-deletes or corrupts records.
   *
   * @param {Object} [options]
   * @param {Date} [options.now] - freezeable reference time (default: clock)
   * @param {number} [options.batchSize]
   * @param {number} [options.maxBatches] - safety cap per invocation
   * @param {Function} [options.sleep] - injectable wait (tests)
   * @returns {Promise<{selected:number, deleted:number, batches:number, errors:Array, stopped:boolean}>}
   */
  cleanupExpiredMemories: async function ({
    now = clock(),
    batchSize = CLEANUP_BATCH_SIZE,
    maxBatches = CLEANUP_MAX_BATCHES,
    sleep = delay,
  } = {}) {
    const summary = {
      selected: 0,
      deleted: 0,
      batches: 0,
      errors: [],
      stopped: false,
    };
    const deadline = now instanceof Date ? now : new Date(now);

    for (let batchIndex = 0; batchIndex < maxBatches; batchIndex += 1) {
      let expired;
      try {
        expired = await prisma.memories.findMany({
          where: { expiresAt: { not: null, lte: deadline } },
          select: { id: true },
          orderBy: { expiresAt: "asc" },
          take: batchSize,
        });
      } catch (error) {
        summary.errors.push({
          phase: "select",
          batch: batchIndex + 1,
          error: error.message,
        });
        summary.stopped = true;
        break;
      }

      if (expired.length === 0) break;
      summary.selected += expired.length;
      summary.batches += 1;
      const ids = expired.map((m) => m.id);

      let batchDeleted = false;
      for (let attempt = 1; attempt <= CLEANUP_DELETE_ATTEMPTS; attempt += 1) {
        try {
          const result = await prisma.memories.deleteMany({
            where: {
              id: { in: ids },
              // Re-check expiry at delete time so a concurrent extend/retain
              // cannot have its fresh deadline ignored.
              expiresAt: { not: null, lte: deadline },
            },
          });
          summary.deleted += result.count ?? 0;
          batchDeleted = true;
          break;
        } catch (error) {
          summary.errors.push({
            phase: "delete",
            batch: summary.batches,
            attempt,
            error: error.message,
          });
          if (attempt < CLEANUP_DELETE_ATTEMPTS) await sleep(200 * attempt);
        }
      }

      if (!batchDeleted) {
        summary.stopped = true;
        break;
      }

      // A short batch means this was the last page.
      if (expired.length < batchSize) break;
    }

    return summary;
  },

  /**
   * Apply extracted memories from the two-phase Observer/Reflector pipeline.
   * Each memory has an `action` field:
   *   - "create": insert a new memory (WORKSPACE or GLOBAL)
   *   - "update": revise an existing WORKSPACE memory by ID
   * Skipped items are already filtered out before this method is called.
   * Newly created rows receive `retentionDays` (the configured default for
   * auto-extraction); pass `null`/0 for indefinite retention.
   * @param {number|null} userId
   * @param {number} workspaceId
   * @param {{content: string, scope: "WORKSPACE"|"GLOBAL", action: "create"|"update", updateId?: number}[]} newMemories
   * @param {number} globalSlots - how many global slots are available
   * @param {{retentionDays?: number|null, now?: Date}} [options]
   * @returns {Promise<{workspaceCount: number, globalCount: number, updatedCount: number}>}
   */
  applyExtractedMemories: async function (
    userId,
    workspaceId,
    newMemories,
    globalSlots,
    options = {}
  ) {
    const result = { workspaceCount: 0, globalCount: 0, updatedCount: 0 };
    try {
      const {
        retentionDays = Memory.DEFAULT_AUTO_RETENTION_DAYS,
        now = clock(),
      } = options;
      const safeRetentionDays = this.validations.retentionDays(retentionDays);
      const expiresAt = this.resolveExpiresAt(
        { retentionDays: safeRetentionDays },
        now
      );

      const safeMemories = Array.isArray(newMemories)
        ? newMemories.filter(
            (m) =>
              typeof m === "object" &&
              m !== null &&
              typeof m.content === "string" &&
              m.content.trim().length > 0 &&
              ["WORKSPACE", "GLOBAL"].includes(m.scope) &&
              ["create", "update"].includes(m.action)
          )
        : [];

      const creates = safeMemories.filter((m) => m.action === "create");
      const updates = safeMemories.filter(
        (m) => m.action === "update" && typeof m.updateId === "number"
      );

      const existingWorkspaceCount = await this.countForScope(
        userId,
        workspaceId,
        "workspace"
      );
      const workspaceSlots = Math.max(
        0,
        this.WORKSPACE_LIMIT - existingWorkspaceCount
      );

      const newWorkspace = creates
        .filter((m) => m.scope === "WORKSPACE")
        .slice(0, workspaceSlots);
      const newGlobal = creates
        .filter((m) => m.scope === "GLOBAL")
        .slice(0, Math.max(0, globalSlots));

      let appliedUpdates = 0;
      await prisma.$transaction(async (tx) => {
        for (const { content } of newWorkspace) {
          await tx.memories.create({
            data: {
              userId: this.validations.userId(userId),
              workspaceId: this.validations.id(workspaceId),
              scope: "workspace",
              content,
              expiresAt,
              retentionDays: safeRetentionDays,
            },
          });
        }

        for (const { content } of newGlobal) {
          await tx.memories.create({
            data: {
              userId: this.validations.userId(userId),
              workspaceId: null,
              scope: "global",
              content,
              expiresAt,
              retentionDays: safeRetentionDays,
            },
          });
        }

        // The updateId comes from the LLM and is untrusted, so the update is
        // scoped to memories this user owns: workspace memories in the current
        // workspace, or the user's global memories. Anything else matches no row.
        for (const { updateId, content } of updates) {
          const { count } = await tx.memories.updateMany({
            where: {
              id: this.validations.id(updateId),
              userId: this.validations.userId(userId),
              OR: [
                {
                  scope: "workspace",
                  workspaceId: this.validations.id(workspaceId),
                },
                { scope: "global" },
              ],
            },
            data: { content, updatedAt: now },
          });
          appliedUpdates += count;
        }
      });

      result.workspaceCount = newWorkspace.length;
      result.globalCount = newGlobal.length;
      result.updatedCount = appliedUpdates;
    } catch (error) {
      console.error(error.message);
    }
    return result;
  },

  /**
   * Assign all unowned memories (userId null) to the admin account when the system enters multi-user mode.
   * @param {number} adminUserId
   * @returns {Promise<boolean>}
   */
  migrateToMultiUser: async function (adminUserId) {
    try {
      await prisma.memories.updateMany({
        where: { userId: null },
        data: { userId: this.validations.id(adminUserId) },
      });
      return true;
    } catch (error) {
      console.error(error.message);
      return false;
    }
  },

  /**
   * Fetch the first memory matching the given where clause.
   * @param {object} [clause] - Prisma where clause
   * @returns {Promise<Memory|null>}
   */
  get: async function (clause = {}) {
    try {
      const memory = await prisma.memories.findFirst({ where: clause });
      return memory || null;
    } catch (error) {
      console.error(error.message);
      return null;
    }
  },
};

module.exports = { Memory };
