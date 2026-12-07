import { SavedIndicator } from "@/components/AutosaveForm";

/**
 * Admin control for the workspace's UTC-day model spend budget.
 * An empty budget disables enforcement; the unknown-price policy chooses
 * whether unpriced models are denied or allowed (and flagged) at request time.
 */
export default function BudgetSettings({ workspace }) {
  const inputClass =
    "border-none bg-theme-settings-input-bg text-white placeholder:text-theme-settings-input-placeholder text-sm rounded-lg focus:outline-primary-button active:outline-primary-button outline-none block w-full p-2.5";

  return (
    <div className="flex flex-col gap-y-[16px]">
      <div className="flex flex-col gap-y-[8px]">
        <label htmlFor="dailyBudgetUsd" className="block input-label">
          Daily model budget (USD, UTC day)
          <SavedIndicator name="dailyBudgetUsd" />
        </label>
        <p className="text-white text-opacity-60 text-xs font-medium">
          Maximum model spend this workspace can incur between 00:00 UTC
          rollovers. Leave empty to disable the budget. Chats and agent runs
          reserve budget before starting and settle against real usage when
          streaming completes.
        </p>
        <input
          name="dailyBudgetUsd"
          type="number"
          min="0"
          step="0.01"
          defaultValue={workspace?.dailyBudgetUsd ?? ""}
          className={inputClass}
          placeholder="e.g. 5.00 — empty disables enforcement"
          autoComplete="off"
        />
      </div>

      <div className="flex flex-col gap-y-[8px]">
        <label htmlFor="budgetUnknownPolicy" className="block input-label">
          When a model has no fixed price
          <SavedIndicator name="budgetUnknownPolicy" />
        </label>
        <p className="text-white text-opacity-60 text-xs font-medium">
          Deny blocks requests for models missing from the fixed price table;
          Allow lets them through at $0 and flags them in the budget ledger.
        </p>
        <select
          name="budgetUnknownPolicy"
          defaultValue={workspace?.budgetUnknownPolicy ?? "deny"}
          className={inputClass}
        >
          <option value="deny">Deny the request</option>
          <option value="allow">Allow and flag in ledger</option>
        </select>
      </div>
    </div>
  );
}
