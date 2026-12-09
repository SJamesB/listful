import { createClient } from 'npm:@supabase/supabase-js@2';

// Copies an image from another site into this project's public `covers`
// storage bucket, so a manually set cover keeps working even if the original
// site removes, moves or blocks the image.
//
// Request body:  { url: string, folder?: string }
// Response:      { cover_url: string }  public URL of the stored copy
//                { error: string }      the URL isn't a reachable image
//
// The download happens here rather than in the browser, so the source site's
// CORS and hotlink rules don't apply. `url` may also be a data:image/... URL
// (what copying an image on a phone often gives); it is decoded and stored.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const BUCKET = 'covers';
const MAX_BYTES = 10 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
const FOLDER_RE = /^[a-z0-9_-]{1,40}$/;
const DATA_URL_RE = /^data:image\/[a-z0-9.+-]+;base64,([a-z0-9+/=\s]+)$/i;

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64.replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function respond(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

// Identify the image from its first bytes: many hosts send a generic or wrong
// Content-Type, and a page that isn't an image must be refused.
function sniffImage(bytes: Uint8Array): { ext: string; type: string } | null {
  const at = (i: number, ...sig: number[]) => sig.every((b, j) => bytes[i + j] === b);
  const ascii = (i: number, s: string) => at(i, ...[...s].map((c) => c.charCodeAt(0)));
  if (at(0, 0xff, 0xd8, 0xff)) return { ext: 'jpg', type: 'image/jpeg' };
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return { ext: 'png', type: 'image/png' };
  if (ascii(0, 'GIF8')) return { ext: 'gif', type: 'image/gif' };
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return { ext: 'webp', type: 'image/webp' };
  if (ascii(4, 'ftypavif') || ascii(4, 'ftypavis')) return { ext: 'avif', type: 'image/avif' };
  return null;
}

// Refuse obvious local/private targets so the function can't be used to probe
// Supabase's own network.
function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local')) return true;
  if (h.includes(':')) return h === '::1' || /^(fc|fd|fe80)/.test(h) || h.startsWith('::ffff:');
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

async function readCapped(res: Response): Promise<Uint8Array> {
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_BYTES) {
      await reader.cancel();
      throw new Error('That image is too large (over 10 MB).');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

class InputError extends Error {
  status: number;
  constructor(message: string, status = 422) {
    super(message);
    this.status = status;
  }
}

// Returns the image bytes for an http(s) or data:image URL, or throws an
// InputError with a message fit to show the user.
async function loadImageBytes(raw: string): Promise<Uint8Array> {
  const dataMatch = raw.match(DATA_URL_RE);
  if (dataMatch) {
    const bytes = decodeBase64(dataMatch[1]);
    if (bytes.length > MAX_BYTES) throw new InputError('That image is too large (over 10 MB).');
    return bytes;
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new InputError('Send { url } with a valid web address.', 400);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new InputError('Only http and https links can be used.', 400);
  }
  if (isPrivateHost(url.hostname)) throw new InputError("That address isn't allowed.", 400);

  let res: Response;
  try {
    res = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        // Some hosts refuse requests that don't look like a browser.
        'User-Agent': 'Mozilla/5.0 (compatible; ListfulCoverFetcher/1.0)',
        Accept: 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8',
      },
    });
  } catch (err) {
    throw new InputError(`Couldn't download that link (${err instanceof Error ? err.message : String(err)}).`);
  }
  if (!res.ok) throw new InputError(`The site returned ${res.status} for that link.`);
  try {
    return await readCapped(res);
  } catch (err) {
    throw new InputError(err instanceof Error ? err.message : String(err));
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return respond({ error: 'POST only' }, 405);

  let raw: string;
  let folder = 'misc';
  try {
    const body = await req.json();
    raw = String(body?.url ?? '').trim();
    if (body?.folder != null) folder = String(body.folder);
  } catch {
    return respond({ error: 'Send { url } with a valid web address.' }, 400);
  }
  if (!FOLDER_RE.test(folder)) return respond({ error: 'Invalid folder' }, 400);

  let bytes: Uint8Array;
  try {
    bytes = await loadImageBytes(raw);
  } catch (err) {
    if (err instanceof InputError) return respond({ error: err.message }, err.status);
    throw err;
  }

  const image = sniffImage(bytes);
  if (!image) {
    return respond({
      error: "That link isn't an image. Copy the image's own address (long-press the picture), not the page it's on.",
    }, 422);
  }

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false },
  });
  const path = `${folder}/${crypto.randomUUID()}.${image.ext}`;
  const { error } = await db.storage.from(BUCKET).upload(path, bytes, {
    contentType: image.type,
    cacheControl: '31536000',
    upsert: false,
  });
  if (error) return respond({ error: `Couldn't store the image: ${error.message}` }, 500);

  const { data } = db.storage.from(BUCKET).getPublicUrl(path);
  return respond({ cover_url: data.publicUrl });
});
