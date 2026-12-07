const {
  WorkspaceBudgetLedger,
} = require("../../../models/workspaceBudgetLedger");
const { BudgetLedger } = require("./ledger");

/**
 * Process-wide ledger instance. The store is Prisma-backed; the ledger keeps
 * an in-process lock per workspace, which is sufficient because AnythingLLM
 * runs the server as a single Node process and SQLite serializes writes
 * regardless.
 * @type {BudgetLedger|null}
 */
let ledgerInstance = null;

/**
 * @returns {BudgetLedger}
 */
function ledger() {
  if (!ledgerInstance) ledgerInstance = new BudgetLedger(WorkspaceBudgetLedger);
  return ledgerInstance;
}

/**
 * Override the ledger store (used by tests that run against an in-memory
 * store). Pass nothing to restore the Prisma-backed default.
 * @param {import("./ledger").LedgerStore|null} [store]
 * @returns {BudgetLedger}
 */
function resetLedger(store = null) {
  ledgerInstance = store ? new BudgetLedger(store) : null;
  return ledger();
}

/**
 * Formats the remaining-balance line appended to successful responses so
 * users always know how much headroom they have left for the UTC day.
 * @param {number|null} remaining
 * @returns {string|null}
 */
function remainingNotice(remaining) {
  if (remaining === null || remaining === undefined) return null;
  return `Remaining workspace model budget for today (UTC): $${Number(
    remaining
  ).toFixed(4)}`;
}

/**
 * Resolves the provider/model a request will actually bill. The model router
 * wins when present, then explicit workspace settings, then the env fallback,
 * mirroring `addChatCostToMetrics` in modelPricing.
 * @param {Object} params
 * @param {Object|null} params.workspace
 * @param {Object|null} params.routingMetadata
 * @param {Object|null} params.connector - LLM connector instance
 * @param {"chat"|"agent"} [params.kind]
 * @returns {{provider: string|null, model: string|null}}
 */
function resolveBillingTarget({
  workspace = null,
  routingMetadata = null,
  connector = null,
  kind = "chat",
}) {
  const routedProvider = routingMetadata?.routedTo?.provider;
  const routedModel = routingMetadata?.routedTo?.model;
  if (routedProvider)
    return { provider: routedProvider, model: routedModel ?? null };

  if (kind === "agent") {
    return {
      provider:
        workspace?.agentProvider ??
        workspace?.chatProvider ??
        process.env.LLM_PROVIDER ??
        null,
      model:
        workspace?.agentModel ??
        workspace?.chatModel ??
        connector?.model ??
        null,
    };
  }

  return {
    provider: workspace?.chatProvider ?? process.env.LLM_PROVIDER ?? null,
    model: connector?.model ?? workspace?.chatModel ?? null,
  };
}

const BudgetGuard = {
  ledger,
  resetLedger,
  remainingNotice,
  resolveBillingTarget,
};

module.exports = {
  BudgetGuard,
  ledger,
  resetLedger,
  remainingNotice,
  resolveBillingTarget,
};
