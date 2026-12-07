-- Evidence threshold gate (per-workspace opt-in).
-- Defaults keep every existing workspace on the original behavior.
ALTER TABLE "workspaces" ADD COLUMN "evidenceGateEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "workspaces" ADD COLUMN "evidenceGateThreshold" REAL NOT NULL DEFAULT 0.75;
