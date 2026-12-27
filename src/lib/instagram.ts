const IG_NON_PROFILE_PATHS = new Set([
  'p',
  'reel',
  'reels',
  'explore',
  'tv',
  'stories',
  'accounts',
  'direct',
]);

export interface InstagramPost {
  handle: string;
  username: string;
  imageUrl: string;
  postUrl: string;
  caption?: string;
}

interface TimelineEdgeNode {
  pk?: string;
  code?: string;
  display_uri?: string;
  caption?: { text?: string };
  user?: { username?: string };
}

interface TimelineConnection {
  edges?: Array<{ node?: TimelineEdgeNode }>;
}

interface EmbedMediaNode {
  id?: string;
  shortcode?: string;
  display_url?: string;
  display_resources?: Array<{ config_width?: number; src?: string }>;
  taken_at_timestamp?: number;
  edge_media_to_caption?: { edges?: Array<{ node?: { text?: string } }> };
}

const CACHE_TTL_MS = 30 * 60 * 1000;
const CACHE_MAX_ENTRIES = 500;
const FETCH_TIMEOUT_MS = 10000;

const profileCache = new Map<string, { expiresAt: number; post: InstagramPost }>();
const inFlightFetches = new Map<string, Promise<InstagramPost | null>>();

/**
 * Extracts unique Instagram profile handles from the markdown list.
 * Post/reel links are ignored; only profile URLs are returned.
 */
