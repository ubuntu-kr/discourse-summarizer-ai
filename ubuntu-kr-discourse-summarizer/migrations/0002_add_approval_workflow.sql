ALTER TABLE posts ADD COLUMN status TEXT NOT NULL DEFAULT 'published';
ALTER TABLE posts ADD COLUMN post_type TEXT;
ALTER TABLE posts ADD COLUMN skip_reason TEXT;
ALTER TABLE posts ADD COLUMN post_text TEXT;
ALTER TABLE posts ADD COLUMN category_name TEXT;
ALTER TABLE posts ADD COLUMN discord_message_id TEXT;
ALTER TABLE posts ADD COLUMN reviewed_by TEXT;
ALTER TABLE posts ADD COLUMN published_at TEXT;
