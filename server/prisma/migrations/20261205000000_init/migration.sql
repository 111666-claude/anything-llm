-- AlterTable: immutable document-version identity for citations.
-- Nullable so rows embedded before this upgrade keep working until they are
-- re-embedded; null version fields mean "legacy, version unknown".
ALTER TABLE "workspace_documents" ADD COLUMN "versionId" TEXT;
ALTER TABLE "workspace_documents" ADD COLUMN "contentHash" TEXT;
ALTER TABLE "workspace_documents" ADD COLUMN "versionCreatedAt" DATETIME;
