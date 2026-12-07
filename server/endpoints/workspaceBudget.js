const { validatedRequest } = require("../utils/middleware/validatedRequest");
const {
  ROLES,
  flexUserRoleValid,
} = require("../utils/middleware/multiUserProtected");
const { validWorkspaceSlug } = require("../utils/middleware/validWorkspace");
const { WorkspaceBudgetLedger } = require("../models/workspaceBudgetLedger");
const { ledger } = require("../utils/helpers/budget/guard");

function workspaceBudgetEndpoints(app) {
  if (!app) return;

  /**
   * Current UTC-day budget state for a workspace. Any workspace member can
   * read this so the UI can show remaining balance before sending a message.
   */
  app.get(
    "/workspace/:slug/budget",
    [validatedRequest, flexUserRoleValid([ROLES.all]), validWorkspaceSlug],
    async (request, response) => {
      try {
        const workspace = response.locals.workspace;
        if (!workspace) return response.sendStatus(400).end();
        const status = await ledger().status(workspace);
        return response.status(200).json({ budget: status });
      } catch (e) {
        console.error(e.message, e);
        response.sendStatus(500).end();
      }
    }
  );

  /**
   * Auditable ledger rows for a workspace's UTC days. Admin/manager only.
   * Optional `date` (YYYY-MM-DD) filters to one day; defaults to today.
   */
  app.get(
    "/workspace/:slug/budget/ledger",
    [
      validatedRequest,
      flexUserRoleValid([ROLES.admin, ROLES.manager]),
      validWorkspaceSlug,
    ],
    async (request, response) => {
      try {
        const workspace = response.locals.workspace;
        if (!workspace) return response.sendStatus(400).end();

        const { utcDayKey } = require("../utils/helpers/budget/day");
        const requestedDate = String(request.query.date || "").trim();
        const budgetDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate)
          ? requestedDate
          : utcDayKey();

        const entries = await WorkspaceBudgetLedger.findForDay(
          workspace.id,
          budgetDate
        );
        const status = await ledger().status(workspace);
        return response.status(200).json({
          budgetDate,
          summary: status,
          entries,
        });
      } catch (e) {
        console.error(e.message, e);
        response.sendStatus(500).end();
      }
    }
  );
}

module.exports = { workspaceBudgetEndpoints };
