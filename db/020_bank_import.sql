ALTER TABLE spendings ADD COLUMN IF NOT EXISTS source text;
ALTER TABLE spendings ADD COLUMN IF NOT EXISTS import_hash text;
CREATE UNIQUE INDEX IF NOT EXISTS spendings_owner_hash_idx ON spendings (owner_id, import_hash);
CREATE TABLE IF NOT EXISTS category_rules (owner_id text NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE, pattern text NOT NULL, category text NOT NULL, PRIMARY KEY (owner_id, pattern));
