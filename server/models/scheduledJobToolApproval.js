const prisma = require("../utils/prisma");

/**
 * Default time a protected tool call from a scheduled job waits for a human
 * decision before it is auto-expired. Overridable via
 * SCHEDULED_JOB_TOOL_APPROVAL_TTL_MS for tests and operators.
 * @type {number}
 */
const DEFAULT_APPROVAL_TTL_MS =
  Number(process.env.SCHEDULED_JOB_TOOL_APPROVAL_TTL_MS) || 60 * 60 * 1000;

/** How often the paused worker polls for a decision. */
const POLL_INTERVAL_MS =
  Number(process.env.SCHEDULED_JOB_TOOL_APPROVAL_POLL_MS) || 2000;

const SUMMARY_MAX_LENGTH = 500;

/**
 * Build a compact, bounded, human-readable summary of tool arguments for the
 * approval card. Never throws — a summarization failure must not block the
 * run from pausing safely.
 * @param {string} toolName
 * @param {unknown} args
 * @returns {string}
 */
function summarizeArgs(toolName, args) {
  try {
    let value = args;
    if (typeof value === "string") {
      try {
        value = JSON.parse(value);
      } catch {
        /* keep raw string */
      }
    }
    let summary;
    if (value === null || value === undefined) {
      summary = `${toolName}()`;
    } else if (typeof value !== "object") {
      summary = `${toolName}(${String(value)})`;
    } else {
      const keys = Object.keys(value);
      const parts = keys.map((key) => {
        const v = value[key];
        if (v === null || v === undefined) return `${key}: null`;
        if (Array.isArray(v)) return `${key}: [${v.length} item(s)]`;
        if (typeof v === "object")
          return `${key}: {${Object.keys(v).length} field(s)}`;
        const s = String(v);
        return `${key}: ${s.length > 120 ? s.slice(0, 120) + "…" : s}`;
      });
      summary = `${toolName}(${parts.join(", ")})`;
    }
    return summary.length > SUMMARY_MAX_LENGTH
      ? summary.slice(0, SUMMARY_MAX_LENGTH) + "…"
      : summary;
  } catch {
    return `${toolName}(arguments unavailable)`;
  }
}

