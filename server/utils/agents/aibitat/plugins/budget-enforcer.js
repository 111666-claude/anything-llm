const { ledger, remainingNotice } = require("../../../helpers/budget/guard");

/**
 * AIbitat plugin enforcing the workspace's UTC-day model budget on long agent
 * runs. A one-shot reservation at session start would let a multi-turn agent
 * spend far past the cap, so this plugin wraps `aibitat.reply` - the single
 * boundary every completion (streaming or synchronous, with or without tool
 * calls) passes through - and works per turn:
 *
 *   before reply -> reserve against the UTC-day ledger
 *   after reply  -> settle against the provider's cumulative usage, releasing
 *                   the unused hold back to the day's balance
 *   on error     -> release the hold untouched (no model spend completed)
 *
 * Every reserve/settle uses the same serialized ledger as regular chats, so
 * concurrent agent sessions and chats can never jointly exceed the daily cap.
 * A rejected turn is delivered to the user via `wssFailure` and the run is
 * aborted before any LLM call is made.
 */
const budgetEnforcer = {
  name: "budget-enforcer",
  startupConfig: {
    params: {
      workspace: { required: true },
      source: { required: false, default: "agent" },
      requestId: { required: false, default: null },
    },
  },
  plugin: function ({ workspace, source = "agent", requestId = null }) {
    return {
      name: this.name,
      setup(aibitat) {
        // Workspaces without a configured budget are untouched.
        if (
          workspace?.dailyBudgetUsd === null ||
          workspace?.dailyBudgetUsd === undefined
        )
          return;

        let finished = false;

        const billingTarget = () => ({
          provider: aibitat.provider ?? null,
          model: aibitat.providerInstance?.model ?? aibitat.model ?? null,
        });

        const notifyFailure = (reason) => {
          aibitat.socket?.send?.(
            JSON.stringify({ type: "wssFailure", content: reason })
          );
          aibitat.introspect?.(reason);
        };

        const originalReply = aibitat.reply.bind(aibitat);
        aibitat.reply = async (route) => {
          if (finished) return null;

          const { provider, model } = billingTarget();
          const reservation = await ledger().reserve({
            workspace,
            source,
            provider,
            model,
            ...(requestId ? { requestId } : {}),
          });

          if (reservation.skipped) return originalReply(route);
          if (!reservation.allowed) {
            finished = true;
            notifyFailure(reservation.reason);
            // abort stops any in-flight provider work; terminate makes the
            // session close (the ephemeral HTTP handler only resolves once it
            // sees the terminate event, so abort alone would leave it hanging).
            aibitat.abort?.();
            aibitat.terminate?.();
            return null;
          }

          const activeRequestId = reservation.entry.request_id;
          const notice = remainingNotice(reservation.remaining);
          if (notice) aibitat.introspect?.(notice);

          try {
            const content = await originalReply(route);
            // Aborts resolve with null and leave no usable completion; the
            // socket close handler releases the hold via onTerminate/onError.
            if (aibitat._aborted) {
              await ledger().fail(activeRequestId);
              return content;
            }
            await ledger().settle(activeRequestId, {
              usage: aibitat.providerInstance?.getCumulativeUsage?.() ?? null,
              provider,
              model,
            });
            return content;
          } catch (error) {
            // The completion did not finish - nothing billable was produced.
            await ledger().fail(activeRequestId);
            finished = true;
            throw error;
          }
        };

        // Safety net for sessions ending while a turn's hold is still open
        // (client disconnect, explicit abort, terminate without a reply).
        const releaseOnEnd = () => {
          finished = true;
        };
        aibitat.onTerminate(releaseOnEnd);
        aibitat.onError(releaseOnEnd);

        aibitat.budgetEnforcer = {
          get finished() {
            return finished;
          },
        };
      },
    };
  },
};

module.exports = { budgetEnforcer };
