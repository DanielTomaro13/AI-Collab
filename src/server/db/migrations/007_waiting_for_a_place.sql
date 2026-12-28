-- When an agent began to wait for a free place and when it got one. Both stay empty for a step that
-- did not have to wait, like every step stored before.
ALTER TABLE messages ADD COLUMN queued_at INTEGER;
ALTER TABLE messages ADD COLUMN got_place_at INTEGER;