export function extractInstagramHandles(markdown: string): string[] {
  const seen = new Set<string>();
  const handles: string[] = [];

  const regex = /instagram\.com\/([A-Za-z0-9._]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(markdown)) !== null) {
    const handle = match[1].replace(/\.+$/, '');
    const key = handle.toLowerCase();
    if (!handle || IG_NON_PROFILE_PATHS.has(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    handles.push(handle);
  }

  return handles;
}

function hashSeed(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministically shuffles a list based on an arbitrary seed string.
 */
export function seededShuffle<T>(items: T[], seed: string): T[] {
  const random = mulberry32(hashSeed(seed));
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function findTimelineConnection(value: unknown): TimelineConnection | null {
  if (!value || typeof value !== 'object') return null;

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findTimelineConnection(item);
      if (found) return found;
    }
    return null;
  }

  const obj = value as Record<string, unknown>;
  const connection = obj.polaris_ordered_timeline_connection;
  if (
    connection &&
    typeof connection === 'object' &&
    Array.isArray((connection as TimelineConnection).edges)
  ) {
    return connection as TimelineConnection;
  }

  for (const child of Object.values(obj)) {
    const found = findTimelineConnection(child);
    if (found) return found;
  }
  return null;
}

/**
 * Parses an Instagram profile page and returns the newest post image.
 * Instagram embeds a `polaris_ordered_timeline_connection` payload in the
 * logged-out profile HTML. Pinned posts appear first, so we pick the node
 * with the largest media id (pk), which corresponds to the newest upload.
 */
export function parseLatestPostFromProfileHtml(
  html: string,
  handle: string
): InstagramPost | null {
  if (!html.includes('polaris_ordered_timeline_connection')) return null;

  const scriptRegex = /<script\b[^>]*\bdata-sjs\b[^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;

  while ((match = scriptRegex.exec(html)) !== null) {
    const raw = match[1];
    if (!raw.includes('polaris_ordered_timeline_connection')) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }

    const connection = findTimelineConnection(parsed);
    if (!connection?.edges?.length) continue;

    let bestNode: TimelineEdgeNode | null = null;
    let bestPk = BigInt(-1);

    for (const edge of connection.edges) {
      const node = edge?.node;
      if (!node?.display_uri || !node.pk) continue;
      let pk: bigint;
      try {
        pk = BigInt(node.pk);
      } catch {
        continue;
      }
      if (pk > bestPk) {
        bestPk = pk;
        bestNode = node;
      }
    }

    if (bestNode?.display_uri) {
      // A post on the profile can be a collaboration or tagged post whose
      // node.user points at a different account; keep the timeline owner.
      return {
        handle,
        username: handle,
        imageUrl: bestNode.display_uri,
        postUrl: bestNode.code
          ? `https://www.instagram.com/p/${bestNode.code}/`
          : `https://www.instagram.com/${handle}/`,
        caption: bestNode.caption?.text,
      };
    }
  }

  return null;
}

function pickEmbedImage(node: EmbedMediaNode): string | undefined {
  const resources = Array.isArray(node.display_resources)
    ? node.display_resources
    : [];
  // Prefer the ~640px rendition used by the marquee (small download, sharp
  // in a ~110px square). Fall back to the largest available image.
  const mid = resources.find(
    (r) => typeof r.config_width === 'number' && r.config_width >= 600 && r.config_width <= 800
  );
  const small = resources.find(
    (r) => typeof r.config_width === 'number' && r.config_width >= 300
  );
  const largest = [...resources]
    .filter((r) => typeof r.src === 'string' && r.src)
    .sort((a, b) => (b.config_width || 0) - (a.config_width || 0))[0];
  return (mid?.src || small?.src || largest?.src || node.display_url) as
    | string
    | undefined;
}

/**
 * Parses the public profile embed page. The embed works from datacenter IPs
 * (where the full profile page may be served as a JS-only shell) and includes
 * the profile's six most recent posts in an inline `contextJSON` payload.
 */
export function parseLatestPostFromEmbedHtml(
  html: string,
  handle: string
): InstagramPost | null {
  const marker = '"contextJSON":"';
  let searchFrom = 0;

  while (searchFrom < html.length) {
    const markerIndex = html.indexOf(marker, searchFrom);
    if (markerIndex === -1) return null;

    const start = markerIndex + marker.length;
    let end = start;
    while (end < html.length) {
      if (html[end] === '\\') {
        end += 2;
        continue;
      }
      if (html[end] === '"') break;
      end++;
    }
    if (end >= html.length) return null;
    searchFrom = end + 1;

    let payload: unknown;
    try {
      const contextString = JSON.parse(`"${html.slice(start, end)}"`);
      if (typeof contextString !== 'string') continue;
      payload = JSON.parse(contextString);
    } catch {
      continue;
    }

    const root =
      payload && typeof payload === 'object'
        ? (payload as Record<string, unknown>)
        : null;
    const context =
      root?.context && typeof root.context === 'object'
        ? (root.context as Record<string, unknown>)
        : root;
    const media = context?.graphql_media;
    if (!Array.isArray(media)) continue;

    let bestNode: EmbedMediaNode | null = null;
    let bestImage: string | undefined;
    let bestTimestamp = -Infinity;
    let bestPk = BigInt(-1);

    for (const item of media) {
      if (!item || typeof item !== 'object') continue;
      const rawNode =
        'shortcode_media' in item
          ? (item as { shortcode_media?: EmbedMediaNode }).shortcode_media
          : (item as EmbedMediaNode);
      if (!rawNode) continue;

      const image = pickEmbedImage(rawNode);
      if (!image) continue;

      const timestamp =
        typeof rawNode.taken_at_timestamp === 'number'
          ? rawNode.taken_at_timestamp
          : -Infinity;
      let pk = BigInt(-1);
      if (rawNode.id) {
        try {
          pk = BigInt(rawNode.id);
        } catch {
          // ignore malformed id
        }
      }

      if (
        timestamp > bestTimestamp ||
        (timestamp === bestTimestamp && pk > bestPk)
      ) {
        bestTimestamp = timestamp;
        bestPk = pk;
        bestNode = rawNode;
        bestImage = image;
      }
    }

    if (bestNode && bestImage) {
      const captionText =
        bestNode.edge_media_to_caption?.edges?.[0]?.node?.text;
      return {
        handle,
        username: handle,
        imageUrl: bestImage,
        postUrl: bestNode.shortcode
          ? `https://www.instagram.com/p/${bestNode.shortcode}/`
          : `https://www.instagram.com/${handle}/`,
        caption: captionText,
      };
    }
  }

  return null;
}

function buildEmbedHeaders(): HeadersInit {
  // Instagram serves server-rendered embed HTML (with posts) to mobile and
  // crawler user agents. Desktop Chrome receives a JS-only app shell instead.
  return {
    'user-agent':
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'en-US,en;q=0.9',
  };
}

function buildProfileHeaders(): HeadersInit {
  const headers: Record<string, string> = {
    'user-agent':
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'accept-language': 'en-US,en;q=0.9',
    'sec-ch-ua': '"Chromium";v="126", "Not:A-Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"macOS"',
    'sec-fetch-dest': 'document',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'none',
    'sec-fetch-user': '?1',
    'upgrade-insecure-requests': '1',
    'x-ig-app-id': '936619743392459',
  };

  const cookie = process.env.INSTAGRAM_COOKIE;
  const sessionId = process.env.INSTAGRAM_SESSION_ID;
  if (cookie) {
    headers.cookie = cookie;
  } else if (sessionId) {
    headers.cookie = `sessionid=${sessionId};`;
  }

  return headers;
}

function pruneCache() {
  if (profileCache.size <= CACHE_MAX_ENTRIES) return;
  const now = Date.now();
  profileCache.forEach((entry, key) => {
    if (entry.expiresAt <= now) profileCache.delete(key);
  });
  while (profileCache.size > CACHE_MAX_ENTRIES) {
    const oldestKey = profileCache.keys().next().value;
    if (oldestKey === undefined) break;
    profileCache.delete(oldestKey);
  }
}

/**
 * Fetches the most recent post image for a public Instagram profile.
 * Results (and failures) are cached briefly to avoid hitting Instagram
 * repeatedly while the marquee is used.
 */
export async function fetchLatestInstagramPost(
  handle: string
): Promise<InstagramPost | null> {
  const key = handle.toLowerCase();
  const cached = profileCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.post;
  }

  const pending = inFlightFetches.get(key);
  if (pending) return pending;

  const task = (async (): Promise<InstagramPost | null> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    try {
      const encodedHandle = encodeURIComponent(handle);

      // 1. Preferred: the public profile embed endpoint. This works from
      // serverless/datacenter IPs where the full profile page is often a
      // JS-only shell without embedded posts.
      try {
        const embedResponse = await fetch(
          `https://www.instagram.com/${encodedHandle}/embed/`,
          {
            headers: buildEmbedHeaders(),
            redirect: 'follow',
            cache: 'no-store',
            signal: controller.signal,
          }
        );

        if (embedResponse.ok) {
          const embedHtml = await embedResponse.text();
          const embedPost = parseLatestPostFromEmbedHtml(embedHtml, handle);
          if (embedPost) {
            profileCache.set(key, {
              expiresAt: Date.now() + CACHE_TTL_MS,
              post: embedPost,
            });
            pruneCache();
            return embedPost;
          }
        } else {
          console.warn(
            `[Instagram] ${handle}: embed HTTP ${embedResponse.status}`
          );
        }
      } catch (embedError) {
        if (
          embedError instanceof Error &&
          embedError.name === 'AbortError' &&
          controller.signal.aborted
        ) {
          throw embedError;
        }
        console.warn(`[Instagram] ${handle}: embed fetch failed`, embedError);
      }

      // 2. Fallback: the regular profile page's data-sjs timeline payload.
      const response = await fetch(
        `https://www.instagram.com/${encodedHandle}/`,
        {
          headers: buildProfileHeaders(),
          redirect: 'follow',
          cache: 'no-store',
          signal: controller.signal,
        }
      );

      if (!response.ok) {
        console.warn(`[Instagram] ${handle}: HTTP ${response.status}`);
        return null;
      }

      const finalUrl = response.url || '';
      if (finalUrl.includes('/accounts/login')) {
        console.warn(`[Instagram] ${handle}: redirected to login`);
        return null;
      }

      const html = await response.text();
      const post = parseLatestPostFromProfileHtml(html, handle);
      if (!post) {
        console.warn(
          `[Instagram] ${handle}: could not find timeline posts (${html.length} chars)`
        );
        return null;
      }

      profileCache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, post });
      pruneCache();
      return post;
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        console.warn(`[Instagram] ${handle}: request timed out`);
      } else {
        console.warn(`[Instagram] ${handle}: fetch failed`, error);
      }
      return null;
    } finally {
      clearTimeout(timeout);
      inFlightFetches.delete(key);
    }
  })();

  inFlightFetches.set(key, task);
  return task;
}

/**
 * Deterministically picks random profiles for a seed and resolves the latest
 * post from each, backfilling with the next profiles if some fail.
 */
export async function getSeededLatestPosts(
  handles: string[],
  seed: string,
  count: number
): Promise<InstagramPost[]> {
  const target = Math.min(count, handles.length);
  if (target === 0) return [];

  const ordered = seededShuffle(handles, seed);
  const posts: InstagramPost[] = [];
  let cursor = 0;

  while (posts.length < target && cursor < ordered.length) {
    const need = target - posts.length;
    const batch = ordered.slice(cursor, cursor + need);
    cursor += batch.length;

    const resolved = await Promise.all(batch.map(fetchLatestInstagramPost));
    for (const post of resolved) {
      if (post) posts.push(post);
    }
  }

  return posts;
}