const ScheduledJobToolApproval = {
  statuses: {
    pending: "pending",
    approved: "approved",
    denied: "denied",
    expired: "expired",
  },

  /**
   * Pending rows are the only ones a worker waits on. Every other status is
   * terminal and can never resume a call.
   */
  pendingStatus: "pending",

  get ttlMs() {
    return DEFAULT_APPROVAL_TTL_MS;
  },

  get pollIntervalMs() {
    return POLL_INTERVAL_MS;
  },

  /**
   * Persist a pending approval for a protected tool call and pause the run.
   * @param {{
   *   runId: number,
   *   toolName: string,
   *   args: unknown,
   *   ttlMs?: number
   * }} params
   * @returns {Promise<object|null>}
   */
  create: async function ({ runId, toolName, args, ttlMs } = {}) {
    try {
      const argsJson =
        typeof args === "string" ? args : JSON.stringify(args ?? {});
      const expiresAt = new Date(Date.now() + (ttlMs || this.ttlMs));
      const approval = await prisma.scheduled_job_tool_approvals.create({
        data: {
          runId: Number(runId),
          toolName: String(toolName),
          argsSummary: summarizeArgs(toolName, args),
          argsJson,
          status: this.statuses.pending,
          expiresAt,
        },
      });
      return approval;
    } catch (error) {
      console.error("Failed to create scheduled job tool approval:", error);
      return null;
    }
  },

  get: async function (clause = {}) {
    try {
      return (
        (await prisma.scheduled_job_tool_approvals.findFirst({
          where: clause,
        })) || null
      );
    } catch (error) {
      console.error("Failed to get scheduled job tool approval:", error);
      return null;
    }
  },

  where: async function (clause = {}, orderBy = { id: "asc" }) {
    try {
      return await prisma.scheduled_job_tool_approvals.findMany({
        where: clause,
        orderBy,
      });
    } catch (error) {
      console.error("Failed to query scheduled job tool approvals:", error);
      return [];
    }
  },

  /**
   * Atomically move a single pending row to a terminal status. The
   * `status: pending` filter makes this a compare-and-swap: two users racing
   * to decide the same approval cannot both win — the second update matches
   * zero rows. This is what guarantees a resumed call runs at most once.
   *
   * @param {number} id
   * @param {"approved"|"denied"} status
   * @param {{ decidedBy?: number|null, note?: string|null }} [opts]
   * @returns {Promise<object|null>} the updated row, or null if it was not
   *   pending (already decided / expired / missing)
   */
  decide: async function (id, status, { decidedBy = null, note = null } = {}) {
    if (![this.statuses.approved, this.statuses.denied].includes(status))
      throw new Error(`Invalid approval decision: ${status}`);
    try {
      const result = await prisma.scheduled_job_tool_approvals.updateMany({
        where: { id: Number(id), status: this.statuses.pending },
        data: {
          status,
          decidedAt: new Date(),
          ...(decidedBy != null ? { decidedBy: Number(decidedBy) } : {}),
          ...(note != null ? { decisionNote: String(note) } : {}),
        },
      });
      if (result.count === 0) return null;
      return await this.get({ id: Number(id) });
    } catch (error) {
      console.error("Failed to decide scheduled job tool approval:", error);
      return null;
    }
  },

  /**
   * Expire every pending row whose deadline has passed. Called by the
   * background sweep and (alongside expireAllPending) on cold startup when a
   * worker died mid-wait.
   * @returns {Promise<number>} number of rows expired
   */
  expireDue: async function () {
    try {
      const result = await prisma.scheduled_job_tool_approvals.updateMany({
        where: {
          status: this.statuses.pending,
          expiresAt: { lte: new Date() },
        },
        data: {
          status: this.statuses.expired,
          decidedAt: new Date(),
          decisionNote: "Approval request expired before a decision was made.",
        },
      });
      return result.count;
    } catch (error) {
      console.error("Failed to expire scheduled job tool approvals:", error);
      return 0;
    }
  },

  /**
   * Expire ALL pending rows regardless of their deadline. Used on cold
   * startup: the worker process that paused on the approval no longer exists,
   * so even a row that is still within its TTL can never be resumed and must
   * not remain actionable in the UI.
   * @param {string} [note]
   * @returns {Promise<number>}
   */
  expireAllPending: async function (
    note = "Server restarted while the tool call was waiting for approval."
  ) {
    try {
      const result = await prisma.scheduled_job_tool_approvals.updateMany({
        where: { status: this.statuses.pending },
        data: {
          status: this.statuses.expired,
          decidedAt: new Date(),
          decisionNote: note,
        },
      });
      return result.count;
    } catch (error) {
      console.error(
        "Failed to expire all pending scheduled job tool approvals:",
        error
      );
      return 0;
    }
  },

  /**
   * Expire all pending approvals for one run. Used when a run is killed or
   * failed out-of-band so a stale decision can never resume a dead worker.
   * @param {number} runId
   * @returns {Promise<number>}
   */
  expireForRun: async function (runId) {
    try {
      const result = await prisma.scheduled_job_tool_approvals.updateMany({
        where: { runId: Number(runId), status: this.statuses.pending },
        data: {
          status: this.statuses.expired,
          decidedAt: new Date(),
          decisionNote: "Run was terminated before a decision was made.",
        },
      });
      return result.count;
    } catch (error) {
      console.error("Failed to expire approvals for scheduled job run:", error);
      return 0;
    }
  },

  /**
   * Pending approvals for a run, newest first — used by the run detail API so
   * the UI can render approval cards.
   * @param {number} runId
   */
  pendingForRun: async function (runId) {
    return this.where(
      { runId: Number(runId), status: this.statuses.pending },
      { id: "desc" }
    );
  },
};

module.exports = { ScheduledJobToolApproval, summarizeArgs };
