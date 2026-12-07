const prisma = require("../utils/prisma");

/**
 * Prisma-backed persistence for the workspace budget ledger.
 *
 * Implements the `LedgerStore` contract consumed by
 * `utils/helpers/budget/ledger.js`; the ledger itself holds the locking and
 * billing policy, this module only performs the atomic row operations.
 */
const WorkspaceBudgetLedger = {
  /**
   * @param {import("../utils/helpers/budget/ledger").LedgerEntry} entry
   * @returns {Promise<object>}
   */
  create: async function (entry) {
    return prisma.workspace_budget_ledger.create({
      data: {
        workspace_id: Number(entry.workspace_id),
        budget_date: String(entry.budget_date),
        request_id: String(entry.request_id),
        source: String(entry.source),
        provider: entry.provider ?? null,
        model: entry.model ?? null,
        status: String(entry.status),
        reserved_usd: Number(entry.reserved_usd),
        settled_usd:
          entry.settled_usd === null || entry.settled_usd === undefined
            ? null
            : Number(entry.settled_usd),
        flags: entry.flags ?? null,
        prompt_tokens:
          entry.prompt_tokens === null || entry.prompt_tokens === undefined
            ? null
            : Number(entry.prompt_tokens),
        completion_tokens:
          entry.completion_tokens === null ||
          entry.completion_tokens === undefined
            ? null
            : Number(entry.completion_tokens),
      },
    });
  },

  /**
   * @param {string} requestId
   * @param {Partial<import("../utils/helpers/budget/ledger").LedgerEntry>} patch
   * @returns {Promise<object|null>}
   */
  update: async function (requestId, patch = {}) {
    try {
      return await prisma.workspace_budget_ledger.update({
        where: { request_id: String(requestId) },
        data: {
          ...(patch.status !== undefined
            ? { status: String(patch.status) }
            : {}),
          ...(patch.reserved_usd !== undefined
            ? { reserved_usd: Number(patch.reserved_usd) }
            : {}),
          ...(patch.settled_usd !== undefined
            ? {
                settled_usd:
                  patch.settled_usd === null ? null : Number(patch.settled_usd),
              }
            : {}),
          ...(patch.flags !== undefined ? { flags: patch.flags } : {}),
          ...(patch.prompt_tokens !== undefined
            ? {
                prompt_tokens:
                  patch.prompt_tokens === null
                    ? null
                    : Number(patch.prompt_tokens),
              }
            : {}),
          ...(patch.completion_tokens !== undefined
            ? {
                completion_tokens:
                  patch.completion_tokens === null
                    ? null
                    : Number(patch.completion_tokens),
              }
            : {}),
          ...(patch.settledAt !== undefined
            ? { settledAt: patch.settledAt }
            : {}),
        },
      });
    } catch (error) {
      console.error(
        `[WorkspaceBudgetLedger] update failed for ${requestId}:`,
        error.message
      );
      return null;
    }
  },

  /**
   * @param {string} requestId
   * @returns {Promise<object|null>}
   */
  findByRequestId: async function (requestId) {
    return prisma.workspace_budget_ledger.findUnique({
      where: { request_id: String(requestId) },
    });
  },

  /**
   * @param {number} workspaceId
   * @param {string} budgetDate - UTC YYYY-MM-DD
   * @returns {Promise<object[]>}
   */
  findForDay: async function (workspaceId, budgetDate) {
    return prisma.workspace_budget_ledger.findMany({
      where: {
        workspace_id: Number(workspaceId),
        budget_date: String(budgetDate),
      },
    });
  },
};

module.exports = { WorkspaceBudgetLedger };
