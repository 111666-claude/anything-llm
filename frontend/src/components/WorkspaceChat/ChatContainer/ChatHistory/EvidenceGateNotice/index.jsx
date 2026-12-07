import { memo } from "react";
import { Warning } from "@phosphor-icons/react";
import { useTranslation } from "react-i18next";

/**
 * Visible evidence-threshold notice rendered on an assistant message whose
 * turn was blocked by the workspace evidence gate. The reserved answer text
 * itself carries the full explanation; this card repeats the stable reason
 * codes/messages and the top conflicting sources so the outcome is impossible
 * to miss in the chat transcript and after reload.
 *
 * Returns null for verified / bypassed turns and for messages without a
 * gate report.
 */
const EvidenceGateNotice = memo(function EvidenceGateNotice({ report }) {
  const { t } = useTranslation();
  if (!report || report.status !== "insufficient") return null;

  const reasons = Array.isArray(report.reasons) ? report.reasons : [];
  const blockingContradictions = (report.contradictions || []).filter(
    (contradiction) => contradiction.blocking
  );

  return (
    <div
      role="alert"
      data-testid="evidence-gate-notice"
      className="my-2 rounded-lg border border-amber-400/30 bg-amber-500/10 p-3 text-amber-100 light:border-amber-600/30 light:bg-amber-50 light:text-amber-900"
    >
      <div className="flex items-center gap-2 text-sm font-semibold">
        <Warning
          className="h-4 w-4 shrink-0 text-amber-400 light:text-amber-600"
          weight="fill"
        />
        <span>{t("chat.evidenceGate.blocked_title")}</span>
      </div>

      {reasons.length > 0 && (
        <ul className="mt-1.5 flex list-disc flex-col gap-1 pl-6 text-xs leading-5">
          {reasons.map((reason, index) => (
            <li key={`${reason.code}-${index}`}>{reason.message}</li>
          ))}
        </ul>
      )}

      {blockingContradictions.length > 0 && (
        <div className="mt-2 flex flex-col gap-1.5">
          {blockingContradictions.slice(0, 2).map((contradiction) => (
            <div
              key={contradiction.id}
              className="rounded-md bg-black/10 p-2 text-[11px] leading-4 light:bg-amber-100/70"
            >
              <p className="!m-0 font-semibold">
                {contradiction.sourceA.title || contradiction.sourceA.identity}
              </p>
              <p className="!m-0 opacity-90">
                “{contradiction.sourceA.excerpt}”
              </p>
              <p className="!m-0 mt-1 font-semibold">
                {contradiction.sourceB.title || contradiction.sourceB.identity}
              </p>
              <p className="!m-0 opacity-90">
                “{contradiction.sourceB.excerpt}”
              </p>
            </div>
          ))}
        </div>
      )}

      <p className="!m-0 mt-2 text-[11px] opacity-80">
        {t("chat.evidenceGate.blocked_hint")}
      </p>
    </div>
  );
});

export default EvidenceGateNotice;
