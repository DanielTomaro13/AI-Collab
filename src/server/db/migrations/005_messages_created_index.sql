-- Seven-day totals per provider read recent answers only, not every message ever stored.
CREATE INDEX IF NOT EXISTS idx_messages_answers_created ON messages(created_at) WHERE role = 'assistant';
