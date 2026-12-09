import { createClient } from '@supabase/supabase-js';

export const SUPABASE_URL = 'https://plkygtcvjtvwgzfqvznv.supabase.co';
const SUPABASE_KEY = 'sb_publishable_IQ52TacbLUs2ZCGnoz-AUg_9TPRTHYU';

export const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
  },
});

// This project's Data API has a "Max Rows" setting of 1000, which silently
// clamps any single request's result — including one with an explicit
// larger .limit() — to 1000 rows. Queries that can exceed that (e.g. the
// full dead_shows or dead_songs tables) need to page through with .range()
// instead of trusting a single request to return everything.
const MAX_ROWS_PER_REQUEST = 1000;

export async function fetchAllRows<T>(
  fetchPage: (from: number, to: number) => PromiseLike<{ data: T[] | null }>,
): Promise<T[]> {
  const all: T[] = [];
  let offset = 0;
  for (;;) {
    const { data } = await fetchPage(offset, offset + MAX_ROWS_PER_REQUEST - 1);
    const page = data ?? [];
    all.push(...page);
    if (page.length < MAX_ROWS_PER_REQUEST) return all;
    offset += MAX_ROWS_PER_REQUEST;
  }
}

export type Frequency = 'daily' | 'weekly' | 'monthly';

export interface RecurringTask {
  id: string;
  name: string;
  active: boolean;
  sort_order: number;
  frequency: Frequency;
  emoji: string | null;
}

// Public URL prefix of the `covers` storage bucket (see the cover-store edge
// function): covers stored here are our own copies and need no re-upload.
export const COVERS_BUCKET_URL = `${SUPABASE_URL}/storage/v1/object/public/covers/`;

// Copies an image from another site into the `covers` bucket and returns the
// stored copy's public URL, so the cover keeps working if the original goes.
// `folder` groups files by list (e.g. 'library'). Already-stored URLs are
// returned unchanged.
export async function storeCoverImage(url: string, folder: string): Promise<string> {
  if (url.startsWith(COVERS_BUCKET_URL)) return url;
  const { data, error } = await supabase.functions.invoke('cover-store', { body: { url, folder } });
  if (error) {
    // Non-2xx: the function's { error } message is in the response body.
    const context = (error as { context?: Response }).context;
    const body = context && typeof context.json === 'function' ? await context.json().catch(() => null) : null;
    throw new Error(body?.error ?? error.message);
  }
  if (data?.error) throw new Error(data.error);
  if (!data?.cover_url) throw new Error('No image URL came back from the server.');
  return data.cover_url as string;
}
