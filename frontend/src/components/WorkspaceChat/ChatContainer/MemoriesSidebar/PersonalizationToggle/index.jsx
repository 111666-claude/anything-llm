import { useEffect, useState } from "react";
import { SimpleToggleSwitch } from "@/components/lib/Toggle";
import { useTranslation } from "react-i18next";
import Admin from "@/models/admin";
import { useMemoriesContext } from "../MemoriesContext";

export default function PersonalizationToggle() {
  const {
    canToggle,
    enabled,
    setEnabled,
    autoExtraction,
    setAutoExtraction,
    retentionDays,
    setRetentionDays,
    preferences,
    handleUpdateUserMemoryEnabled,
    loadingEnabled,
  } = useMemoriesContext();
  const { t } = useTranslation();

  const [userToggle, setUserToggle] = useState(true);
  const [savingUserToggle, setSavingUserToggle] = useState(false);
  const [retentionInput, setRetentionInput] = useState(String(retentionDays));
  const [savingRetention, setSavingRetention] = useState(false);

  useEffect(() => {
    // null (inherit global) and true both mean personalization is on.
    setUserToggle(preferences?.userMemoryEnabled !== false);
  }, [preferences?.userMemoryEnabled]);

  useEffect(() => {
    setRetentionInput(String(retentionDays));
  }, [retentionDays]);

  async function handleToggle(checked) {
    const value = checked ? "true" : "false";
    const { success } = await Admin.updateSystemPreferences({
      memory_enabled: value,
    });
    if (!success) return;
    setEnabled(checked);
  }

  async function handleAutoExtractionToggle(checked) {
    const value = checked ? "true" : "false";
    const { success } = await Admin.updateSystemPreferences({
      memory_auto_extraction: value,
    });
    if (!success) return;
    setAutoExtraction(checked);
  }

  async function handleUserToggle(checked) {
    setUserToggle(checked); // optimistic
    setSavingUserToggle(true);
    const ok = await handleUpdateUserMemoryEnabled(checked);
    setSavingUserToggle(false);
    if (!ok) setUserToggle(!checked);
  }

  async function handleRetentionSave() {
    const days = Number(retentionInput);
    if (!Number.isInteger(days) || days < 0 || days > 3650) return;
    setSavingRetention(true);
    const { success } = await Admin.updateSystemPreferences({
      memory_retention_days: String(days),
    });
    setSavingRetention(false);
    if (success) setRetentionDays(days);
    else setRetentionInput(String(retentionDays));
  }

  // Non-admin users only get their own user-level opt-out; system-wide
  // switches are admin-only.
  if (!canToggle) {
    if (loadingEnabled) return null;
    return (
      <div className="shrink-0 bg-zinc-900 light:bg-white light:border light:border-slate-300 rounded-2xl p-4 space-y-3">
        <div className="flex items-start gap-3">
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium text-zinc-50 light:text-slate-900">
              {t("chat_window.memories.user_toggle.label")}
            </p>
            <p className="text-xs leading-4 text-zinc-400 light:text-slate-500">
              {t("chat_window.memories.user_toggle.description")}
            </p>
          </div>
          <SimpleToggleSwitch
            size="md"
            enabled={userToggle}
            onChange={handleUserToggle}
            disabled={savingUserToggle}
          />
        </div>
      </div>
    );
  }

  if (loadingEnabled) return null;

  return (
    <div className="shrink-0 bg-zinc-900 light:bg-white light:border light:border-slate-300 rounded-2xl p-4 space-y-3">
      <div className="flex items-start gap-3">
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium text-zinc-50 light:text-slate-900">
            {t("chat_window.memories.toggle.label")}
          </p>
          <p className="text-xs leading-4 text-zinc-400 light:text-slate-500">
            {t("chat_window.memories.toggle.description")}
          </p>
        </div>
        <SimpleToggleSwitch
          size="md"
          enabled={enabled}
          onChange={handleToggle}
        />
      </div>
      {enabled && (
        <div className="flex items-start gap-3 pt-2 border-t border-zinc-800 light:border-slate-200">
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium text-zinc-50 light:text-slate-900">
              {t("chat_window.memories.auto_extraction.label")}
            </p>
            <p className="text-xs leading-4 text-zinc-400 light:text-slate-500">
              {t("chat_window.memories.auto_extraction.description")}
            </p>
          </div>
          <SimpleToggleSwitch
            size="md"
            enabled={autoExtraction}
            onChange={handleAutoExtractionToggle}
          />
        </div>
      )}
      {enabled && (
        <div className="flex items-center gap-3 pt-2 border-t border-zinc-800 light:border-slate-200">
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium text-zinc-50 light:text-slate-900">
              {t("chat_window.memories.retention.label")}
            </p>
            <p className="text-xs leading-4 text-zinc-400 light:text-slate-500">
              {t("chat_window.memories.retention.description")}
            </p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <input
              type="number"
              min={0}
              max={3650}
              value={retentionInput}
              onChange={(e) => setRetentionInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleRetentionSave();
              }}
              className="w-16 rounded-md border border-zinc-700 light:border-slate-300 bg-zinc-800 light:bg-white px-2 py-1 text-sm text-zinc-50 light:text-slate-900 outline-none focus:border-sky-500"
            />
            <button
              type="button"
              onClick={handleRetentionSave}
              disabled={savingRetention}
              className="rounded-md bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white text-xs font-medium px-2.5 py-1.5 border-none cursor-pointer"
            >
              {t("chat_window.memories.retention.save")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
