const {
  ScheduledJobToolApproval,
} = require("../../models/scheduledJobToolApproval");
const { ScheduledJobRun } = require("../../models/scheduledJobRun");
const { isProtectedTool } = require("./protectedTools");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait on a persisted approval row until it leaves `pending`. All state lives
 * in the database so the worker can be killed or restarted without changing
 * the outcome: a dead run is never resumed, and a `pending` row can be turned
 * terminal by at most one decision.
 *
 * @param {object} approval - the persisted approval row (status starts pending)
 * @param {number} runId
 * @param {Function} log
 * @returns {Promise<object>} the final, terminal approval row
 */
async function waitForDecision(approval, runId, log) {
  const deadline = new Date(approval.expiresAt).getTime();
  let row = approval;

  while (row.status === ScheduledJobToolApproval.statuses.pending) {
    if (Date.now() >= deadline) {
      await ScheduledJobToolApproval.expireDue();
      row = (await ScheduledJobToolApproval.get({ id: approval.id })) || row;
      break;
    }
    await sleep(ScheduledJobToolApproval.pollIntervalMs);

    const freshRun = await ScheduledJobRun.get({ id: Number(runId) });
    // The run was killed, deleted, or failed (incl. server-restart recovery)
    // while we waited. Refuse regardless of what the approval row later says
    // — a dead run can never resume a call.
    if (
      !freshRun ||
      !ScheduledJobRun.nonTerminalStatuses.includes(freshRun.status)
    ) {
      await ScheduledJobToolApproval.expireForRun(runId);
      row = (await ScheduledJobToolApproval.get({ id: approval.id })) || row;
      return row;
    }

    row = (await ScheduledJobToolApproval.get({ id: approval.id })) || row;
    // Belt-and-braces: a sweep may have expired the row out-of-band.
    if (
      row.status === ScheduledJobToolApproval.statuses.pending &&
      new Date(row.expiresAt).getTime() <= Date.now()
    ) {
      await ScheduledJobToolApproval.expireDue();
      row = (await ScheduledJobToolApproval.get({ id: approval.id })) || row;
    }
  }

  log(
    `Approval #${approval.id} for ${approval.toolName} reached ${row.status}`
  );
  return row;
}

/**
 * Install the pending-approval flow for protected tools on a scheduled-job
 * worker's aibitat instance. Two pieces work together:
 *
 *  1. Every registered protected tool's `handler` is wrapped. The wrapper runs
 *     BEFORE the plugin's own `requestToolApproval()` check, persists the
 *     exact raw arguments (plus a human summary and an expiry), pauses the run
 *     in `waiting_approval`, and only calls the real handler after an
 *     approval decision. Denied/expired/dead-run calls never reach the handler
 *     and return a plain string result instead — mirroring what interactive
 *     denials return, so the agent can finish gracefully without sending.
 *
 *  2. `aibitat.requestToolApproval` is replaced so any approval check the
 *     plugin itself performs while inside the wrapper resolves against the
 *     same decision (non-protected tools keep the old auto-approve behavior).
 *     This keeps normal interactive approval behavior untouched while
 *     unattended protected calls become human-gated.
 *
 * @param {object} aibitat
 * @param {{ runId: number, log?: Function }} opts
 */
