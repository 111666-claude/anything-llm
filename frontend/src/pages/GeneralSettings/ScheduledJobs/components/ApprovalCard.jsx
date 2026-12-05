import { useState } from "react";
import { useTranslation } from "react-i18next";
import { CheckCircle, XCircle, Clock } from "@phosphor-icons/react";
import moment from "moment";
import ScheduledJobs from "@/models/scheduledJobs";
import showToast from "@/utils/toast";

/**
 * Card for a single protected-tool approval attached to a scheduled job run.
 * Pending rows render Approve/Deny controls; terminal rows render their
 * outcome read-only. The backend compare-and-swaps the row so a two-user race
 * can only have one winner — the losing request surfaces a toast.
 *
 * @param {Object} props
 * @param {Object} props.approval - scheduled_job_tool_approvals row
 * @param {Function} [props.onDecided] - refresh callback after a decision
 */
export default function ApprovalCard({ approval, onDecided }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(null);

  const isPending = approval.status === "pending";

  const decide = async (decision) => {
    setBusy(decision);
    const res = await ScheduledJobs.decideApproval(approval.id, decision);
    setBusy(null);

    if (!res.ok) {
      showToast(res.error || t("scheduledJobs.toast.approvalFailed"), "error");
      onDecided?.();
      return;
    }

    showToast(
      decision === "approve"
        ? t("scheduledJobs.toast.approvalApproved")
        : t("scheduledJobs.toast.approvalDenied"),
      "success"
    );
    onDecided?.();
  };

  const statusStyles = {
    approved: "text-green-400 light:text-green-600",
    denied: "text-red-400 light:text-red-600",
    expired: "text-zinc-400 light:text-slate-500",
    pending: "text-amber-400 light:text-amber-600",
  };

  return (
    <div className="border border-amber-500/30 light:border-amber-300 rounded-lg p-4 bg-amber-500/5 light:bg-amber-50/60 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-zinc-50 light:text-slate-950 break-all">
            {approval.toolName}
          </p>
          <p className="text-xs text-zinc-400 light:text-slate-600 mt-1 break-words">
            {approval.argsSummary}
          </p>
        </div>
        <span
          className={`text-xs font-medium uppercase tracking-wide shrink-0 flex items-center gap-1 ${
            statusStyles[approval.status] || statusStyles.pending
          }`}
        >
          {approval.status === "pending" && <Clock className="h-3.5 w-3.5" />}
          {approval.status === "approved" && (
            <CheckCircle className="h-3.5 w-3.5" />
          )}
          {approval.status === "denied" && <XCircle className="h-3.5 w-3.5" />}
          {t(`scheduledJobs.approvals.${approval.status}`)}
        </span>
      </div>

      <div className="flex items-center justify-between gap-3 flex-wrap">
        <span className="text-xs text-zinc-400 light:text-slate-600">
          {t("scheduledJobs.approvals.expiresAt")}:{" "}
          {moment(approval.expiresAt).format("lll")}
        </span>

        {isPending && (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => decide("deny")}
              disabled={!!busy}
              className="border-none h-8 px-4 rounded-lg bg-red-500/20 text-red-400 light:bg-red-100 light:text-red-600 text-sm font-medium hover:bg-red-500/30 light:hover:bg-red-200 transition-colors disabled:opacity-50 flex items-center gap-1.5"
            >
              <XCircle className="h-4 w-4" weight="bold" />
              {busy === "deny"
                ? t("scheduledJobs.approvals.denying")
                : t("scheduledJobs.approvals.deny")}
            </button>
            <button
              type="button"
              onClick={() => decide("approve")}
              disabled={!!busy}
              className="border-none h-8 px-4 rounded-lg bg-green-500/20 text-green-400 light:bg-green-100 light:text-green-700 text-sm font-medium hover:bg-green-500/30 light:hover:bg-green-200 transition-colors disabled:opacity-50 flex items-center gap-1.5"
            >
              <CheckCircle className="h-4 w-4" weight="bold" />
              {busy === "approve"
                ? t("scheduledJobs.approvals.approving")
                : t("scheduledJobs.approvals.approve")}
            </button>
          </div>
        )}
      </div>

      {approval.decisionNote && (
        <p className="text-xs text-zinc-400 light:text-slate-600 italic">
          {approval.decisionNote}
        </p>
      )}
    </div>
  );
}
