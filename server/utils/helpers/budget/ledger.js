const { randomUUID } = require("crypto");
const { lookupPrice, priceUsage } = require("./fixedPricing");
const { utcDayKey, utcDayKeyFrom } = require("./day");

/**
 * @typedef {Object} LedgerEntry
 * @property {number} [id]
 * @property {number} workspace_id
 * @property {string} budget_date - UTC YYYY-MM-DD the reservation belongs to
 * @property {string} request_id - unique correlation id for the chat/agent run
 * @property {"chat"|"api-chat"|"agent"} source
 * @property {string|null} provider
 * @property {string|null} model
 * @property {"reserved"|"settled"|"failed"} status
 * @property {number} reserved_usd
 * @property {number|null} settled_usd
 * @property {string|null} flags
 * @property {number|null} prompt_tokens
 * @property {number|null} completion_tokens
 * @property {Date} [createdAt]
 * @property {Date|null} [settledAt]
 */

/**
 * Storage contract implemented by the Prisma-backed model and by the in-memory
 * test store. All methods are called inside the ledger's per-workspace lock,
 * so implementations need no internal locking of their own, but they MUST
 * execute each read/write atomically at the database level.
 *
 * @typedef {Object} LedgerStore
 * @property {(entry: LedgerEntry) => Promise<LedgerEntry>} create
 * @property {(requestId: string, patch: Partial<LedgerEntry>) => Promise<LedgerEntry|null>} update
 * @property {(requestId: string) => Promise<LedgerEntry|null>} findByRequestId
 * @property {(workspaceId: number, budgetDate: string) => Promise<LedgerEntry[]>} findForDay
 */

/**
 * Default conservative token estimate for a single chat request when we have
 * to reserve before building the prompt. 4k prompt / 1k completion is
 * deliberately on the high side for a typical RAG turn so the post-usage
 * release is the common path, not a mid-flight budget breach.
 */
const DEFAULT_ESTIMATED_PROMPT_TOKENS = 4_000;
const DEFAULT_ESTIMATED_COMPLETION_TOKENS = 1_000;
/** Never reserve less than this (USD) - absorbs rounding and tiny requests. */
const MIN_RESERVATION_USD = 0.001;

const STATUS = Object.freeze({
  RESERVED: "reserved",
  SETTLED: "settled",
  FAILED: "failed",
});

const FLAGS = Object.freeze({
  UNKNOWN_PRICE: "unknown_price",
  MISSING_USAGE: "missing_usage",
  REQUEST_FAILED: "request_failed",
  CROSS_DAY: "cross_day",
});

function roundUsd(value) {
  return Math.round((Number(value) || 0) * 1_000_000) / 1_000_000;
}

function hasUsableUsage(usage) {
  if (!usage || typeof usage !== "object") return false;
  const prompt = Number(usage.prompt_tokens);
  const completion = Number(usage.completion_tokens);
  return (
    (Number.isFinite(prompt) && prompt > 0) ||
    (Number.isFinite(completion) && completion > 0)
  );
}

class BudgetLedger {
  /**
   * Per-workspace promise chains serializing reserve -> settle so concurrent
   * requests within one Node process can never read the same running total.
   * The database store is the cross-process boundary; SQLite writes are
   * serialized by the engine and the unique request_id guards duplicates.
   * @type {Map<number, Promise<unknown>>}
   */
  #locks = new Map();

  /** @param {LedgerStore} store */
  constructor(store) {
    if (!store) throw new Error("BudgetLedger requires a LedgerStore");
    this.store = store;
  }

  /**
   * Runs a job exclusively for one workspace's budget. Jobs chain rather than
   * overlap, which is what makes the "sum existing rows, then insert" check
   * race-free for concurrent in-process requests.
   * @param {number} workspaceId
   * @param {() => Promise<T>} job
   * @returns {Promise<T>}
   * @template T
   */
  async #withLock(workspaceId, job) {
    const key = Number(workspaceId);
    const previous = this.#locks.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    // The exact object stored in the map is kept so cleanup can compare by
    // identity; rebuilding it with another .then() would never match.
    const queued = previous.then(() => gate);
    this.#locks.set(key, queued);
    try {
      await previous;
      return await job();
    } finally {
      release();
      // Only delete when nothing chained behind this job replaced the entry.
      if (this.#locks.get(key) === queued) this.#locks.delete(key);
    }
  }

