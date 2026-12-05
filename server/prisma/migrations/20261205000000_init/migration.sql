-- CreateTable
CREATE TABLE "scheduled_job_tool_approvals" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "runId" INTEGER NOT NULL,
    "toolName" TEXT NOT NULL,
    "argsSummary" TEXT NOT NULL,
    "argsJson" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "expiresAt" DATETIME NOT NULL,
    "decidedAt" DATETIME,
    "decidedBy" INTEGER,
    "decisionNote" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "scheduled_job_tool_approvals_runId_fkey" FOREIGN KEY ("runId") REFERENCES "scheduled_job_runs" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "scheduled_job_tool_approvals_runId_idx" ON "scheduled_job_tool_approvals"("runId");

-- CreateIndex
CREATE INDEX "scheduled_job_tool_approvals_status_expiresAt_idx" ON "scheduled_job_tool_approvals"("status", "expiresAt");
