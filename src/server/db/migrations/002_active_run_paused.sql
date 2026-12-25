-- Treat paused Relay runs as active so a new prompt cannot collide until Retry, Skip, or Stop.
DROP INDEX IF EXISTS idx_one_active_run_per_thread;
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_run_per_thread
  ON runs(thread_id)
  WHERE status IN ('queued', 'running', 'waiting_steer', 'paused_on_error');