  /**
   * Sum that still counts against a UTC day's budget. Rows that failed before
   * any model spend or were fully released contribute nothing; settled rows
   * contribute their actual cost and open reservations their held amount.
   * @param {number} workspaceId
   * @param {string} budgetDate
   * @returns {Promise<{committed: number, reserved: number, total: number}>}
   */
  async #daySpend(workspaceId, budgetDate) {
    const rows = await this.store.findForDay(workspaceId, budgetDate);
    let committed = 0;
    let reserved = 0;
    for (const row of rows) {
      if (row.status === STATUS.SETTLED) committed += roundUsd(row.settled_usd);
      else if (row.status === STATUS.RESERVED)
        reserved += roundUsd(row.reserved_usd);
    }
    committed = roundUsd(committed);
    reserved = roundUsd(reserved);
    return { committed, reserved, total: roundUsd(committed + reserved) };
  }

  /**
   * Reserves budget before a chat/agent request starts.
   *
   * Resolution rules:
   * - workspaces without a configured budget are not enforced (null result)
   * - unknown model price: `deny` policy rejects, `allow` policy reserves 0 and
   *   flags the row for audit
   * - free/local providers reserve 0
   * - otherwise the fixed price table prices a conservative token estimate
   * - when less than the reservation remains, the request is rejected with the
   *   actual remaining balance (never a negative one)
   *
   * @param {Object} params
   * @param {Object} params.workspace - workspace record (id + budget fields)
   * @param {"chat"|"api-chat"|"agent"} params.source
   * @param {string|null} [params.provider]
   * @param {string|null} [params.model]
   * @param {string} [params.requestId] - injected for tests/retries
   * @param {{prompt_tokens?: number, completion_tokens?: number}} [params.estimatedTokens]
   * @returns {Promise<{allowed: true, entry: LedgerEntry, remaining: number}|{allowed: false, reason: string, remaining: number, requestId: string}>}
   */
  async reserve({
    workspace,
    source,
    provider = null,
    model = null,
    requestId = randomUUID(),
    estimatedTokens,
  }) {
    const budget = Number(workspace?.dailyBudgetUsd);
    if (!(Number.isFinite(budget) && budget > 0))
      return { allowed: true, entry: null, remaining: null, skipped: true };

    const policy =
      workspace?.budgetUnknownPolicy === "allow" ? "allow" : "deny";
    const workspaceId = Number(workspace.id);

    return this.#withLock(workspaceId, async () => {
      const budgetDate = utcDayKey();
      const spend = await this.#daySpend(workspaceId, budgetDate);
      const remaining = roundUsd(budget - spend.total);
      const baseEntry = {
        workspace_id: workspaceId,
        budget_date: budgetDate,
        request_id: requestId,
        source,
        provider: provider ?? null,
        model: model ?? null,
      };

      if (remaining <= 0) {
        return {
          allowed: false,
          reason: `Daily model budget of $${budget} for this workspace is exhausted. It resets at 00:00 UTC.`,
          remaining: 0,
          requestId,
        };
      }

      const quote = lookupPrice(provider, model);
      if (!quote) {
        if (policy === "deny") {
          return {
            allowed: false,
            reason: `No fixed price is configured for ${provider ?? "unknown provider"}/${model ?? "unknown model"}, so the request cannot be billed against this workspace's budget. Ask an administrator to add the model to the price table or set the workspace's unknown-price policy to "allow".`,
            remaining,
            requestId,
          };
        }
        const entry = await this.store.create({
          ...baseEntry,
          status: STATUS.RESERVED,
          reserved_usd: 0,
          settled_usd: null,
          flags: FLAGS.UNKNOWN_PRICE,
          prompt_tokens: null,
          completion_tokens: null,
        });
        return {
          allowed: true,
          entry,
          remaining,
          unknownPrice: true,
        };
      }

      const estimate = priceUsage(quote.price, {
        prompt_tokens:
          estimatedTokens?.prompt_tokens ?? DEFAULT_ESTIMATED_PROMPT_TOKENS,
        completion_tokens:
          estimatedTokens?.completion_tokens ??
          DEFAULT_ESTIMATED_COMPLETION_TOKENS,
      });
      // Local/free providers price at exactly zero and must stay zero:
      // the minimum floor exists to absorb rounding on priced models only.
      const reservation = quote.free
        ? 0
        : roundUsd(Math.max(estimate.totalCost, MIN_RESERVATION_USD));

      if (reservation > remaining) {
        return {
          allowed: false,
          reason: `This request needs a $${reservation} reservation but only $${remaining} of the workspace's $${budget} daily model budget remains. It resets at 00:00 UTC.`,
          remaining,
          requestId,
        };
      }

      const entry = await this.store.create({
        ...baseEntry,
        status: STATUS.RESERVED,
        reserved_usd: reservation,
        settled_usd: null,
        flags: null,
        prompt_tokens: null,
        completion_tokens: null,
      });
      return {
        allowed: true,
        entry,
        remaining: roundUsd(remaining - reservation),
      };
    });
  }

  /**
   * Settles a reservation once streaming usage is available: the actual model
   * price is applied to the reported tokens and the difference between the
   * held amount and the real cost is released back to the day's available
   * budget (by shrinking the row's contribution on the next sum).
   *
   * Missing usage keeps the full reservation (the conservative fallback) and
   * flags the row; unknown-price rows allowed under the `allow` policy settle
   * at zero. A completion on a later UTC day stays on the original budget day
   * so each day's ledger reconciles to what was authorized that day.
   *
   * @param {string} requestId
   * @param {Object} params
   * @param {{prompt_tokens?: number, completion_tokens?: number}|null} [params.usage]
   * @param {string|null} [params.provider]
   * @param {string|null} [params.model]
   * @returns {Promise<LedgerEntry|null>}
   */
  async settle(
    requestId,
    { usage = null, provider = null, model = null } = {}
  ) {
    return this.#withLockForRequest(requestId, async (existing) => {
      const flags = new Set(
        existing.flags ? existing.flags.split(",").filter(Boolean) : []
      );
      if (utcDayKeyFrom(new Date()) !== existing.budget_date)
        flags.add(FLAGS.CROSS_DAY);

      const effectiveProvider = provider ?? existing.provider;
      const effectiveModel = model ?? existing.model;
      const quote = lookupPrice(effectiveProvider, effectiveModel);

      let settledUsd;
      let promptTokens = null;
      let completionTokens = null;

      if (!quote) {
        // Allowed under the unknown-price policy: nothing we can bill.
        flags.add(FLAGS.UNKNOWN_PRICE);
        settledUsd = 0;
      } else if (!hasUsableUsage(usage)) {
        // No usage came back: keep the full reservation rather than bill zero.
        flags.add(FLAGS.MISSING_USAGE);
        settledUsd = roundUsd(existing.reserved_usd);
      } else {
        promptTokens = Number.isFinite(Number(usage.prompt_tokens))
          ? Number(usage.prompt_tokens)
          : 0;
        completionTokens = Number.isFinite(Number(usage.completion_tokens))
          ? Number(usage.completion_tokens)
          : 0;
        const actual = priceUsage(quote.price, {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
        });
        // Never charge more than held: an unexpectedly expensive turn is
        // capped by its reservation and the overflow is visible in the flags.
        settledUsd = roundUsd(
          Math.min(actual.totalCost, existing.reserved_usd)
        );
      }

      return this.store.update(requestId, {
        status: STATUS.SETTLED,
        settled_usd: settledUsd,
        flags: flags.size ? [...flags].join(",") : null,
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        settledAt: new Date(),
      });
    });
  }

  /**
   * Releases a reservation when the request failed before any model spend
   * (connector error, router rejection, abort before the first token).
   * The row is retained for audit as `failed` and contributes nothing to the
   * day's total. If usage partially arrived, call {@link settle} instead.
   * @param {string} requestId
   * @param {{reason?: string}} [options]
   * @returns {Promise<LedgerEntry|null>}
   */
  async fail(requestId, { reason = FLAGS.REQUEST_FAILED } = {}) {
    return this.#withLockForRequest(requestId, () =>
      this.store.update(requestId, {
        status: STATUS.FAILED,
        settled_usd: null,
        flags: reason,
        settledAt: new Date(),
      })
    );
  }

  /**
   * Runs a mutation while holding the request's workspace lock and rejects it
   * when the row is missing or already in a terminal state, so concurrent
   * settle/fail calls can never double-process one reservation.
   * @param {string} requestId
   * @param {(existing: LedgerEntry) => Promise<LedgerEntry|null>} job
   * @returns {Promise<LedgerEntry|null>}
   */
  async #withLockForRequest(requestId, job) {
    const existing = await this.store.findByRequestId(requestId);
    if (!existing) return null;
    // First terminal state wins; reads outside the lock are re-checked here.
    if (existing.status !== STATUS.RESERVED) return existing;

    return this.#withLock(existing.workspace_id, async () => {
      const current = await this.store.findByRequestId(requestId);
      if (!current || current.status !== STATUS.RESERVED) return current;
      return job(current);
    });
  }

  /**
   * Reads the current UTC-day budget state for user-facing messages and
   * admin screens.
   * @param {Object} workspace
   * @returns {Promise<{enabled: boolean, budget: number|null, budgetDate: string, committed: number, reserved: number, spent: number, remaining: number|null}>}
   */
  async status(workspace) {
    const budget = Number(workspace?.dailyBudgetUsd);
    const budgetDate = utcDayKey();
    if (!(Number.isFinite(budget) && budget > 0))
      return {
        enabled: false,
        budget: null,
        budgetDate,
        committed: 0,
        reserved: 0,
        spent: 0,
        remaining: null,
      };

    const spend = await this.#daySpend(Number(workspace.id), budgetDate);
    return {
      enabled: true,
      budget: roundUsd(budget),
      budgetDate,
      ...spend,
      spent: spend.total,
      remaining: roundUsd(Math.max(budget - spend.total, 0)),
    };
  }
}

module.exports = {
  BudgetLedger,
  STATUS,
  FLAGS,
  DEFAULT_ESTIMATED_PROMPT_TOKENS,
  DEFAULT_ESTIMATED_COMPLETION_TOKENS,
  MIN_RESERVATION_USD,
};
