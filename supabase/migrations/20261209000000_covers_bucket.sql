-- Migration: public `covers` storage bucket for manually set cover images.
--
-- The cover-store edge function downloads an image from a pasted URL and
-- uploads a copy here (with the service role key), so the cover no longer
-- depends on the original site. Anyone can read; only the service role can
-- write, so no insert/update policies are added.
--
-- Run this in the Supabase SQL Editor:
-- https://supabase.com/dashboard/project/plkygtcvjtvwgzfqvznv/sql/new

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'covers',
  'covers',
  true,
  10485760,
  ARRAY['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif']
)
ON CONFLICT (id) DO UPDATE
SET public = EXCLUDED.public,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;
