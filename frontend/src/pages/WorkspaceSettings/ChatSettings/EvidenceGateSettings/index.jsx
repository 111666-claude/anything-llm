import { useState } from "react";
import { useTranslation } from "react-i18next";
import Toggle from "@/components/lib/Toggle";
import { SavedIndicator, useAutosaveForm } from "@/components/AutosaveForm";

/**
 * Workspace-level configuration for the evidence threshold gate
 * (server/utils/evidenceGate).
 *
 * The switch is submitted through a hidden named input so turning the policy
 * OFF is always persisted (an unchecked checkbox is omitted from FormData).
 * The threshold is the minimum share of key conclusions that must be traceable
 * to the fragments actually sent to the model.
 */
export default function EvidenceGateSettings({ workspace }) {
  const { t } = useTranslation();
  const { markDirty, save } = useAutosaveForm();

  const initialEnabled =
    workspace?.evidenceGateEnabled === true ||
    workspace?.evidenceGateEnabled === "true";
  const initialThreshold = (() => {
    const parsed = Number.parseFloat(workspace?.evidenceGateThreshold);
    if (!Number.isFinite(parsed)) return 0.75;
    return Math.min(1, Math.max(0, parsed));
  })();

  const [enabled, setEnabled] = useState(initialEnabled);
  const [threshold, setThreshold] = useState(initialThreshold);

  const handleToggle = (checked) => {
    setEnabled(checked);
    markDirty("evidenceGateEnabled");
    save();
  };

  return (
    <div className="flex flex-col gap-y-[16px]">
      <div className="flex items-start justify-between gap-4">
        <div className="flex flex-col gap-y-[4px]">
          <label className="block input-label">
            {t("chat.evidenceGate.title")}
            <SavedIndicator name="evidenceGateEnabled" />
          </label>
          <p className="text-white text-opacity-60 text-xs font-medium max-w-[560px]">
            {t("chat.evidenceGate.description")}
          </p>
        </div>
        <Toggle
          size="md"
          enabled={enabled}
          onChange={handleToggle}
          className="mt-1 shrink-0"
        />
        <input
          type="hidden"
          name="evidenceGateEnabled"
          value={enabled ? "true" : "false"}
        />
      </div>

      <div
        className={`flex flex-col gap-y-[8px] transition-opacity ${
          enabled ? "" : "opacity-50 pointer-events-none"
        }`}
      >
        <div className="flex items-center justify-between gap-4">
          <label htmlFor="evidenceGateThreshold" className="block input-label">
            {t("chat.evidenceGate.threshold_title")}
            <SavedIndicator name="evidenceGateThreshold" />
          </label>
          <span className="text-xs font-semibold text-primary-button tabular-nums">
            {Math.round(threshold * 100)}%
          </span>
        </div>
        <p className="text-white text-opacity-60 text-xs font-medium">
          {t("chat.evidenceGate.threshold_desc")}
        </p>
        <input
          id="evidenceGateThreshold"
          name="evidenceGateThreshold"
          type="range"
          min="0"
          max="1"
          step="0.05"
          value={threshold}
          disabled={!enabled}
          onChange={(e) => setThreshold(Number.parseFloat(e.target.value))}
          className="w-full max-w-[420px] accent-green-400 cursor-pointer"
        />
        <p className="text-white text-opacity-40 text-[11px]">
          {t("chat.evidenceGate.threshold_hint")}
        </p>
      </div>
    </div>
  );
}