function installScheduledJobApprovalGate(
  aibitat,
  { runId, log = console.log, onApprovalCreated = null }
) {
  // The approval currently blocking a tool invocation on this single worker.
  // aibitat executes tool calls sequentially (each round is awaited), so one
  // slot is sufficient; `decision` is null while waiting and set to the
  // terminal row once the wrapper unblocks the real handler.
  let current = null;

  aibitat.requestToolApproval = async function ({ skillName }) {
    // Non-protected tools: preserve the previous scheduled-job behavior —
    // unattended runs have no interactive channel, so auto-approve.
    if (!isProtectedTool(skillName)) {
      log(
        `Tool ${skillName} is not protected - auto-approving for scheduled job`
      );
      return {
        approved: true,
        message: "Auto-approved by scheduled job runner.",
      };
    }

    // A protected plugin asking for approval while its handler is inside the
    // wrapper: answer from the single persisted decision. While still
    // pending, block here; once decided, every internal approval check of the
    // same call returns the same outcome.
    if (current) {
      const row = current.decision
        ? current.decision
        : await waitForDecision(current.approval, runId, log);
      current.decision = row;

      if (row.status === ScheduledJobToolApproval.statuses.approved) {
        let args = {};
        try {
          args = JSON.parse(row.argsJson);
        } catch {
          args = {};
        }
        return {
          approved: true,
          message: "Approved by an authorized user. Executing once.",
          payload: args,
        };
      }
      return {
        approved: false,
        message:
          row.status === ScheduledJobToolApproval.statuses.denied
            ? `Tool call was rejected by an authorized user.${
                row.decisionNote ? ` ${row.decisionNote}` : ""
              }`
            : "Tool approval expired before a decision was made. The tool call was not executed.",
      };
    }

    // Defensive: a protected tool reached approval without going through the
    // wrapper (e.g. registered after install). Never auto-send.
    log(
      `Protected tool ${skillName} requested approval outside a wrapped handler - denying for safety`
    );
    return {
      approved: false,
      message:
        "Tool approval is unavailable for this unattended invocation. Operation denied.",
    };
  };

  // Wrap every protected tool's handler. aibitat.functions is a Map of
  // { name, handler, caller, ... } entries populated by plugin setup().
  for (const [name, fn] of aibitat.functions.entries()) {
    if (!isProtectedTool(name) || typeof fn.handler !== "function") continue;
    if (fn.__scheduledJobWrapped) continue;

    const originalHandler = fn.handler;
    const wrappedHandler = async function (args) {
      const approval = await ScheduledJobToolApproval.create({
        runId,
        toolName: name,
        args: args ?? {},
      });
      if (!approval) {
        return "Error: could not create the approval request for this protected tool. The tool call was not executed.";
      }

      log(
        `Protected tool ${name} paused run ${runId} pending approval (approval #${approval.id}, expires ${approval.expiresAt})`
      );
      await ScheduledJobRun.markWaitingApproval(runId);
      if (typeof onApprovalCreated === "function") {
        // Fire-and-forget: a notification failure must never block the run.
        Promise.resolve(onApprovalCreated(approval)).catch((err) =>
          log(`Approval notification failed: ${err?.message || err}`)
        );
      }

      current = { approval, decision: null };
      let row;
      try {
        row = await waitForDecision(approval, runId, log);
        current.decision = row;

        if (row.status !== ScheduledJobToolApproval.statuses.approved) {
          await ScheduledJobRun.resumeRunning(runId).catch(() => {});
          if (row.status === ScheduledJobToolApproval.statuses.denied) {
            return `Tool call was rejected by an authorized user.${
              row.decisionNote ? ` ${row.decisionNote}` : ""
            } The tool was not executed.`;
          }
          return "Tool approval expired or the run was terminated before a decision was made. The tool was not executed.";
        }

        const resumed = await ScheduledJobRun.resumeRunning(runId);
        if (!resumed) {
          await ScheduledJobToolApproval.expireForRun(runId);
          return "Error: the scheduled job run is no longer active, so the approved tool call was not executed.";
        }

        // Resume this exact invocation once, with the exact original
        // arguments. The decision row is already terminal (compare-and-swap
        // in the model), so a second decision or duplicate poll cannot
        // re-enter the handler.
        let resumeArgs = args;
        try {
          resumeArgs = JSON.parse(row.argsJson);
        } catch {
          /* keep in-memory args if the row payload is unreadable */
        }
        return await originalHandler.call(this, resumeArgs);
      } finally {
        current = null;
      }
    };
    wrappedHandler.__scheduledJobWrapped = true;

    fn.handler = wrappedHandler;
  }
}

module.exports = { installScheduledJobApprovalGate, waitForDecision };
