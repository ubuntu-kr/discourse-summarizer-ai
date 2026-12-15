-- Backfill legacy pre-approval posts so they are never treated as pending or stuck
UPDATE posts
SET status = 'published',
    published_at = COALESCE(published_at, created_at)
WHERE post_text IS NULL
   OR (status = 'published' AND published_at IS NULL);
