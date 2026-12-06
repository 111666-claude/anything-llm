-- AlterTable
ALTER TABLE "workspaces" ADD COLUMN "activePromptVersionId" INTEGER;

-- CreateTable
CREATE TABLE "workspace_prompt_versions" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "workspaceId" INTEGER NOT NULL,
    "version" INTEGER,
    "prompt" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "summary" TEXT,
    "createdBy" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" DATETIME,
    "rollbackOfId" INTEGER,
    CONSTRAINT "workspace_prompt_versions_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "workspace_prompt_versions_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "workspace_prompt_versions_workspaceId_status_idx" ON "workspace_prompt_versions"("workspaceId", "status");
