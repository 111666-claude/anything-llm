-- Memory retention (optional TTL) + per-user memory opt-out.
--
-- Semantics:
--   * memories.expires_at NULL  -> retained indefinitely. This is the default
--     for every pre-existing row, so migrating never makes old memories vanish.
--   * memories.expires_at <= now -> expired: excluded from prompt injection and
--     extraction context, flagged in the management list, and deleted by the
--     retryable background cleanup sweep.
--   * memories.retention_days records the retention policy applied to a row so
--     the UI and the "extend" action can show/restore it.
--   * users.memory_enabled NULL -> inherit the global memory_enabled setting;
--     0/false -> that user has disabled memory personalization for themselves.

ALTER TABLE "memories" ADD COLUMN "expires_at" DATETIME;

ALTER TABLE "memories" ADD COLUMN "retention_days" INTEGER;

ALTER TABLE "users" ADD COLUMN "memory_enabled" BOOLEAN;

-- Supports the time-based cleanup scan (expires_at IS NOT NULL AND expires_at <= ?).
CREATE INDEX "memories_expires_at_idx" ON "memories"("expires_at");
