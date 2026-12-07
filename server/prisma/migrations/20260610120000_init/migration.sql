-- AlterTable: per-workspace daily model budget settings
ALTER TABLE "workspaces" ADD COLUMN "dailyBudgetUsd" REAL;
ALTER TABLE "workspaces" ADD COLUMN "budgetUnknownPolicy" TEXT DEFAULT 'deny';

-- CreateTable: append-only daily budget ledger
CREATE TABLE "workspace_budget_ledger" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "workspace_id" INTEGER NOT NULL,
    "budget_date" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "provider" TEXT,
    "model" TEXT,
    "status" TEXT NOT NULL DEFAULT 'reserved',
    "reserved_usd" REAL NOT NULL,
    "settled_usd" REAL,
    "flags" TEXT,
    "prompt_tokens" INTEGER,
    "completion_tokens" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settledAt" DATETIME,
    CONSTRAINT "workspace_budget_ledger_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "workspace_budget_ledger_request_id_key" ON "workspace_budget_ledger"("request_id");

-- CreateIndex
CREATE INDEX "workspace_budget_ledger_workspace_id_budget_date_idx" ON "workspace_budget_ledger"("workspace_id", "budget_date");
