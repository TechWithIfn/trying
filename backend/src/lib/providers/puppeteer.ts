import type {
  ResolverResult,
  MediaItem,
  InstagramContentType,
  Author,
  ResolveProgressCallback,
  ResolveCallOptions,
  ResolveDiagnostics,
  ResolutionState,
} from "../types.js";
import { existsSync } from "node:fs";
import { BaseProvider, isCdnMediaHost, isPrivateOrReservedHost } from "./base.js";
import { createError, isConnectionLostError, isTimeoutError, AppError } from "../errors.js";
import { logger } from "../logger.js";
import { decodeHtmlEntities } from "../text.js";
import { readBoundedInt } from "../env.js";
import {
  getInstagramSessionCookie,
  isInstagramSessionConfigured,
  parseSessionCookies,
} from "../instagram-session.js";
import { isDraining, registerCleanup } from "../shutdown.js";
import { getGate } from "../capacity.js";
import type { Lease } from "../capacity.js";
import { inc } from "../metrics.js";

/** Abort reasons. Distinct objects so callers can tell the cases apart. */
const DEADLINE_REASON = { kind: "resolve-deadline" } as const;
const CLIENT_GONE_REASON = { kind: "client-gone" } as const;

let pptr: typeof import("puppeteer") | null = null;

async function getPuppeteer() {
  if (!pptr) {
    pptr = await import("puppeteer");
  }
  return pptr;
}

/**
 * Puppeteer's downloaded Chrome is often missing on a fresh machine. The
 * installed Chrome or Edge is enough to open the public reel page, so a
 * missing browser cache must not become "service unavailable".
 */
function localBrowserExecutable(): string | undefined {
  const fromEnv = process.env.PUPPETEER_EXECUTABLE_PATH?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const localApp = process.env.LOCALAPPDATA || "";
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          localApp ? `${localApp}\\Google\\Chrome\\Application\\chrome.exe` : "",
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          ]
        : ["/usr/bin/google-chrome-stable", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  return candidates.find((candidate) => candidate.length > 0 && existsSync(candidate));
}

/**
 * Serverless detection: Vercel sets VERCEL=1 automatically. PUPPETEER_RUNTIME
 * allows an explicit override ("serverless" | "local"); otherwise auto-detect.
 */
export function isServerlessRuntime(): boolean {
  const override = (process.env.PUPPETEER_RUNTIME || "").toLowerCase();
  if (override === "serverless") return true;
  if (override === "local") return false;
  return Boolean(process.env.VERCEL);
}

const NAVIGATION_TIMEOUT_MS = 15_000;
const DATA_WAIT_TIMEOUT_MS = 5_000;

/**
 * Bounded page concurrency lives in the central capacity registry
 * (`getGate("puppeteer")`), which reads MAX_CONCURRENT_PAGES /
 * PUPPETEER_QUEUE_WAIT_MS / PUPPETEER_STALE_MS. See acquirePageSlot().
 */

/** Hard ceiling on one browser resolve, independent of any inner timeout. */
export const RESOLVE_DEADLINE_MS = readBoundedInt("PUPPETEER_RESOLVE_DEADLINE_MS", 45_000, 5_000, 300_000);

/**
 * Bound on one Chromium launch. Cold serverless launches are slow (tens of
 * seconds) but a hung spawn must fail fast with a retryable error instead of
 * pinning the waiter — and its page slot — until the provider deadline. Must
 * stay below RESOLVE_DEADLINE_MS so page work keeps a useful remainder.
 */
export const LAUNCH_TIMEOUT_MS = readBoundedInt("PUPPETEER_LAUNCH_TIMEOUT_MS", 30_000, 5_000, 120_000);

/** How long to wait for a free page slot before refusing the resolve. */
const PAGE_SLOT_QUEUE_MS = readBoundedInt("PUPPETEER_QUEUE_WAIT_MS", 8_000, 0, 60_000);

/** How long an idle browser is kept warm before it is closed to free memory. */
const BROWSER_IDLE_TTL_MS = readBoundedInt("PUPPETEER_BROWSER_IDLE_TTL_MS", 120_000, 10_000, 900_000);

/**
 * Never buffer more than this from a single intercepted API response. A real
 * media payload is tens of KB; a 4 MB ceiling is generous and keeps one odd
 * response from turning into a memory spike.
 */
const MAX_INTERCEPT_BODY_BYTES = readBoundedInt(
  "PUPPETEER_MAX_INTERCEPT_BODY_BYTES",
  4 * 1024 * 1024,
  64 * 1024,
  32 * 1024 * 1024
);

/**
 * Third-party surfaces Instagram loads that are never a media source: pixel/
 * analytics beacons, tag managers, ad SDKs. Blocking them removes real bytes
 * and background work without touching any Instagram or fbcdn host, so media
 * extraction is unaffected.
 */
const UNNECESSARY_RESOURCE_RE =
  /googletagmanager|google-analytics|analytics\.js|\/gpt\/|doubleclick|facebook\.net\/tr|connect\.facebook|adservice\.google|pagead2\.googlesyndication|hotjar|mixpanel|amplitude|bugsnag|sentry\.io|\/rsrc\.php|\/z\.gif|\/px\.gif/i;

/** Hosts that serve media or media metadata must never be blocked. */
const MEDIA_HOST_RE = /(^|\.)(fbcdn\.net|cdninstagram\.com|instagram\.com|facebook\.com|fb\.com)$/i;

export function isUnnecessaryResource(url: string, resourceType: string): boolean {
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  // Media-bearing hosts are never blocked, whatever the path looks like.
  if (MEDIA_HOST_RE.test(host)) return false;
  if (resourceType === "font" || resourceType === "stylesheet") return true;
  return UNNECESSARY_RESOURCE_RE.test(url);
}

/**
 * Only Instagram's own API surfaces can carry media JSON. Buffering every JSON
 * response on the page (feature flags, manifests, static config) cost time and
 * memory on each resolve for no extraction value.
 */
const MEDIA_API_PATH_RE = /(\/api\/|\/graphql|web\/api\/v1)/i;

export function isMediaBearingApiUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (!MEDIA_HOST_RE.test(parsed.hostname)) return false;
  return MEDIA_API_PATH_RE.test(parsed.pathname);
}

/**
 * Interception phase. `hydrate` covers navigation and initial hydration:
 * only fonts and clearly-unnecessary third-party requests are blocked, so
 * Instagram CSS, images, and every API/CDN surface load normally. `optimize`
 * additionally blocks stylesheets and non-story images to save bandwidth —
 * entered ONLY after the browser itself captured a video candidate.
 */
export type InterceptionPhase = "hydrate" | "optimize";

/**
 * Whether the interception handler must abort this request. Pure and
 * unit-tested. Safety rules, in order:
 *
 * - document/media/video/websocket/xhr/fetch/manifest/other are NEVER
 *   aborted: they carry navigation, delivery, API, or page-protocol traffic
 *   that hydration may require. Scripts load EXCEPT when the URL matches the
 *   third-party ad/analytics blocklist on a non-media host (Instagram's own
 *   scripts are exempt by MEDIA_HOST_RE, so hydration can never lose app
 *   code — only DoubleClick-style tag managers and beacons are dropped).
 * - fonts are always safe to drop (never affect media extraction).
 * - third-party analytics/ads are always safe to drop.
 * - stylesheets and (non-story) images are dropped ONLY in `optimize`
 *   phase, i.e. after media was captured — never during hydration.
 */
export function shouldAbortRequest(
  url: string,
  resourceType: string,
  phase: InterceptionPhase,
  isStory: boolean
): boolean {
  if (
    resourceType === "document" ||
    resourceType === "media" ||
    resourceType === "video" ||
    resourceType === "websocket" ||
    resourceType === "xhr" ||
    resourceType === "fetch" ||
    resourceType === "manifest" ||
    resourceType === "other"
  ) {
    return false;
  }
  if (resourceType === "font") return true;
  if (isUnnecessaryResource(url, resourceType)) return true;
  if (phase === "optimize") {
    if (resourceType === "stylesheet") return true;
    if (resourceType === "image" && !isStory) return true;
  }
  return false;
}

export type RequestFailureClass = "intentional-abort" | "upstream-failure";

/**
 * Attribute a failed request. Puppeteer reports OUR OWN interception aborts
 * as `net::ERR_FAILED` — indistinguishable by error text from a genuine
 * network failure — so the abort set (populated by the request handler)
 * is the only reliable signal. Pure and unit-tested.
 */
export function classifyRequestFailure(
  url: string,
  abortedUrls: ReadonlySet<string>
): RequestFailureClass {
  return abortedUrls.has(url) ? "intentional-abort" : "upstream-failure";
}

const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
// Desktop Chrome identity. Instagram's web document only carries the real
// media graph for a desktop browser (see the navigation identity note in
// PuppeteerProvider.resolveInternal); a mobile/app identity gets a
// video-stripped page.
const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const IG_APP_ID = "936619743392459";

export type CandidateSource =
  | "network-video-response"
  | "dash-manifest"
  | "api-json"
  | "video-graph"
  | "dom"
  | "rendered-html"
  | "prefetch-og"
  | "prefetch-embed"
  | "embed-html";

/**
 * Instagram representation a video URL was extracted from. Orthogonal to
 * `source` (where it was captured): the same `video_versions` graph can
 * arrive via page JSON, an API response, or the rendered DOM, and it stays
 * the highest-priority progressive signal in every case.
 */
export type CandidateVariant =
  | "video-versions"
  | "playable-url"
  | "browser-native"
  | "og-video"
  | "dash-representation"
  | "generic";

export interface ExtractedMedia {
  url: string;
  type: "video" | "image";
  width: number | null;
  height: number | null;
  /**
   * Which Instagram representation this URL came from. Drives the
   * deterministic candidate score (§5): structured `video_versions` entries
   * outrank tag-scraped generics, and DASH manifest representations are
   * never scored as progressive video.
   */
  variant?: CandidateVariant;
  /**
   * Where this candidate was first captured. The network layer's own
   * video response (`network-video-response`) is the authoritative
   * media-type signal: it means Chromium already received video bytes
   * (resourceType "media" or a video/* content-type, HTTP 200/206) for
   * this exact URL, so the final assembly may trust it even when a
   * follow-up server-side probe cannot re-fetch the bytes.
   */
  source?: CandidateSource;
  /** Response Content-Type observed at capture time (lowercased, may include params). */
  capturedContentType?: string | null;
  /** Puppeteer resourceType observed at capture time (e.g. "media"). */
  capturedResourceType?: string | null;
  /** HTTP status observed at capture time (200/206 for a real delivery). */
  capturedStatus?: number | null;
  /** Safe subset of the original browser request headers, never serialized. */
  capturedRequestHeaders?: Record<string, string>;
  /** Media response headers needed to reason about the original delivery. */
  capturedResponseHeaders?: Record<string, string>;
}

/** Log-safe hostname (no query, no tokens, no cookies). Null when unparsable. */
function hostnameOf(raw: string): string | null {
  try {
    return new URL(raw).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

function unescapeInstagramString(s: string): string {
  const out = s
    // Depending on whether the value came from HTML, JSON, or a nested
    // encoded response, the same escaped separator can arrive as `\u0026`,
    // `%5Cu0026`, or `%5C%75%30%30%32%36`. Normalize all forms before the
    // URL is validated or sent to the media proxy.
    .replace(/%5C(?:%75|u)0026/gi, "&")
    .replace(/%5C(?:%75|u)0025/gi, "%")
    .replace(/%5C%75%30%30%32%36/gi, "&")
    .replace(/%5C%75%30%30%32%35/gi, "%")
    // Some Instagram JSON responses percent-encode the backslash from
    // escaped Unicode separators (for example `%5Cu0026`). Decode those
    // separators before URL parsing, otherwise the signed query is returned
    // as a malformed, effectively unsigned media URL.
    .replace(/%5Cu0026/gi, "&")
    .replace(/%5Cu0025/gi, "%")
    .replace(/\\u0026/g, "&")
    .replace(/\\u0025/gi, "%")
    .replace(/\\u003C/g, "<")
    .replace(/\\u003E/g, ">")
    .replace(/\\u0022/g, '"')
    .replace(/\\u0027/g, "'")
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "\t")
    // Page HTML/JSON embeds URLs with &amp; entities (e.g. "...?a=1&amp;b=2").
    // Decode to the real query separator or the CDN signature breaks.
    .replace(/&amp;/g, "&");
  // The same URL is embedded at varying escape depths: `https:\/\/…`,
  // `https:\\/\\/…` (JSON inside JSON inside an HTML attribute), sometimes
  // deeper. One `\/`→`/` pass peels only one layer, and a half-unescaped URL
  // is a DIFFERENT string from the real one — it survives exact-URL dedupe and
  // pathname dedupe (Node renders the leftover backslashes as doubled path
  // separators) as a phantom extra slide. Collapse until stable, bounded so a
  // pathological input can never loop.
  let clean = out;
  for (let pass = 0; pass < 4; pass++) {
    const next = clean.replace(/\\\//g, "/");
    if (next === clean) break;
    clean = next;
  }
  return clean;
}

/**
 * Instagram embeds its media graph inside the document as JSON with escaped
 * slashes (`https:\/\/cdn…\/video.mp4?...`) and sometimes escaped query
 * separators (`\u0026`). Raw URL patterns therefore never matched the
 * progressive MP4 entries in `video_versions`, so a Reel that clearly
 * contained video data extracted zero videos and failed honestly but
 * uselessly. Scanning a normalized copy makes the real URLs visible; the
 * originals are untouched, and every returned URL still goes through
 * `unescapeInstagramString` + the CDN allowlist.
 */
function normalizeEmbeddedJson(text: string): string {
  return text
    .replace(/\\"/g, '"')
    .replace(/\\u0022/gi, '"')
    .replace(/\\u0027/gi, "'")
    .replace(/\\\//g, "/")
    .replace(/\\u0026/gi, "&")
    .replace(/\\u002F/gi, "/")
    .replace(/\\u003D/gi, "=")
    .replace(/\\u003A/gi, ":")
    .replace(/\\u003C/gi, "<")
    .replace(/\\u003E/gi, ">");
}

/**
 * Extract playable video representations from inline DASH MPD XML. The MPD
 * itself is not a progressive source and DASH fragments must never be
 * returned as a Reel URL; only BaseURL values inside video adaptations enter
 * the normal candidate validation and ranking pipeline.
 */
export function extractDashVideoRepresentations(text: string): string[] {
  const scan = normalizeEmbeddedJson(text)
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  const urls: string[] = [];
  const seen = new Set<string>();
  const adaptationRe = /<AdaptationSet\b[^>]*>[\s\S]*?<\/AdaptationSet>/gi;
  for (const adaptation of scan.matchAll(adaptationRe)) {
    const attributes = adaptation[0].slice(0, adaptation[0].indexOf(">") + 1);
    const isVideoAdaptation =
      /(?:contentType\s*=\s*["']video["']|mimeType\s*=\s*["']video\/)/i.test(attributes) ||
      /codecs\s*=\s*["'][^"']*(?:avc|av01|hev|hvc|vp0)[^"']*["']/i.test(attributes);
    if (!isVideoAdaptation) continue;
    for (const base of adaptation[0].matchAll(/<BaseURL\b[^>]*>([^<]+)<\/BaseURL>/gi)) {
      const url = unescapeInstagramString(base[1].trim());
      if (url.startsWith("https://") && !seen.has(url)) {
        seen.add(url);
        urls.push(url);
      }
    }
  }
  return urls;
}

/**
 * Structured `video_versions` extraction. Each entry is a flat JSON object
 * with the progressive MP4 URL plus the real width/height, so the highest
 * quality variant can be preferred instead of an arbitrary regex hit. This
 * is the media graph Instagram ships with every Reel/video post.
 */
export function extractVideoVersions(text: string): ExtractedMedia[] {
  const out: ExtractedMedia[] = [];
  const normalized = normalizeEmbeddedJson(text);
  for (const match of normalized.matchAll(/"video_versions"\s*:\s*\[([^\]]{1,40000})\]/g)) {
    for (const obj of match[1].matchAll(/\{[^{}]*\}/g)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(obj[0]);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const record = parsed as Record<string, unknown>;
      const url = typeof record.url === "string" ? unescapeInstagramString(record.url) : null;
      if (!url || !url.startsWith("http")) continue;
      out.push({
        url,
        type: "video",
        width: typeof record.width === "number" ? record.width : null,
        height: typeof record.height === "number" ? record.height : null,
        variant: "video-versions",
      });
    }
  }
  return out;
}

/**
 * Browser-side inspection: extract direct video elements, meta og:video,
 * and script snippets that contain media graph payloads (video_versions,
 * dash_manifest, playback_url, mp4 URLs).
 */
const EXTRACT_VIDEO_GRAPH_FN = `
(function() {
  try {
    var out = { domVideos: [], scripts: [] };
    var videos = document.querySelectorAll('video');
    for (var i = 0; i < videos.length; i++) {
      var v = videos[i];
      var src = v.getAttribute('src');
      if (src && src.indexOf('http') === 0) out.domVideos.push(src);
      var currentSrc = v.currentSrc;
      if (currentSrc && currentSrc.indexOf('http') === 0 && currentSrc !== src) {
        out.domVideos.push(currentSrc);
      }
      var sources = v.querySelectorAll('source');
      for (var j = 0; j < sources.length; j++) {
        var sSrc = sources[j].getAttribute('src');
        if (sSrc && sSrc.indexOf('http') === 0) out.domVideos.push(sSrc);
      }
    }
    var ogVideo = document.querySelector('meta[property="og:video"]');
    if (ogVideo) {
      var c = ogVideo.getAttribute('content');
      if (c && c.indexOf('http') === 0) out.domVideos.push(c);
    }
    var scripts = document.querySelectorAll('script');
    for (var k = 0; k < scripts.length && out.scripts.length < 10; k++) {
      var text = scripts[k].textContent || '';
      if (
        text.indexOf('video_versions') !== -1 ||
        text.indexOf('dash_manifest') !== -1 ||
        text.indexOf('playback_url') !== -1 ||
        text.indexOf('playable_url') !== -1 ||
        text.indexOf('video_url') !== -1 ||
        (text.indexOf('.mp4') !== -1 && (text.indexOf('fbcdn') !== -1 || text.indexOf('cdninstagram') !== -1))
      ) {
        out.scripts.push(text);
      }
    }
    return out;
  } catch (e) {
    return { domVideos: [], scripts: [] };
  }
})()
`;


export function extractMediaFromJson(text: string): ExtractedMedia[] {
  const media: ExtractedMedia[] = [];
  const seen = new Set<string>();

  const add = (url: string, type: "video" | "image", variant?: CandidateVariant) => {
    const clean = unescapeInstagramString(url);
    if (!clean || seen.has(clean) || !clean.startsWith("http")) return;
    seen.add(clean);
    media.push({ url: clean, type, width: null, height: null, variant: variant ?? "generic" });
  };

  // Real media graph first: `video_versions` carries the progressive MP4
  // URLs with true dimensions (see extractVideoVersions).
  for (const item of extractVideoVersions(text)) {
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    media.push(item);
  }

  for (const url of extractDashVideoRepresentations(text)) {
    add(url, "video", "dash-representation");
  }

  // Scan a slash-normalized copy so escaped URLs ("https:\/\/…") are visible
  // to the patterns below.
  const scan = normalizeEmbeddedJson(text);

  for (const m of scan.matchAll(/"video_url"\s*:\s*"([^"]+)"/g)) {
    add(m[1], "video", "playable-url");
  }
  for (const m of scan.matchAll(/"playable_url"\s*:\s*"([^"]+)"/g)) {
    add(m[1], "video", "playable-url");
  }
  for (const m of scan.matchAll(/"playback_url"\s*:\s*"([^"]+)"/g)) {
    add(m[1], "video", "playable-url");
  }
  for (const m of scan.matchAll(/"url"\s*:\s*"(https?:[^"]*?\.mp4[^"]*?)"/g)) {
    add(m[1], "video");
  }
  for (const m of scan.matchAll(/"browser_native_(?:hd|sd)_url"\s*:\s*"([^"]+)"/g)) {
    add(m[1], "video", "browser-native");
  }
  for (const m of scan.matchAll(/<BaseURL>([^<]+\.mp4[^<]*)<\/BaseURL>/gi)) {
    add(m[1], "video", "dash-representation");
  }
  for (const m of scan.matchAll(/(https?:\/\/[^"'\s<>\\]*?(?:fbcdn|cdninstagram)[^"'\s<>\\]*?\.mp4[^"'\s<>\\]*)/gi)) {
    add(m[1], "video");
  }
  for (const m of scan.matchAll(/"display_url"\s*:\s*"([^"]+)"/g)) {
    add(m[1], "image");
  }
  for (const m of scan.matchAll(/"thumbnail_src"\s*:\s*"([^"]+)"/g)) {
    add(m[1], "image");
  }

  return media;
}

export interface SidecarPage {
  items: ExtractedMedia[];
  hasMore: boolean;
  endCursor: string | null;
}

/**
 * Structured carousel extraction: parse Instagram API JSON (`edge_sidecar_to_children`
 * edges or `carousel_media` children) instead of regex-scraping URLs. Returns
 * every child in order with real per-slide dimensions, plus pagination state
 * (`page_info.has_next_page` / `end_cursor`) so callers can follow the cursor
 * until the complete collection is retrieved. Never throws; unparseable input
 * yields an empty page. Video slides contribute their playable URL (posters
 * are kept as separate image entries, matching the regex path's behavior).
 */
export function extractSidecarFromJson(text: string): SidecarPage {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return { items: [], hasMore: false, endCursor: null };
  }
  return parseSidecarRoot(root);
}

/** Walk a parsed Instagram API object for sidecar/carousel children. */
function parseSidecarRoot(root: unknown): SidecarPage {
  const items: ExtractedMedia[] = [];
  const seen = new Set<string>();
  let hasMore = false;
  let endCursor: string | null = null;

  const push = (url: unknown, type: "video" | "image", w: unknown, h: unknown): void => {
    if (typeof url !== "string") return;
    const clean = unescapeInstagramString(url);
    if (!clean.startsWith("http") || seen.has(clean)) return;
    seen.add(clean);
    items.push({
      url: clean,
      type,
      width: typeof w === "number" && w > 0 ? w : null,
      height: typeof h === "number" && h > 0 ? h : null,
    });
  };

  const visitEdgeNode = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const n = node as Record<string, unknown>;
    const dims = n["dimensions"];
    const w = dims && typeof dims === "object" ? (dims as Record<string, unknown>)["width"] : n["width"];
    const h = dims && typeof dims === "object" ? (dims as Record<string, unknown>)["height"] : n["height"];
    if (n["is_video"] === true && typeof n["video_url"] === "string") {
      // One slide = one media item. The poster/display_url is preview chrome,
      // never a separate carousel entry.
      push(n["video_url"], "video", w, h);
      return;
    }
    push(n["display_url"] ?? n["display_src"], "image", w, h);
  };

  const bestByArea = (cands: unknown[]): Record<string, unknown> | null => {
    let best: Record<string, unknown> | null = null;
    let bestArea = -1;
    for (const cd of cands) {
      if (!cd || typeof cd !== "object") continue;
      const cc = cd as Record<string, unknown>;
      if (typeof cc["url"] !== "string") continue;
      const area =
        typeof cc["width"] === "number" && typeof cc["height"] === "number"
          ? (cc["width"] as number) * (cc["height"] as number)
          : 0;
      if (area > bestArea) {
        bestArea = area;
        best = cc;
      }
    }
    return best;
  };

  const visitCarouselChild = (child: unknown): void => {
    if (!child || typeof child !== "object") return;
    const c = child as Record<string, unknown>;
    const vids = c["video_versions"];
    if (Array.isArray(vids) && vids.length > 0) {
      const best = bestByArea(vids);
      if (best) {
        // Video slide only — do not also emit the poster as a fake extra slide.
        push(best["url"], "video", best["width"], best["height"]);
        return;
      }
    }
    const iv2 = c["image_versions2"];
    const cands =
      iv2 && typeof iv2 === "object" && Array.isArray((iv2 as Record<string, unknown>)["candidates"])
        ? ((iv2 as Record<string, unknown>)["candidates"] as unknown[])
        : [];
    const best = bestByArea(cands);
    if (best) {
      push(best["url"], "image", best["width"], best["height"]);
    } else {
      push(c["display_url"] ?? c["display_src"], "image", c["width"], c["height"]);
    }
  };

  const walk = (node: unknown, depth: number): void => {
    if (!node || typeof node !== "object" || depth > 14) return;
    if (Array.isArray(node)) {
      for (const el of node) walk(el, depth + 1);
      return;
    }
    const rec = node as Record<string, unknown>;
    const sidecar = rec["edge_sidecar_to_children"];
    if (sidecar && typeof sidecar === "object" && !Array.isArray(sidecar)) {
      const sc = sidecar as Record<string, unknown>;
      if (Array.isArray(sc["edges"])) {
        for (const e of sc["edges"] as unknown[]) {
          const en = (e as Record<string, unknown> | null)?.["node"];
          visitEdgeNode(en);
        }
      }
      const pi = sc["page_info"];
      if (pi && typeof pi === "object" && !Array.isArray(pi)) {
        const pir = pi as Record<string, unknown>;
        if (pir["has_next_page"] === true) {
          hasMore = true;
          if (typeof pir["end_cursor"] === "string" && pir["end_cursor"]) {
            endCursor = pir["end_cursor"] as string;
          }
        }
      }
      for (const [k, v] of Object.entries(rec)) {
        if (k === "edge_sidecar_to_children" || k === "carousel_media") continue;
        walk(v, depth + 1);
      }
      return;
    }
    if (Array.isArray(rec["carousel_media"])) {
      for (const child of rec["carousel_media"] as unknown[]) visitCarouselChild(child);
      for (const [k, v] of Object.entries(rec)) {
        if (k === "carousel_media" || k === "edge_sidecar_to_children") continue;
        walk(v, depth + 1);
      }
      return;
    }
    for (const v of Object.values(rec)) walk(v, depth + 1);
  };

  walk(root, 0);
  return { items, hasMore, endCursor };
}

/** Extract a `{...}` balanced block starting at `openIdx`, honoring `\` escapes. */
function extractBalancedJson(text: string, openIdx: number, maxLen = 2_000_000): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openIdx; i < text.length && i - openIdx < maxLen; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(openIdx, i + 1);
    }
  }
  return null;
}

/**
 * Complete carousel extraction from Instagram's public post embed endpoint
 * (`/p/<shortcode>/embed/`), whose `gql_data.shortcode_media` carries the
 * FULL `edge_sidecar_to_children` collection (all slides, in order, with
 * dimensions) — unlike the main page, which only exposes the first slides
 * anonymously. Tries progressive unescape levels since the blob is embedded
 * at varying depths; returns an empty page when unusable. Never throws.
 */
/** Collect nested JSON-string values that themselves carry sidecar data. */
function collectSidecarStrings(node: unknown, out: string[], depth = 0): void {
  if (node == null || depth > 8) return;
  if (typeof node === "string") {
    if (node.includes("edge_sidecar_to_children") || node.includes("carousel_media")) {
      out.push(node);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const el of node) collectSidecarStrings(el, out, depth + 1);
    return;
  }
  if (typeof node === "object") {
    for (const v of Object.values(node as Record<string, unknown>)) {
      collectSidecarStrings(v, out, depth + 1);
    }
  }
}

/**
 * Parse the longest valid JSON prefix: on "Unexpected non-whitespace after
 * JSON at position N", the input slice [0, N) is complete — retry with it.
 * Bounded and strictly shrinking, so it always terminates.
 */
function tryParseJsonPrefix(text: string): unknown | null {
  let slice = text;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return JSON.parse(slice);
    } catch (e) {
      const m = /position (\d+)/.exec(e instanceof Error ? e.message : "");
      if (!m) return null;
      const pos = parseInt(m[1], 10);
      if (!(pos > 0) || pos >= slice.length) return null;
      slice = slice.slice(0, pos);
    }
  }
  return null;
}

export function extractSidecarFromEmbedHtml(html: string): SidecarPage {
  const empty: SidecarPage = { items: [], hasMore: false, endCursor: null };
  try {
    // &quot; entities would otherwise look like raw quotes to the scanner.
    const flat = html.replace(/\\\//g, "/").replace(/&quot;/g, '\\"');
    const anchor = flat.indexOf("gql_data");
    if (anchor === -1) return empty;
    const openIdx = flat.indexOf("{", anchor);
    if (openIdx === -1) return empty;
    const block = extractBalancedJson(flat, openIdx);
    if (!block) return empty;
    // The blob may itself be escape-prefixed ({\"shortcode_media\"...}, i.e.
    // a JSON string's content rather than a standalone object). Retry the
    // whole block through progressive unescape levels; at each level also
    // probe nested JSON-string blobs in both raw and unescaped forms.
    let candidate: string = block;
    for (let pass = 0; pass < 3; pass++) {
      const root: unknown = tryParseJsonPrefix(candidate);
      if (root) {
        const direct = parseSidecarRoot(root);
        if (direct.items.length > 0) return direct;
        const nested: string[] = [];
        collectSidecarStrings(root, nested);
        for (const s of nested.slice(0, 4)) {
          for (const form of [s, s.replace(/\\"/g, '"')]) {
            const sub = tryParseJsonPrefix(form);
            if (sub) {
              const page = parseSidecarRoot(sub);
              if (page.items.length > 0) return page;
            }
          }
        }
      }
      candidate = candidate.replace(/\\"/g, '"');
    }
    return empty;
  } catch {
    return empty;
  }
}

function extractMediaFromHtml(html: string): ExtractedMedia[] {
  const media: ExtractedMedia[] = [];
  const seen = new Set<string>();

  const add = (url: string, type: "video" | "image", variant?: CandidateVariant) => {
    const clean = unescapeInstagramString(url);
    if (!clean || seen.has(clean) || !clean.startsWith("http")) return;
    seen.add(clean);
    media.push({ url: clean, type, width: null, height: null, variant: variant ?? "generic" });
  };

  const addItem = (item: ExtractedMedia) => {
    if (seen.has(item.url)) return;
    seen.add(item.url);
    media.push(item);
  };

  // The rendered Reel/video document carries its media graph in
  // `video_versions` (progressive MP4 + dimensions). Read it before the
  // tag-based patterns: it is the authoritative video source.
  for (const item of extractVideoVersions(html)) addItem(item);
  for (const url of extractDashVideoRepresentations(html)) {
    addItem({ url, type: "video", width: null, height: null, variant: "dash-representation" });
  }

  // Slash-normalized copy so escaped JSON URLs are visible below.
  const scan = normalizeEmbeddedJson(html);

  for (const m of html.matchAll(
    /property=["']og:video["'][^>]*content=["']([^"']+)["']/gi
  )) {
    add(m[1], "video", "og-video");
  }
  for (const m of html.matchAll(
    /content=["']([^"']+)["'][^>]*property=["']og:video["']/gi
  )) {
    add(m[1], "video", "og-video");
  }
  for (const m of html.matchAll(
    /property=["']og:image["'][^>]*content=["']([^"']+)["']/gi
  )) {
    add(m[1], "image");
  }
  for (const m of html.matchAll(
    /content=["']([^"']+)["'][^>]*property=["']og:image["']/gi
  )) {
    add(m[1], "image");
  }
  for (const m of html.matchAll(
    /name=["']twitter:player:stream["'][^>]*content=["']([^"']+)["']/gi
  )) {
    add(m[1], "video", "playable-url");
  }
  for (const m of html.matchAll(
    /name=["']twitter:image["'][^>]*content=["']([^"']+)["']/gi
  )) {
    add(m[1], "image");
  }
  for (const m of scan.matchAll(/"video_url"\s*:\s*"([^"]+)"/g)) {
    add(m[1], "video", "playable-url");
  }
  for (const m of scan.matchAll(/"playable_url"\s*:\s*"([^"]+)"/g)) {
    add(m[1], "video", "playable-url");
  }
  for (const m of scan.matchAll(/"browser_native_(?:hd|sd)_url"\s*:\s*"([^"]+)"/g)) {
    add(m[1], "video", "browser-native");
  }
  // Progressive MP4 URLs in the embedded media graph (escaped slashes already
  // normalized above). This is what a Reel actually ships.
  for (const m of scan.matchAll(/"url"\s*:\s*"(https?:[^"]*?\.mp4[^"]*?)"/g)) {
    add(m[1], "video");
  }
  for (const m of scan.matchAll(/"display_url"\s*:\s*"([^"]+)"/g)) {
    add(m[1], "image");
  }
  for (const m of scan.matchAll(
    /https?:\/\/[^"'\s]*?scontent[^"'\s]*?\.(?:jpg|jpeg|png|webp)/gi
  )) {
    add(m[0], "image");
  }

  return media;
}

function extractAuthorFromHtml(html: string): Author | null {
  const usernameMatch =
    html.match(/"username"\s*:\s*"([^"]+)"/) ||
    html.match(/"owner"\s*:\s*\{[^}]*"username"\s*:\s*"([^"]+)"/);
  if (usernameMatch) {
    const displayNameMatch =
      html.match(/"full_name"\s*:\s*"([^"]+)"/) ||
      html.match(/"owner"\s*:\s*\{[^}]*"full_name"\s*:\s*"([^"]+)"/);
    return {
      username: usernameMatch[1],
      displayName: displayNameMatch ? displayNameMatch[1] : null,
    };
  }

  // Try to extract from og:title or twitter:title (format: "Name (@username) • Instagram")
  const ogTitleMatch =
    html.match(/property=["']og:title["'][^>]*content=["']([^"']+)["']/) ||
    html.match(/content=["']([^"']+)["'][^>]*property=["']og:title["']/) ||
    html.match(/name=["']twitter:title["'][^>]*content=["']([^"']+)["']/) ||
    html.match(/content=["']([^"']+)["'][^>]*name=["']twitter:title["']/);
  if (ogTitleMatch) {
    const title = unescapeInstagramString(ogTitleMatch[1]);
    const atMatch = title.match(/@([a-zA-Z0-9._]+)/);
    if (atMatch) {
      const beforeAt = title.slice(0, title.indexOf("@")).replace(/\s*[|•·]\s*$/, "").trim();
      return {
        username: atMatch[1],
        displayName: beforeAt || null,
      };
    }
  }

  // Try to extract from description (format: "... - username on date:")
  const descMatch =
    html.match(/property=["']og:description["'][^>]*content=["']([^"']+)["']/) ||
    html.match(/content=["']([^"']+)["'][^>]*property=["']og:description["']/) ||
    html.match(/name=["']description["'][^>]*content=["']([^"']+)["']/);
  if (descMatch) {
    const desc = unescapeInstagramString(descMatch[1]);
    const userMatch = desc.match(/(?:-|\u2013)\s*([a-zA-Z0-9._]+)\s+on\s+/);
    if (userMatch) {
      return { username: userMatch[1], displayName: null };
    }
  }

  return null;
}

function extractAuthorFromUrl(url: string): Author | null {
  const match = url.match(/instagram\.com\/([a-zA-Z0-9._]+)\/(?:p|reel|tv|stories)/);
  if (match && !["p", "reel", "reels", "tv", "stories", "accounts", "explore"].includes(match[1])) {
    return { username: match[1], displayName: null };
  }
  return null;
}

function extractTitleFromHtml(html: string): string | null {
  const ogTitleMatch =
    html.match(/property=["']og:title["'][^>]*content=["']([^"']+)["']/) ||
    html.match(/content=["']([^"']+)["'][^>]*property=["']og:title["']/);
  if (ogTitleMatch) return unescapeInstagramString(ogTitleMatch[1]);

  const descMatch =
    html.match(/property=["']og:description["'][^>]*content=["']([^"']+)["']/) ||
    html.match(/content=["']([^"']+)["'][^>]*property=["']og:description["']/);
  if (descMatch) return unescapeInstagramString(descMatch[1]);

  const twitterTitle =
    html.match(/name=["']twitter:title["'][^>]*content=["']([^"']+)["']/) ||
    html.match(/content=["']([^"']+)["'][^>]*name=["']twitter:title["']/);
  if (twitterTitle) return unescapeInstagramString(twitterTitle[1]);

  return null;
}

function extractDescriptionFromHtml(html: string): string | null {
  const descMatch =
    html.match(/property=["']og:description["'][^>]*content=["']([^"']+)["']/) ||
    html.match(/content=["']([^"']+)["'][^>]*property=["']og:description["']/) ||
    html.match(/name=["']description["'][^>]*content=["']([^"']+)["']/) ||
    html.match(/content=["']([^"']+)["'][^>]*name=["']description["']/);
  return descMatch ? unescapeInstagramString(descMatch[1]) : null;
}

/**
 * For Reel/Video content the playable item must win: provider responses may
 * list thumbnails/posters before the actual video. Stable sort — videos
 * first (discovery order preserved), everything else untouched. Other
 * content types keep provider order (carousels keep per-item types/order).
 */
/**
 * Ranked probe result for a Reel/video candidate.
 *
 * `combined` means the probe observed both a video and an audio track. Such a
 * file can be heard without relying on a separately paired audio rendition.
 */
export interface RankedVideoCandidate {
  item: MediaItem;
  size: number;
  combined: boolean;
}

/**
 * Prefer an audible video candidate, then the largest file.
 *
 * Instagram may publish a smaller combined video/audio rendition alongside a
 * larger video-only rendition. Silent files look better on paper but produce a
 * silent preview, so audible evidence always outranks byte count.
 */
export function compareReelVideoCandidates(a: RankedVideoCandidate, b: RankedVideoCandidate): number {
  if (a.combined !== b.combined) return a.combined ? -1 : 1;
  return b.size - a.size;
}

export function sortVideoFirst(media: MediaItem[], contentType: InstagramContentType): MediaItem[] {
  if (contentType !== "REEL" && contentType !== "VIDEO") return media;
  const videos = media.filter((m) => m.type === "video");
  if (videos.length === 0) return media;
  return [...videos, ...media.filter((m) => m.type !== "video")];
}

/**
 * Deterministic candidate score (§5). Decided BEFORE any network probe from
 * representation provenance + declared dimensions only, so verification
 * always runs in priority order and DASH/unsafe items never earn traffic:
 *
 *   +100  structured video_versions graph (progressive + real dimensions)
 *   +90   og:video document tag
 *   +85   playable_url / browser_native_hd|sd_url
 *   +80   trusted captured video response (Chromium delivered video bytes)
 *   +10   dimensions known, plus up to +20 by megapixels (larger rendition)
 *   -100  DASH segment / audio-only / image / thumbnail / tiny / unsafe host
 *   -50   duplicate (handled by dedupe tallies; scorer stays order-stable)
 *
 * Pure and unit-tested. Higher score probes first; ties keep discovery order
 * (stable sort at the call site).
 */
export interface CandidateScore {
  score: number;
  /** Machine-readable tier for diagnostics (never a URL). */
  tier: "progressive" | "og" | "playable" | "trusted" | "other" | "penalized";
}

export function scoreVideoCandidate(item: ExtractedMedia): CandidateScore {
  if (item.type !== "video") {
    return { score: -100, tier: "penalized" };
  }
  if (isDashSegmentUrl(item.url)) {
    return { score: -100, tier: "penalized" };
  }
  try {
    const parsed = new URL(item.url);
    if (parsed.protocol !== "https:") return { score: -100, tier: "penalized" };
    if (!isCdnMediaHost(parsed.hostname)) return { score: -100, tier: "penalized" };
    if (isPrivateOrReservedHost(parsed.hostname.toLowerCase())) {
      return { score: -100, tier: "penalized" };
    }
  } catch {
    return { score: -100, tier: "penalized" };
  }
  if (item.variant === "video-versions") return { score: 100 + dimensionBonus(item), tier: "progressive" };
  if (item.variant === "og-video" || item.source === "prefetch-og") {
    return { score: 90 + dimensionBonus(item), tier: "og" };
  }
  if (item.variant === "playable-url" || item.variant === "browser-native") {
    return { score: 85 + dimensionBonus(item), tier: "playable" };
  }
  if (item.source === "network-video-response" && isTrustedNetworkCapture(item)) {
    return { score: 80, tier: "trusted" };
  }
  return { score: dimensionBonus(item), tier: "other" };
}

/** +10 when dimensions are known, plus up to +20 by megapixels. */
function dimensionBonus(item: ExtractedMedia): number {
  if (typeof item.width !== "number" || typeof item.height !== "number") return 0;
  if (item.width <= 0 || item.height <= 0) return 0;
  const megapixels = (item.width * item.height) / 1_000_000;
  return 10 + Math.min(20, Math.floor(megapixels * 10));
}

/**
 * Bounded priority verification (§4). Probes candidates in score order with
 * at most `concurrency` probes in flight (never a parallel burst), and stops
 * dispatching new probes once `isComplete` reports a verified playable
 * result — in-flight probes finish (each is timeout-bounded) and are still
 * ranked, so quality selection sees every proof obtained.
 *
 * The caller owns classification: DASH segments must be partitioned out
 * BEFORE calling (they earn zero traffic), and `signal` stops further
 * dispatch when the client goes away. Pure concurrency control — the `verify`
 * function is injected, so this is unit-testable without any network.
 */
export async function verifyInPriorityOrder<Item, Result>(args: {
  items: Item[];
  concurrency: number;
  signal?: AbortSignal;
  verify: (item: Item, index: number) => Promise<Result>;
  onResult: (item: Item, index: number, result: Result) => void;
  /** True when no further probes are needed (verified playable found). */
  isComplete: () => boolean;
}): Promise<void> {
  const { items, signal } = args;
  const limit = Math.max(1, Math.min(Math.floor(args.concurrency) || 1, 64));
  let next = 0;
  let active = 0;
  let stopped = false;
  return new Promise<void>((resolve) => {
    const pump = (): void => {
      if (stopped) return;
      if (signal?.aborted || args.isComplete()) {
        if (active === 0) {
          stopped = true;
          resolve();
        }
        return;
      }
      while (active < limit && next < items.length && !signal?.aborted && !args.isComplete()) {
        const index = next++;
        active++;
        void Promise.resolve()
          .then(() => args.verify(items[index] as Item, index))
          .then(
            (result) => {
              active--;
              try {
                args.onResult(items[index] as Item, index, result);
              } finally {
                pump();
              }
            },
            () => {
              active--;
              pump();
            }
          );
      }
      if ((next >= items.length || signal?.aborted || args.isComplete()) && active === 0) {
        stopped = true;
        resolve();
      }
    };
    pump();
  });
}

const FETCH_META_FN = `
(function() {
  var result = { videos: [], images: [], hasArticle: false, bodySnippet: '' };

  var article = document.querySelector('article');
  result.hasArticle = !!article;
  // Prefer the post article so suggested/explore chrome never becomes slides.
  var root = article || document;

  var videos = root.querySelectorAll('video');
  for (var i = 0; i < videos.length; i++) {
    var v = videos[i];
    var src = v.getAttribute('src');
    if (src && src.indexOf('http') === 0) result.videos.push(src);
    var sources = v.querySelectorAll('source');
    for (var j = 0; j < sources.length; j++) {
      var sSrc = sources[j].getAttribute('src');
      if (sSrc && sSrc.indexOf('http') === 0) result.videos.push(sSrc);
    }
  }

  function isCdn(u) {
    return u.indexOf('scontent') !== -1 || u.indexOf('fbcdn') !== -1 || u.indexOf('cdninstagram') !== -1;
  }
  function isJunkImage(u) {
    if (!u || u.indexOf('static.cdninstagram.com') !== -1) return true;
    if (/\\/t51\\.[^/]+-19\\//i.test(u)) return true;
    if (/[/_]s(64|75|100|130|150|240|320)x\\d+/i.test(u)) return true;
    if (/stp=[^&]*_(?:s(64|75|100|130|150|240|320)x|e15)/i.test(u)) return true;
    if (u.indexOf('profile_pic') !== -1 || u.indexOf('avatar') !== -1) return true;
    return false;
  }

  var imgs = root.querySelectorAll('img[src]');
  for (var k = 0; k < imgs.length; k++) {
    var el = imgs[k];
    var imgSrc = el.getAttribute('src') || '';
    if (!isCdn(imgSrc) || isJunkImage(imgSrc)) continue;
    // Skip obviously tiny decoded bitmaps (avatars / UI chips) when available.
    var nw = el.naturalWidth || 0;
    var nh = el.naturalHeight || 0;
    if (nw > 0 && nh > 0 && (nw < 320 || nh < 320)) continue;
    result.images.push(imgSrc);
  }

  result.bodySnippet = (document.body ? document.body.innerText || '' : '').slice(0, 500);

  return result;
})()
`;

const PAGE_STATE_FN = `
(function() {
  var title = document.title || '';
  var bodyText = document.body ? document.body.innerText || '' : '';
  return {
    title: title,
    hasUnavailableMessage:
      title.indexOf('isn\\'t available') !== -1 ||
      title.indexOf('content is unavailable') !== -1 ||
      title.indexOf('Page Not Found') !== -1 ||
      bodyText.indexOf('isn\\'t available') !== -1 ||
      bodyText.indexOf('This page isn\\'t available') !== -1 ||
      bodyText.indexOf('The link you followed may be broken') !== -1 ||
      bodyText.indexOf("can't see this content") !== -1 ||
      bodyText.indexOf('set limits on who can see') !== -1,
    hasLoginWall:
      bodyText.indexOf('Log in to Instagram') !== -1 ||
      !!document.querySelector('input[name="username"]'),
    hasChallenge:
      bodyText.indexOf('suspicious activity') !== -1 ||
      bodyText.indexOf('verify your identity') !== -1,
  };
})()
`;

const STEALTH_FN = `
(function() {
  // Override navigator.webdriver
  Object.defineProperty(navigator, 'webdriver', { get: () => undefined });

  // Override navigator.plugins
  Object.defineProperty(navigator, 'plugins', {
    get: () => [1, 2, 3, 4, 5],
  });

  // Override navigator.languages
  Object.defineProperty(navigator, 'languages', {
    get: () => ['en-US', 'en'],
  });

  // Override chrome detection
  window.chrome = { runtime: {}, loadTimes: function() { return {}; }, csi: function() { return {}; } };

  // Override permissions
  const originalQuery = window.navigator.permissions.query;
  window.navigator.permissions.query = (parameters) => (
    parameters.name === 'notifications' ?
      Promise.resolve({ state: Notification.permission }) :
      originalQuery(parameters)
  );
})()
`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function applyStealthPatches(page: any) {
  try {
    await page.evaluateOnNewDocument(STEALTH_FN);
  } catch {
    // Ignore if page is already closed
  }
}

function isTrustedCdnUrl(raw: string): boolean {
  try {
    const parsed = new URL(unescapeInstagramString(raw));
    if (parsed.protocol !== "https:") return false;
    return isCdnMediaHost(parsed.hostname);
  } catch {
    return false;
  }
}

/** Structural signals for telling an empty render from a videoless post. */
export interface EmptyShellSignals {
  hasArticle: boolean;
  domVideoCount: number;
  domImageCount: number;
  interceptedCount: number;
  /** A declared gate (login wall / challenge / unavailable) — diagnosed by its own path. */
  walled: boolean;
}

/** Raw shape probed from the live DOM for the reload decision. */
export interface ShellProbe {
  hasArticle?: unknown;
  videos?: unknown;
  images?: unknown;
  bodySnippet?: unknown;
}

export type SettleBudgetReason = "blocked-state" | "full-budget";

/**
 * Settle-budget decision for the video-graph hydration wait. Pure and
 * unit-tested.
 *
 * A page that already declares itself blocked (deleted post, login wall,
 * challenge) will never grow a video graph — grant only a short grace for
 * late hydration. Every other loaded page keeps the COMPLETE configured
 * budget even when no media has been observed yet: posters, the video graph
 * and API responses hydrate late on automated clients, so "nothing yet" is
 * a temporary state, never a verdict. Cutting a healthy page to 3000ms on
 * no-media-signals killed public Reels whose media arrived later.
 */
export function decideSettleBudget(
  blocked: boolean,
  fullBudgetMs: number
): { budgetMs: number; reason: SettleBudgetReason } {
  if (blocked) {
    return { budgetMs: Math.min(fullBudgetMs, 2000), reason: "blocked-state" };
  }
  return { budgetMs: fullBudgetMs, reason: "full-budget" };
}

export interface ResolutionSignals {
  loginWall: boolean;
  challenge: boolean;
  unavailable: boolean;
  emptyShell: boolean;
  /** Positive hint the content is private (not merely missing). */
  privateHint?: boolean;
}

/**
 * Internal resolution-outcome classification. Pure and unit-tested.
 *
 * TEMPORARY_NO_MEDIA ("no video yet, no block evidence") is the default for
 * every non-gated outcome — including the empty shell — and must never be
 * reported as CONTENT_UNAVAILABLE. Callers map it to the existing retryable
 * codes (VIDEO_SOURCE_NOT_FOUND / EMPTY_INSTAGRAM_SHELL).
 */
export function classifyResolutionState(signals: ResolutionSignals): ResolutionState {
  if (signals.loginWall) return "LOGIN_REQUIRED";
  if (signals.challenge) return "CHALLENGE";
  if (signals.unavailable) return signals.privateHint === true ? "PRIVATE_CONTENT" : "CONTENT_UNAVAILABLE";
  return "TEMPORARY_NO_MEDIA";
}

/**
 * Bounded budget for the controlled second extraction attempt. Pure and
 * unit-tested: capped at `maxMs`, never past the resolve deadline (keeping
 * `reserveMs` for assembly/probes), never negative.
 */
export function secondAttemptBudgetMs(
  elapsedMs: number,
  deadlineMs: number = RESOLVE_DEADLINE_MS,
  maxMs = 2000,
  reserveMs = 3000
): number {
  const remaining = deadlineMs - elapsedMs - reserveMs;
  if (remaining <= 0) return 0;
  return Math.min(maxMs, remaining);
}

export type EmptyShellErrorCode =
  | "INSTAGRAM_AUTH_INVALID"
  | "CONTENT_NOT_FOUND"
  | "CONTENT_UNAVAILABLE"
  | "EMPTY_INSTAGRAM_SHELL";

/**
 * Empty-shell decision tree (positive evidence only). Pure and unit-tested;
 * mirrors the assembly throw site exactly so tests prove the mapping:
 * stale credential → AUTH_INVALID, bounced-to-home with proven session →
 * NOT_FOUND, bounced home without proof → UNAVAILABLE (retryable), otherwise
 * the retryable EMPTY_INSTAGRAM_SHELL — never a content verdict on timing.
 */
export function decideEmptyShellError(opts: {
  sessionConfigured: boolean;
  sessionAccepted: boolean | null;
  redirectHome: boolean;
}): { code: EmptyShellErrorCode; stage: string } {
  if (opts.sessionConfigured && opts.sessionAccepted === false) {
    return { code: "INSTAGRAM_AUTH_INVALID", stage: "assembly-session-rejected" };
  }
  if (opts.redirectHome) {
    return opts.sessionAccepted === true
      ? { code: "CONTENT_NOT_FOUND", stage: "assembly-empty-shell-redirect-home" }
      : { code: "CONTENT_UNAVAILABLE", stage: "assembly-empty-shell-redirect-home" };
  }
  return { code: "EMPTY_INSTAGRAM_SHELL", stage: "assembly-empty-shell" };
}

/**
 * Assembly failure stage. Pure and unit-tested: with block evidence the
 * historic stage is kept; without any gate the failure is classified as
 * temporary-no-media (retryable VIDEO_SOURCE_NOT_FOUND, never the
 * "currently unavailable" verdict on timing alone).
 */
export function assemblyFailureStage(
  walled: boolean
): "assembly-no-playable-video" | "assembly-temporary-no-media" {
  return walled ? "assembly-no-playable-video" : "assembly-temporary-no-media";
}

/** Re-navigation cap for the single redirect fallback (bounded, once). */
export const FALLBACK_NAV_TIMEOUT_MS = 10_000;
/**
 * Minimum remaining resolve-deadline budget required to attempt the redirect
 * fallback (re-navigation plus a useful extraction pass). Below this the
 * verdict path runs instead — never start work that cannot finish.
 */
export const MIN_FALLBACK_REMAINING_MS = 20_000;

/**
 * Whether a bounced navigation earns the single bounded re-navigation of the
 * SAME public URL. Pure and unit-tested. A rejected session cannot be fixed
 * by retrying (AUTH_INVALID verdict stands), and without sufficient
 * remaining budget the fallback would only trade a fast verdict for a
 * timeout — both cases skip it.
 */
export function shouldAttemptRedirectFallback(args: {
  redirectedAway: boolean;
  sessionRejected: boolean;
  remainingMs: number;
}): boolean {
  if (!args.redirectedAway) return false;
  if (args.sessionRejected) return false;
  return args.remainingMs >= MIN_FALLBACK_REMAINING_MS;
}

/**
 * Redirect-retry mode per bounded re-navigation attempt. Pure and unit-tested.
 *
 * Attempt 1 ALWAYS preserves browser state (same page, cookies intact): a
 * transient 302 clears on its own and a valid session — even one whose
 * acceptance markers were merely absent (`null`, unknown) — gets its chance
 * instead of being thrown away. Only attempt 2 may strip the session, and
 * then only when it was never positively accepted: a proven-accepted session
 * is never deleted (its bounce is mitigation/transient, not credential), and
 * without a configured session there is nothing to strip, so no second
 * navigation is earned. Null when no (further) attempt is worthwhile.
 */
export type RedirectRetryMode = "with-session" | "anonymous";

export function decideRedirectRetryMode(args: {
  sessionConfigured: boolean;
  sessionAccepted: boolean | null;
  cookiesPresent: boolean;
  attempt: number;
}): RedirectRetryMode | null {
  if (args.attempt === 1) {
    if (!args.sessionConfigured || !args.cookiesPresent) return "with-session";
    return args.sessionAccepted === false ? "anonymous" : "with-session";
  }
  if (args.attempt === 2) {
    if (!args.sessionConfigured || !args.cookiesPresent) return null;
    if (args.sessionAccepted === true) return null;
    return "anonymous";
  }
  return null;
}

/**
 * Candidate sources fetched FOR the requested URL (server-side page graph),
 * as opposed to evidence captured from a loaded browser document. Pure and
 * unit-tested. After a redirect these are the ONLY candidates that may
 * become the result: a bounced document's assets — even verified homepage
 * clips — must never be served as the requested Reel.
 */
export function isRedirectSafeCandidate(source: string | undefined): boolean {
  return source === "prefetch-og" || source === "prefetch-embed";
}

export interface RedirectAwaySignals {
  /** Final document URL after navigation (null when navigation failed). */
  finalUrl: string | null;
  /** Final document host (null when unknown). */
  finalHost: string | null;
  /** Final document pathname (null when unknown). */
  finalPath: string | null;
}

/**
 * True when the browser did not remain on the requested content: Instagram
 * bounced the navigation off-target (homepage, off-domain, or a path that no
 * longer carries the requested shortcode). Pure and unit-tested.
 *
 * A redirect-away is NEVER followed with extraction work: running settle
 * polls, reloads and carousel clicks against the wrong document only burns
 * the serverless budget and misattributes homepage assets to the Reel.
 * Callers must jump straight to the redirect verdict instead.
 */
export function isRedirectedAwayFromTarget(
  requestedUrl: string,
  signals: RedirectAwaySignals
): boolean {
  if (!signals.finalUrl || !signals.finalHost || signals.finalPath === null) return false;
  const host = signals.finalHost.toLowerCase();
  // Off Instagram entirely (login interstitials stay on instagram.com and are
  // gates, not redirect-aways — PAGE_STATE_FN owns those).
  if (host !== "instagram.com" && !host.endsWith(".instagram.com")) return true;
  // The classic bounce: requested /reel/<id>/ answered by the homepage.
  if (signals.finalPath === "/") {
    try {
      const requestedPath = new URL(requestedUrl).pathname;
      if (requestedPath !== "/") return true;
    } catch {
      return true;
    }
  }
  // Shortcode lost: the final document is some other page. Stories,
  // highlights, and /share/ tokens carry no canonical shortcode here and are
  // resolved via redirect, so only direct post-style URLs participate.
  let isShareRequest = false;
  try {
    isShareRequest = new URL(requestedUrl).pathname.toLowerCase().startsWith("/share/");
  } catch {
    isShareRequest = requestedUrl.toLowerCase().includes("/share/");
  }
  const shortcode = isShareRequest
    ? undefined
    : /(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i.exec(requestedUrl)?.[1];
  if (shortcode && !signals.finalPath.includes(shortcode)) return true;
  return false;
}

/**
 * True when exactly one bounded reload is worthwhile: the document shows no
 * app content (no article, no media elements, tiny body) and declares no
 * gate. Unknown probe shapes conservatively return false — a reload must be
 * earned by positive evidence of emptiness, never guessed. Pure and
 * unit-tested.
 */
export function isReloadableShell(probe: ShellProbe | null | undefined, walled: boolean): boolean {
  if (walled || !probe) return false;
  if (probe.hasArticle) return false;
  if (!Array.isArray(probe.videos) || probe.videos.length !== 0) return false;
  if (!Array.isArray(probe.images) || probe.images.length !== 0) return false;
  const bodyLen =
    typeof probe.bodySnippet === "string" ? probe.bodySnippet.trim().length : Number.MAX_SAFE_INTEGER;
  return bodyLen < 200;
}

/**
 * True when Chromium rendered no app content at all: no <article>, no media
 * elements, no intercepted API media, and no declared gate. That is a
 * browser/page-pipeline failure (bot-mitigation shell, failed hydration,
 * interception breakage) — NOT proof the Reel lacks video. Pure and
 * unit-tested; callers map true → EMPTY_INSTAGRAM_SHELL (retryable) instead
 * of VIDEO_SOURCE_NOT_FOUND.
 */
export function isEmptyShellRender(signals: EmptyShellSignals): boolean {
  if (signals.walled) return false;
  return (
    !signals.hasArticle &&
    signals.domVideoCount <= 0 &&
    signals.domImageCount <= 0 &&
    signals.interceptedCount <= 0
  );
}

/**
 * Machine-readable reason a candidate was dropped during normalization
 * (before any network probe). Used ONLY for safe diagnostic tallies —
 * never includes the URL, query, or any secret.
 */
export type NormalizationRejection =
  | "invalid-url"
  | "non-http-url"
  | "credential-url"
  | "localhost-or-private-url"
  | "duplicate";

export function classifyNormalizationRejection(raw: unknown): NormalizationRejection {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 8192) return "invalid-url";
  const trimmed = raw.trim();
  if (/^(javascript|data|blob|file|ftp|ws):/i.test(trimmed)) return "non-http-url";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    // Bare blob:/data: forms that fail URL parsing are still non-http.
    if (/^(blob|data|javascript):/i.test(trimmed)) return "non-http-url";
    return "invalid-url";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "non-http-url";
  if (parsed.username || parsed.password) return "credential-url";
  if (isPrivateOrReservedHost(parsed.hostname.toLowerCase())) return "localhost-or-private-url";
  return "invalid-url";
}

/**
 * A network-captured candidate is trusted when Chromium itself already
 * received video bytes for this exact URL: trusted CDN https host, HTTP
 * 200/206 delivery, and the authoritative signal is a video/* response
 * Content-Type or a "media" resource type. The signed query string is
 * preserved exactly (the URL is returned untouched) — only the host was
 * ever inspected.
 *
 * This deliberately does NOT require ".mp4" anywhere in the URL: Instagram
 * serves many playable renditions with extension-less paths, and the
 * response Content-Type / resource type is the authoritative media-type
 * signal, not the pathname.
 */
export function isTrustedNetworkCapture(item: ExtractedMedia): boolean {
  if (item.source !== "network-video-response") return false;
  if (item.capturedStatus !== 200 && item.capturedStatus !== 206) return false;
  if (isDashSegmentUrl(item.url)) return false;
  let parsed: URL;
  try {
    parsed = new URL(item.url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (!isCdnMediaHost(parsed.hostname)) return false;
  if (isPrivateOrReservedHost(parsed.hostname.toLowerCase())) return false;
  const ct = (item.capturedContentType || "").toLowerCase();
  if (ct.startsWith("video/")) return true;
  if (item.capturedResourceType === "media") return true;
  return false;
}

/**
 * Upstream headers for CDN verification probes. Instagram's CDN edge rejects
 * (403) or deflects referer-less, UA-only probes, while the real media
 * transfer (see media-proxy UPSTREAM_HEADERS) always carries a browser
 * identity + Instagram referer. A probe MUST look like the transfer it
 * predicts, or valid videos are discarded as "not found".
 *
 * Kept local (not imported from media-proxy) to avoid a module cycle:
 * media-proxy -> resolvers -> providers/index -> this module.
 */
const VERIFY_HEADERS: Record<string, string> = {
  "User-Agent": DESKTOP_UA,
  Accept: "video/mp4,video/*;q=0.9,*/*;q=0.5",
  Referer: "https://www.instagram.com/",
  "Accept-Language": "en-US,en;q=0.9",
};

const VERIFY_TIMEOUT_MS = 5_000;
/** CDN edge redirects (region hop, signature rotation) followed per probe. */
const VERIFY_MAX_REDIRECTS = 3;
/**
 * Bytes pulled per candidate to prove it is a real video. Enough for the
 * leading ISO-BMFF box, and never the whole file.
 */
const VERIFY_PROBE_BYTES = 65_536;
/**
 * Floor for a playable Instagram video. Instagram sometimes publishes a
 * degenerate "video" candidate next to the real one (an 80-byte
 * init/placeholder MP4 that reports `video/mp4`); streaming it produces an
 * unplayable file, so anything smaller than this is treated as not-a-video.
 */
const MIN_PLAYABLE_VIDEO_BYTES = 16_384;
/**
 * Drop Instagram's embedded `bytestart`/`byteend` slice window from a CDN URL.
 *
 * Those two params tell the edge to answer with that slice INSTEAD of the
 * requested Range, so an unmodified probe received a 56-byte `sidx` fragment
 * rather than the real file head. Two things broke because of it:
 *
 *  - the container header was read from the wrong bytes, and
 *  - `Content-Length`/`Content-Range` described the slice, not the object, so
 *    the "largest rendition wins" ordering compared slice lengths.
 *
 * Every other signed param (`oh`, `oe`, `_nc_*`, `efg`) is left byte-identical,
 * matching the streaming route, which already relies on this being safe.
 * Returns the input unchanged when it carries no slice.
 */
export function withoutEmbeddedByteSlice(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  if (!parsed.searchParams.has("bytestart") || !parsed.searchParams.has("byteend")) {
    return rawUrl;
  }
  parsed.searchParams.delete("bytestart");
  parsed.searchParams.delete("byteend");
  return parsed.toString();
}

export interface EmbeddedByteWindow {
  start: number;
  end: number;
}

/**
 * The CDN URL's own embedded bytestart/byteend slice window, if both params
 * are present and sane. Pure and unit-tested.
 */
export function parseEmbeddedByteWindow(rawUrl: string): EmbeddedByteWindow | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const startRaw = parsed.searchParams.get("bytestart");
  const endRaw = parsed.searchParams.get("byteend");
  if (startRaw === null || endRaw === null) return null;
  const start = Number.parseInt(startRaw, 10);
  const end = Number.parseInt(endRaw, 10);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    return null;
  }
  return { start, end };
}

/**
 * True when an upstream response IS the embedded window rather than the
 * requested head: a 206 whose Content-Range equals the window, or a 200
 * whose body length equals the window length with no Content-Range. Pure
 * and unit-tested. Header/value inspection only — never the URL or bytes.
 */
export function responseMatchesEmbeddedWindow(
  response: { status: number; headers: { get(name: string): string | null } },
  window: EmbeddedByteWindow
): boolean {
  const contentRange = response.headers.get("content-range");
  if (contentRange) {
    const match = /^bytes\s+(\d+)-(\d+)\//.exec(contentRange.trim());
    if (!match) return false;
    return Number.parseInt(match[1], 10) === window.start && Number.parseInt(match[2], 10) === window.end;
  }
  if (response.status === 200) {
    const length = Number.parseInt(response.headers.get("content-length") || "", 10);
    return Number.isSafeInteger(length) && length === window.end - window.start + 1;
  }
  return false;
}

/**
 * Decode Instagram's `efg` URL param (base64url JSON carrying the encoder
 * packaging label). Null when absent or undecodable — never throws.
 */
function decodeEfgTag(rawUrl: string): string | null {
  let efg: string | null;
  try {
    efg = new URL(rawUrl).searchParams.get("efg");
  } catch {
    return null;
  }
  if (!efg) return null;
  try {
    const normalized = efg.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    return Buffer.from(padded, "base64").toString("utf8");
  } catch {
    return null;
  }
}

/**
 * True when a CDN URL is a DASH segment/fragment rather than a progressive
 * MP4 — detected from Instagram's own `efg` packaging label (e.g.
 * `vencode_tag: "...dash_ln_heaac_vbr3_audio"`).
 *
 * PRODUCTION ROOT CAUSE (Sep 2026, verified against the failing URL): a
 * `...dash_..._audio` segment with `bytestart=0&byteend=823` passed as a
 * "video" candidate. Served through the proxy it answered 206 with an
 * 824-byte audio init segment: the player read a 40s duration from its moov
 * (matching `duration_s:40`), reported Resolution Unknown (no video track),
 * stalled mid-playback, and /api/audio received a fragment FFmpeg cannot
 * decode. DASH segments are only playable through Instagram's own MSE player
 * — a progressively-streamed `<video>` can never play them, so they are
 * rejected before any probe traffic, not ranked.
 */
export function isDashSegmentUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    // A `.m4s` path is by definition a fragmented DASH media segment — never
    // a progressive representation, whatever its query string claims.
    if (parsed.pathname.toLowerCase().endsWith(".m4s")) return true;
    const params = parsed.searchParams;
    const hasSliceMarkers = params.has("bytestart") || params.has("byteend");
    if (!hasSliceMarkers) return false;
    const decoded = decodeEfgTag(raw);
    return decoded !== null && /dash/i.test(decoded);
  } catch {
    return false;
  }
}

/** Leading ISO-BMFF box types that identify real MP4 media. */
const MP4_BOX_TYPES = ["ftyp", "styp", "moov", "moof", "sidx", "emsg", "free", "skip"] as const;

/**
 * Bounded fan-out for candidate verification (§4). At most this many CDN
 * probes are ever in flight: a parallel burst exhausts serverless sockets and
 * invites egress throttling whose failures look exactly like expired CDN URLs
 * but are self-inflicted. Verification additionally runs in score order with
 * early stop (see verifyInPriorityOrder), so DASH segments — partitioned out
 * before this point — never earn traffic at all.
 */
const VERIFY_CONCURRENCY = readBoundedInt("VERIFY_CONCURRENCY", 4, 1, 8);

/**
 * Bounded parallel map preserving input order. Candidate verification fans
 * out over dozens of CDN URLs; unbounded parallelism exhausts serverless
 * sockets and invites egress throttling whose failures look exactly like
 * expired CDN URLs but are self-inflicted. Pure helper, unit-tested.
 */
export async function mapWithLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await fn(items[index] as T, index);
    }
  });
  await Promise.all(workers);
  return results;
}

export interface VideoVerification {
  ok: boolean;
  /** Machine-readable cause for safe diagnostic tallies (never a URL). */
  reason:
    | "verified-mp4-path"
    | "verified-content-type"
    | "untrusted-host"
    | "malformed-url"
    | "expired-or-forbidden"
    | "not-found"
    | "unexpected-status"
    | "unsafe-redirect"
    | "too-many-redirects"
    | "probe-failed"
    | "degenerate-payload"
    | "not-mp4-payload"
    | "audio-only-payload"
    | "dash-segment";
  /** Log-safe CDN identity (host + pathname, no query). */
  cdnHost: string | null;
  contentType: string | null;
  /** Probe HTTP status (200/206/403/...) — safe scalar for stale-URL triage. */
  status: number | null;
  /** Total upstream size in bytes when the CDN reported it (null = unknown). */
  contentLength: number | null;
  /**
   * Track handler types seen in the probe window. `null` means "unknown" — the
   * `moov` box was not fully inside the probe window, so the payload is NOT
   * classified and never rejected on this basis.
   */
  hasVideoTrack: boolean | null;
  hasAudioTrack: boolean | null;
}

function verifyFail(
  reason: VideoVerification["reason"],
  cdnHost: string | null = null
): VideoVerification {
  return {
    ok: false,
    reason,
    cdnHost,
    contentType: null,
    status: null,
    contentLength: null,
    hasVideoTrack: null,
    hasAudioTrack: null,
  };
}

/** True when the first bytes look like an ISO-BMFF (MP4) container. */
function looksLikeMp4(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  const box = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  return (MP4_BOX_TYPES as readonly string[]).includes(box);
}

interface Mp4Box {
  type: string;
  end: number;
  dataStart: number;
}

/**
 * Read one ISO-BMFF box header at `offset`, bounded by `limit`.
 *
 * Returns null (rather than guessing) whenever the box is truncated by the
 * probe window, malformed, or declares a 64-bit size — callers then treat the
 * track layout as unknown instead of misclassifying the payload.
 */
function readMp4Box(bytes: Uint8Array, offset: number, limit: number): Mp4Box | null {
  if (offset + 8 > limit) return null;
  const size =
    ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
  const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
  let dataStart = offset + 8;
  if (size === 1) {
    if (offset + 16 > limit) return null;
    const high =
      ((bytes[offset + 8] << 24) | (bytes[offset + 9] << 16) | (bytes[offset + 10] << 8) | bytes[offset + 11]) >>> 0;
    if (high !== 0) return null;
    const low =
      ((bytes[offset + 12] << 24) |
        (bytes[offset + 13] << 16) |
        (bytes[offset + 14] << 8) |
        bytes[offset + 15]) >>>
      0;
    dataStart = offset + 16;
    const extended = low;
    if (extended < dataStart - offset) return null;
    const end = offset + extended;
    if (end > limit) return null;
    return { type, end, dataStart };
  }
  const boxSize = size === 0 ? limit - offset : size;
  if (boxSize < dataStart - offset) return null;
  const end = offset + boxSize;
  if (end > limit) return null;
  return { type, end, dataStart };
}

/** The `hdlr` handler type of a `trak` box, or null when it is not visible. */
function mp4TrackHandler(bytes: Uint8Array, trak: Mp4Box): string | null {
  let m = trak.dataStart;
  let mdia: Mp4Box | null = null;
  while (m + 8 <= trak.end) {
    const box = readMp4Box(bytes, m, trak.end);
    if (!box) return null;
    if (box.type === "mdia") {
      mdia = box;
      break;
    }
    m = box.end;
  }
  if (!mdia) return null;
  let h = mdia.dataStart;
  while (h + 8 <= mdia.end) {
    const box = readMp4Box(bytes, h, mdia.end);
    if (!box) return null;
    if (box.type === "hdlr") {
      // version+flags (4 bytes) then pre_defined (4 bytes), then handler_type.
      const at = box.dataStart + 8;
      if (at + 4 > box.end) return null;
      return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
    }
    h = box.end;
  }
  return null;
}

/**
 * Report which track handler types the probe window exposes.
 *
 * Instagram publishes a Reel as SPLIT TRACKS: a video-only MP4 plus a separate
 * audio-only MP4 for the same clip. The audio file is a perfectly valid ISO-BMFF
 * container served as `video/mp4` and usually larger than the minimum playable
 * size, so container + size checks alone cannot tell the two apart — only the
 * `moov` track list can.
 *
 * Returns null when the `moov` box is not fully inside the probe window, so a
 * real video that keeps its `moov` at the end of the file is never misjudged.
 */
export function mp4TrackKinds(bytes: Uint8Array): { video: boolean; audio: boolean } | null {
  if (bytes.length < 16) return null;
  let moov: Mp4Box | null = null;
  let o = 0;
  while (o + 8 <= bytes.length) {
    const box = readMp4Box(bytes, o, bytes.length);
    if (!box) return null;
    if (box.type === "moov") {
      moov = box;
      break;
    }
    o = box.end;
  }
  if (!moov) return null;
  let video = false;
  let audio = false;
  let seen = false;
  let t = moov.dataStart;
  while (t + 8 <= moov.end) {
    const box = readMp4Box(bytes, t, moov.end);
    if (!box) break;
    if (box.type === "trak") {
      const handler = mp4TrackHandler(bytes, box);
      if (handler === "vide") {
        video = true;
        seen = true;
      } else if (handler === "soun") {
        audio = true;
        seen = true;
      }
    }
    t = box.end;
  }
  return seen ? { video, audio } : null;
}

/** Total size from `Content-Range: bytes 0-65535/1234567`, else Content-Length. */
function totalSizeFrom(response: Response): number | null {
  const range = response.headers.get("content-range");
  if (range) {
    const match = /\/(\d+)\s*$/.exec(range);
    if (match) {
      const total = Number.parseInt(match[1], 10);
      if (Number.isFinite(total) && total > 0) return total;
    }
  }
  const length = response.headers.get("content-length");
  if (length) {
    const parsed = Number.parseInt(length, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

/**
 * Confirm a candidate is a playable video source WITHOUT downloading it.
 *
 * Rules:
 * - Only https URLs on the Instagram/Facebook CDN allowlist are probed
 *   (SSRF trust gate identical to the media proxy).
 * - One bounded ranged GET (`bytes=0-65535`) is issued with the same upstream
 *   identity the stream proxy uses (UA + video Accept + Instagram Referer) and
 *   cancelled after the first chunk, so a candidate is proven real without ever
 *   buffering the video. The old probe trusted any `.mp4` path and any
 *   `video/*` header, which let Instagram's placeholder/stub renditions through
 *   and broke playback with an unplayable file.
 * - A candidate passes only when the response is 200/206, the content type is
 *   `video/*`, the payload starts with an MP4 box, and the reported total size
 *   clears MIN_PLAYABLE_VIDEO_BYTES.
 * - Up to VERIFY_MAX_REDIRECTS are followed manually, each hop re-checked
 *   against the allowlist + private-host guard, so an open-redirect on the
 *   CDN can never turn the probe into an SSRF fetch.
 * - 401/403/404/410 mean the signed URL is expired or revoked: reported as
 *   such (the stream layer owns the single re-resolve recovery), never
 *   retried here — no retry loop.
 */
export async function verifyVideoCandidate(raw: string): Promise<VideoVerification> {
  if (!isTrustedCdnUrl(raw)) return verifyFail("untrusted-host");
  let current: string;
  try {
    current = unescapeInstagramString(raw);
    // Throws on malformed input.
    new URL(current);
  } catch {
    return verifyFail("malformed-url");
  }
  // DASH segments are rejected with zero network traffic: no probe of any
  // byte window can make a fragment progressively playable, and probing the
  // slice-stripped form only proves the WRONG bytes (the stream serves the
  // sliced URL). Host-only tally, never the URL.
  if (isDashSegmentUrl(current)) {
    let host: string | null = null;
    try {
      host = new URL(current).hostname.toLowerCase();
    } catch {
      host = null;
    }
    return verifyFail("dash-segment", host);
  }
  // The signed URL is ALWAYS probed verbatim first: stripping query params
  // before trying can invalidate the CDN signature, and a secondary-probe
  // failure must never be mistaken for an invalid original. Only when the
  // edge demonstrably answers with its embedded bytestart/byteend window
  // instead of the requested head is the window removed — once — with every
  // other signed param preserved byte-identically.
  const embeddedWindow = parseEmbeddedByteWindow(current);
  let sliceRetried = false;

  for (let hop = 0; hop <= VERIFY_MAX_REDIRECTS; hop++) {
    let parsed: URL;
    try {
      parsed = new URL(current);
    } catch {
      return verifyFail("malformed-url");
    }
    // Every hop (including the first) must stay on the trust allowlist:
    // a redirect target is attacker-influenced and re-checked from scratch.
    if (parsed.protocol !== "https:" || !isCdnMediaHost(parsed.hostname)) {
      return verifyFail("unsafe-redirect", parsed.hostname.toLowerCase());
    }
    if (isPrivateOrReservedHost(parsed.hostname.toLowerCase())) {
      return verifyFail("unsafe-redirect", parsed.hostname.toLowerCase());
    }
    const cdnHost = parsed.hostname.toLowerCase();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS);
    // A probe must never keep the process alive on its own.
    timer.unref?.();
    let response: Response | null = null;
    try {
      response = await fetch(current, {
        method: "GET",
        headers: { ...VERIFY_HEADERS, Range: `bytes=0-${VERIFY_PROBE_BYTES - 1}` },
        redirect: "manual",
        signal: controller.signal,
      });
    } catch {
      clearTimeout(timer);
      return verifyFail("probe-failed", cdnHost);
    } finally {
      clearTimeout(timer);
    }

    const status = response.status;
    const contentType = (response.headers.get("content-type") || "").toLowerCase();

    if (status === 200 || status === 206) {
      // Read up to the probe window, then cancel: the point is to see the
      // container header, never to buffer the video. The window is
      // ACCUMULATED across chunks — a single reader.read() may return a
      // truncated first chunk (a few bytes under load), and judging the
      // container from those bytes alone falsely rejected real videos as
      // "not-mp4-payload". Bounded by VERIFY_PROBE_BYTES with an iteration
      // cap so a chatty stream can neither spin nor balloon memory.
      let head: Uint8Array = new Uint8Array(0);
      let bodyEnded = false;
      try {
        const reader = response.body?.getReader();
        if (reader) {
          const chunks: Uint8Array[] = [];
          let total = 0;
          for (let reads = 0; reads < 32 && total < VERIFY_PROBE_BYTES; reads++) {
            const next = await reader.read();
            if (next.done) {
              bodyEnded = true;
              break;
            }
            const value = next.value;
            if (!value || value.length === 0) continue;
            const room = VERIFY_PROBE_BYTES - total;
            chunks.push(value.length > room ? value.slice(0, room) : value);
            total += Math.min(value.length, room);
          }
          if (chunks.length === 1) {
            head = chunks[0] as Uint8Array;
          } else if (chunks.length > 1) {
            head = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) {
              head.set(chunk, offset);
              offset += chunk.length;
            }
          }
          await reader.cancel().catch(() => {});
        }
      } catch {
        // Body already consumed/unavailable: fall through to the header checks.
      }
      await response.body?.cancel().catch(() => {});
      // Embedded-slice symptom on a mid-file window: these bytes are not the
      // file head and can never verify a container — retry once with only
      // the window removed. A bytestart=0 window IS the file head, so it
      // falls through and verifies directly below (Content-Range carries the
      // real total, and /api/stream already serves such URLs correctly).
      //
      // Two detectors, header first then body: the edge sometimes answers
      // with the slice while sending NO Content-Range/Content-Length at all
      // (headers carry no verdict). In that case the ONLY evidence is the
      // body itself — a stream that ends with exactly the window's byte count
      // is the slice, never a complete video (a real one clears the 16 KB
      // playable floor by orders of magnitude).
      const windowLength =
        embeddedWindow !== null ? embeddedWindow.end - embeddedWindow.start + 1 : null;
      const sliceByHeaders =
        !sliceRetried &&
        embeddedWindow !== null &&
        embeddedWindow.start > 0 &&
        responseMatchesEmbeddedWindow(response, embeddedWindow);
      const sliceByBody =
        !sliceRetried &&
        embeddedWindow !== null &&
        embeddedWindow.start > 0 &&
        windowLength !== null &&
        bodyEnded &&
        head.length === windowLength &&
        !response.headers.get("content-range");
      if (sliceByHeaders || sliceByBody) {
        const stripped = withoutEmbeddedByteSlice(current);
        if (stripped !== current) {
          sliceRetried = true;
          current = stripped;
          continue;
        }
      }

      // A 200/206 that is NOT video (HTML login page, thumbnail, JSON error) is
      // precisely the "wrong media candidate" case: reject, do not degrade.
      const isVideoContentType =
        contentType.startsWith("video/") ||
        ((contentType.includes("octet-stream") || contentType === "") &&
          (head.length === 0 || looksLikeMp4(head) || /\.mp4(?:$|[?#])/i.test(parsed.pathname + parsed.search)));
      if (!isVideoContentType) {
        return { ...verifyFail("unexpected-status", cdnHost), status };
      }
      const totalSize = totalSizeFrom(response);
      if (head.length > 0 && !looksLikeMp4(head)) {
        return { ...verifyFail("not-mp4-payload", cdnHost), status, contentType: contentType.split(";")[0] || null, contentLength: totalSize };
      }
      // Split-track detection: a valid container with an audio track and no
      // video track is Instagram's separate audio rendition for a Reel, never a
      // playable video. Rejected as a video candidate and surfaced as the
      // paired audio track during assembly. `tracks` is null when the `moov`
      // box fell outside the probe window, which leaves this payload undecided.
      const tracks = mp4TrackKinds(head);
      const hasVideoTrack = tracks ? tracks.video : null;
      const hasAudioTrack = tracks ? tracks.audio : null;
      if (tracks && !tracks.video && tracks.audio) {
        return {
          ...verifyFail("audio-only-payload", cdnHost),
          status,
          contentType: contentType.split(";")[0] || null,
          contentLength: totalSize,
          hasVideoTrack,
          hasAudioTrack,
        };
      }
      if (totalSize !== null && totalSize < MIN_PLAYABLE_VIDEO_BYTES) {
        return { ...verifyFail("degenerate-payload", cdnHost), status };
      }
      return {
        ok: true,
        reason: /\.mp4(?:$|[?#])/i.test(parsed.pathname + parsed.search)
          ? "verified-mp4-path"
          : "verified-content-type",
        cdnHost,
        status,
        contentType: contentType.split(";")[0],
        contentLength: totalSize,
        hasVideoTrack,
        hasAudioTrack,
      };
    }
    if (status >= 300 && status < 400) {
      const location = response.headers.get("location");
      if (!location) return { ...verifyFail("unsafe-redirect", cdnHost), status };
      let next: string;
      try {
        next = new URL(location, current).toString();
      } catch {
        return { ...verifyFail("unsafe-redirect", cdnHost), status };
      }
      if (hop === VERIFY_MAX_REDIRECTS) return { ...verifyFail("too-many-redirects", cdnHost), status };
      current = next;
      continue;
    }
    if (status === 401 || status === 403 || status === 404 || status === 410) {
      return {
        ...verifyFail(status === 404 ? "not-found" : "expired-or-forbidden", cdnHost),
        status,
        contentType: contentType || null,
      };
    }
    if (status === 429) {
      return { ...verifyFail("unexpected-status", cdnHost), status };
    }
    return { ...verifyFail("unexpected-status", cdnHost), status };
  }
  return verifyFail("too-many-redirects");
}

async function isVerifiedVideoUrl(raw: string): Promise<boolean> {
  return (await verifyVideoCandidate(raw)).ok;
}

/**
 * Bounded number of CDN probes the no-browser fast paths may spend ranking
 * video candidates. One bounded ranged GET per candidate — never a fan-out,
 * never a loop, never a new Instagram page request (the pool is built only
 * from documents already fetched).
 */
const MAX_FASTPATH_SELECTION_PROBES = 6;

export interface ReelVideoSelection {
  videoUrl: string;
  size: number;
  /** True when the probe saw both a video and an audio track in one file. */
  combined: boolean;
  /** Same-clip split audio rendition, paired when the video is not combined. */
  audioUrl: string | null;
  probedCount: number;
  /**
   * Rendition dimensions from the media graph (video_versions), when the
   * winning candidate carried them. Surfaced on the result so Resolution is
   * known at resolve time instead of staying Unknown until the element loads.
   */
  width: number | null;
  height: number | null;
}

/**
 * Ranked Reel/video candidate selection for the no-browser fast paths.
 *
 * EXACT POINT WHERE AUDIO WAS LOST: the fast paths returned the FIRST
 * verified video URL (og:video, then embed order) with no audio ranking, so a
 * video-only rendition won while an audible rendition for the same clip sat
 * later in the pool — the preview played silent behind a visible speaker
 * icon, and /api/audio received a file with no audio stream.
 *
 * Rules (same as the browser assembly, enforced here for the fast paths):
 *  - an audio-only rendition is NEVER selected as the video;
 *  - a combined (video+audio) rendition outranks a larger silent one;
 *  - otherwise the largest verified video wins, with the largest split audio
 *    rendition paired as `audioUrl` when the winner is not combined;
 *  - null when no candidate verifies (caller falls through to the browser).
 * Never throws: a probe failure just skips that candidate.
 */
export async function selectReelVideo(
  candidates: Array<{ url: string; width?: number | null; height?: number | null }>,
  maxProbes = MAX_FASTPATH_SELECTION_PROBES
): Promise<ReelVideoSelection | null> {
  const seen = new Set<string>();
  const videos: Array<{
    url: string;
    size: number;
    combined: boolean;
    width: number | null;
    height: number | null;
  }> = [];
  const audios: Array<{ url: string; size: number }> = [];
  let probed = 0;
  for (const candidate of candidates) {
    const raw = candidate?.url;
    if (typeof raw !== "string" || raw.length === 0 || seen.has(raw)) continue;
    seen.add(raw);
    if (probed >= maxProbes) break;
    probed++;
    let check: VideoVerification;
    try {
      check = await verifyVideoCandidate(raw);
    } catch {
      continue;
    }
    if (check.reason === "audio-only-payload") {
      audios.push({ url: raw, size: check.contentLength ?? 0 });
      continue;
    }
    if (!check.ok) continue;
    const width = typeof candidate.width === "number" && candidate.width > 0 ? candidate.width : null;
    const height = typeof candidate.height === "number" && candidate.height > 0 ? candidate.height : null;
    videos.push({
      url: raw,
      size: check.contentLength ?? 0,
      combined: check.hasVideoTrack === true && check.hasAudioTrack === true,
      width,
      height,
    });
  }
  if (videos.length === 0) return null;
  // Audible outranks bytes (same rule as compareReelVideoCandidates); size
  // breaks ties within each tier.
  videos.sort((a, b) => Number(b.combined) - Number(a.combined) || b.size - a.size);
  audios.sort((a, b) => b.size - a.size);
  const winner = videos[0];
  return {
    videoUrl: winner.url,
    size: winner.size,
    combined: winner.combined,
    audioUrl: !winner.combined && audios.length > 0 ? audios[0].url : null,
    probedCount: probed,
    width: winner.width,
    height: winner.height,
  };
}

/**
 * Embed endpoint candidate pool.
 *
 * `items` is the slide list to rank; `hasMore`/`endCursor` mirror the
 * structured sidecar's page_info so a caller can tell a COMPLETE collection
 * from a truncated one before trusting a fast path.
 */
export interface EmbedCandidates {
  items: ExtractedMedia[];
  hasMore: boolean;
  endCursor: string | null;
  /**
   * True when `items` came from a structured `edge_sidecar_to_children` /
   * `carousel_media` collection (a real multi-slide carousel), false when they
   * were tag-scraped from a document without one (single photo, single video
   * post, Reel). Lets callers tell a genuine carousel from a single-video post
   * whose poster image was scraped alongside its video.
   */
  structured: boolean;
}

/**
 * Structured sidecar children first: `gql_data.shortcode_media` carries the
 * real carousel — every slide, in order, with dimensions. Tag-scraping the
 * same document instead re-collects those slides as double-escaped URL
 * variants (which pathname-dedupe cannot collapse) plus page chrome such as
 * the author avatar, inflating a 3-slide post to 7 items. So when the
 * structured collection exists it is THE list; the scrape is only a fallback
 * for documents without one (single photos, Reels), where avatar/thumbnail
 * renditions are dropped so chrome can never become a result.
 */
export function collectEmbedCandidates(embedHtml: string): EmbedCandidates {
  const embedSidecar = extractSidecarFromEmbedHtml(embedHtml);
  if (embedSidecar.items.length > 0) {
    return {
      items: embedSidecar.items,
      hasMore: embedSidecar.hasMore,
      endCursor: embedSidecar.endCursor,
      structured: true,
    };
  }
  const scraped = extractMediaFromHtml(embedHtml).filter(
    (item) => item.type === "video" || !isLikelyPostThumbnailUrl(item.url)
  );
  if (scraped.length > 0) {
    return { items: scraped, hasMore: false, endCursor: null, structured: false };
  }

  // Instagram's current embed shell can place the signed media URLs in
  // bootstrap JSON without `gql_data`, `display_url`, or an <img>/<video>
  // attribute. Keep this fallback deliberately narrow: only trusted CDN
  // hosts and real media extensions are accepted, and profile/static chrome
  // is excluded before the URL reaches the resolver.
  const seen = new Set<string>();
  const bootstrap: ExtractedMedia[] = [];
  const urlPattern =
    /https:\/\/[^"'\\\s<]*(?:cdninstagram\.com|fbcdn\.net)[^"'\\\s<]*(?:\.(?:jpe?g|png|webp|gif|heic|mp4))(?:\?[^"'\\\s<]*)?/gi;
  for (const match of embedHtml.matchAll(urlPattern)) {
    const raw = unescapeInstagramString(match[0]);
    if (!isTrustedCdnUrl(raw)) continue;
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      continue;
    }
    const type = /\.(?:mp4)(?:$|\?)/i.test(parsed.pathname + parsed.search) ? "video" : "image";
    if (type === "image" && isLikelyPostThumbnailUrl(raw)) continue;
    const key = `${type}:${parsed.href}`;
    if (seen.has(key)) continue;
    seen.add(key);
    bootstrap.push({ url: raw, type, width: null, height: null, source: "embed-html" });
  }
  if (bootstrap.length > 0) {
    return { items: bootstrap, hasMore: false, endCursor: null, structured: false };
  }
  return { items: scraped, hasMore: false, endCursor: null, structured: false };
}

/**
 * Plain-HTTP page fetch shared by metadata extraction and the dedicated
 * audio-page resolver. Returns raw HTML, or null on any failure.
 */
interface PageFetchResult {
  html: string | null;
  status: number | null;
  contentType: string | null;
  finalHost: string | null;
  finalPath: string | null;
  error: string | null;
  /**
   * Upstream `Retry-After` (seconds, clamped) when Instagram sent one with a
   * throttle response. Null otherwise. Lets the resolve routes answer a
   * genuine 429 with the same backoff Instagram asked for.
   */
  retryAfterSeconds: number | null;
}

/**
 * Parse an upstream `Retry-After` value (delta-seconds or HTTP-date) into a
 * bounded second count. Null when absent or unparsable — never NaN, never
 * negative, never unbounded.
 */
export function parseRetryAfterSeconds(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const delta = Number.parseInt(trimmed, 10);
  if (Number.isSafeInteger(delta) && delta >= 0) {
    return Math.min(delta, 300);
  }
  const when = Date.parse(trimmed);
  if (Number.isFinite(when)) {
    const seconds = Math.ceil((when - Date.now()) / 1000);
    if (seconds > 0) return Math.min(seconds, 300);
  }
  return null;
}

/**
 * Plain-fetch budget: 7s. Healthy Instagram page fetches finish in ~1s; a
 * fetch still hanging past 7s means the path is struggling and the 15s
 * overall resolver deadline is already unwinnable — fail the prefetch fast
 * so the browser pass (or its honest fallback) starts sooner. Single-shot,
 * never retried.
 */
/**
 * Instagram's public oEmbed answers 400 with an unappealable account gate
 * when the reel is not offered to anonymous viewers. A normal public reel
 * answers 200. Network failures return null so the browser path still runs.
 */
async function fetchReelAccountGate(shortcode: string): Promise<"account-limited" | null> {
  if (!/^[A-Za-z0-9_-]{5,30}$/.test(shortcode)) return null;
  try {
    const endpoint = `https://www.instagram.com/api/v1/oembed/?url=${encodeURIComponent(`https://www.instagram.com/reel/${shortcode}/`)}`;
    const res = await fetch(endpoint, {
      headers: {
        "User-Agent": DESKTOP_UA,
        Accept: "application/json",
        "X-IG-App-ID": IG_APP_ID,
      },
      redirect: "manual",
      signal: AbortSignal.timeout(7_000),
    });
    if (res.status !== 400) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const text = await res.text();
    if (text.length > 8_000) return null;
    const limited =
      text.includes("geoblock_required") ||
      text.includes("People under 13") ||
      text.includes("set limits on who can see");
    return limited ? "account-limited" : null;
  } catch {
    return null;
  }
}

async function fetchPageSnapshot(url: string, timeoutMs = 7_000): Promise<PageFetchResult> {
  try {
    // Instagram serves anonymous clients a video-stripped page (HTTP 200 but
    // no playable video data anywhere). When the operator configured the
    // server-side viewer session, attach it so reels/videos/posts resolve
    // with real media. The secret travels only to instagram.com, is
    // CR/LF-guarded at the source, and is never logged (only a boolean).
    // Use DESKTOP_UA for Reel/Video/Post pages: Instagram's bot-detection
    // strips og:video and all playable video URLs from mobile-identity
    // responses (HTTP 200, no login-wall, but zero media). The same bisect
    // that fixed the Puppeteer navigation identity (see lines below) applies
    // here: desktop UA returns the full media document including og:video.
    // Stories stay on MOBILE_UA — they are fetched for metadata only (image
    // extraction, og:image) and their extraction path does not depend on og:video.
    const isVideoContent = /instagram\.com\/(reel|p|tv)\//i.test(url);
    const headers: Record<string, string> = {
      "User-Agent": isVideoContent ? DESKTOP_UA : MOBILE_UA,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      ...(isVideoContent ? { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "none", "Sec-Fetch-User": "?1" } : {}),
    };
    const sessionCookie = getInstagramSessionCookie();
    // Only a COMPLETE session (sessionid + csrftoken) is attached to a page
    // snapshot. A sessionid without its csrftoken is silently rejected by
    // Instagram (302 → /login for every reel/video/post hit), which turns
    // this ~1s prefetch into a ~6s redirect-follow against the login page
    // for zero media. Anonymous prefetch keeps the fast paths intact; the
    // browser pass carries the session when it is whole.
    if (sessionCookie && sessionCookie.includes("csrftoken=")) {
      headers.Cookie = sessionCookie;
    }
    const res = await fetch(url, {
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });

    const ct = res.headers.get("content-type") || "";
    const final = new URL(res.url || url);
    const base = {
      status: res.status,
      contentType: ct || null,
      finalHost: final.hostname,
      finalPath: final.pathname,
      error: null,
      retryAfterSeconds: parseRetryAfterSeconds(res.headers.get("retry-after")),
    };
    if (!res.ok || (!ct.includes("text/html") && !ct.includes("application/xhtml"))) {
      await res.body?.cancel().catch(() => {});
      return { ...base, html: null };
    }
    let bodyTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const bodyTimeout = new Promise<never>((_, reject) => {
        bodyTimer = setTimeout(() => reject(new Error("page-body-timeout")), timeoutMs);
      });
      const html = await Promise.race([res.text(), bodyTimeout]);
      return { ...base, html };
    } catch (error) {
      await res.body?.cancel().catch(() => {});
      return {
        ...base,
        html: null,
        error: error instanceof Error ? error.name : "page-body-failed",
      };
    } finally {
      if (bodyTimer) clearTimeout(bodyTimer);
    }
  } catch (error) {
    return {
      html: null,
      status: null,
      contentType: null,
      finalHost: null,
      finalPath: null,
      error: error instanceof Error ? error.name : "fetch-failed",
      retryAfterSeconds: null,
    };
  }
}

export async function fetchPageHtml(url: string, timeoutMs = 7_000): Promise<string | null> {
  return (await fetchPageSnapshot(url, timeoutMs)).html;
}

/**
 * Detect the anonymous-access blocks Instagram puts in front of a page fetch,
 * so a blocked request is reported honestly instead of being carried on into
 * Chromium and surfacing as a misleading "no media found".
 *
 * - HTTP 429 ONLY is the explicit throttle response (genuine rate limiting).
 *   A 403 is NOT throttling: it is Instagram refusing this client/URL
 *   (bot-defence, forbidden, revoked), and mislabelling it as a rate limit
 *   is exactly what produced false "Instagram is rate-limiting requests"
 *   errors for ordinary failures. A 403 page is left to the normal flow so it
 *   fails honestly (VIDEO_SOURCE_NOT_FOUND / CONTENT_UNAVAILABLE).
 * - A redirect onto the login route: Instagram serves the login page to
 *   gated/anonymous clients instead of the post. Only treated as a block when
 *   no usable HTML came back, so a genuine private post (which still returns
 *   the real page) is unaffected. This is a gate, not throttling, so it never
 *   maps to a rate-limit code.
 *
 * Returns a machine-readable reason, or null when the page is usable.
 */
export function detectInstagramAccessBlock(meta: {
  pageStatus: number | null;
  pageFinalPath: string | null;
  pageFinalHost: string | null;
  htmlLength: number;
}): "rate-limited" | "login-redirect" | null {
  if (meta.pageStatus === 429) return "rate-limited";
  if (
    /^\/(accounts\/)?login\/?$/i.test(meta.pageFinalPath ?? "") &&
    (meta.htmlLength === 0 || /instagram\.com$/i.test(meta.pageFinalHost ?? ""))
  ) {
    return "login-redirect";
  }
  return null;
}

/**
 * Determine from page HTML whether the configured server-side session was
 * actually ACCEPTED by Instagram (vs silently ignored, e.g. expired
 * sessionid). Scans the viewer's own bootstrap markers:
 *  - `"is_authenticated":true` → accepted;
 *  - `"is_authenticated":false` (or an explicit null viewer) → rejected;
 *  - markers absent → null (unknown; caller must not decide on it).
 *
 * Null-safe by design: when Instagram omits these markers the result is
 * null and every caller keeps its previous behavior. Never throws, never
 * touches secrets — it only reads true/false/null literals.
 */
export function detectSessionAccepted(html: string | null | undefined): boolean | null {
  if (typeof html !== "string" || html.length === 0) return null;
  if (/"is_authenticated"\s*:\s*true/i.test(html)) return true;
  if (/"is_authenticated"\s*:\s*false/i.test(html)) return false;
  if (/"viewer"\s*:\s*null/i.test(html)) return false;
  return null;
}

function isLikelyProfileImageUrl(url: string): boolean {
  try {
    return /\/t51\.[^/]+-19\//i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/**
 * Tiny / UI / avatar renditions that must never become carousel slides.
 * Instagram serves every real post image at ≥640px (usually 1080); anything
 * sized like s150/s320 in the path or `stp=` transform is chrome, not a slide.
 */
function isLikelyPostThumbnailUrl(url: string): boolean {
  if (isLikelyProfileImageUrl(url) || isLikelyStaticInstagramAssetUrl(url)) return true;
  try {
    const u = new URL(url);
    const hay = `${u.pathname}?${u.search}`.toLowerCase();
    if (hay.includes("profile_pic") || hay.includes("avatar")) return true;
    if (/[/_]s(64|75|100|130|150|240|320)x\d+/i.test(hay)) return true;
    if (/stp=[^&]*_(?:s(64|75|100|130|150|240|320)x|e15)/i.test(hay)) return true;
    return false;
  } catch {
    return false;
  }
}

function isLikelyStaticInstagramAssetUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.hostname.toLowerCase() === "static.cdninstagram.com" || parsed.pathname.startsWith("/rsrc.php");
  } catch {
    return false;
  }
}

export async function fetchMetadata(url: string): Promise<{
  ogImage: string | null;
  ogVideo: string | null;
  embeddedMedia: ExtractedMedia[];
  pageStatus: number | null;
  pageContentType: string | null;
  pageFinalHost: string | null;
  pageFinalPath: string | null;
  pageError: string | null;
  pageRetryAfterSeconds: number | null;
  htmlLength: number;
  hasChallenge: boolean;
  title: string | null;
  description: string | null;
  author: Author | null;
  loginWall: boolean;
  /**
   * Whether the page HTML shows the server-side session as accepted
   * (true), rejected (false), or carries no verdict (null — never decide
   * on null).
   */
  sessionAccepted: boolean | null;
}> {
  const empty = {
    ogImage: null,
    ogVideo: null,
    embeddedMedia: [],
    pageStatus: null,
    pageContentType: null,
    pageFinalHost: null,
    pageFinalPath: null,
    pageError: null,
    pageRetryAfterSeconds: null,
    htmlLength: 0,
    hasChallenge: false,
    title: null,
    description: null,
    author: extractAuthorFromUrl(url),
    loginWall: false,
    sessionAccepted: null,
  };
  try {
    const page = await fetchPageSnapshot(url);
    const html = page.html;
    const pageInfo = {
      pageStatus: page.status,
      pageContentType: page.contentType,
      pageFinalHost: page.finalHost,
      pageFinalPath: page.finalPath,
      pageError: page.error,
      pageRetryAfterSeconds: page.retryAfterSeconds,
      htmlLength: html?.length || 0,
    };
    if (!html) return { ...empty, ...pageInfo };

    const hasChallenge = /suspicious activity|verify your identity/i.test(html);

    // Instagram serves its login page (with ITS OWN og:image) to anonymous
    // requests for gated content. Never treat that as the post's media.
    if (
      html.includes('name="username"') ||
      html.includes("Log in to Instagram") ||
      html.includes("loginForm") ||
      html.includes('"requireLogin":true')
    ) {
      return { ...empty, ...pageInfo, hasChallenge, loginWall: true };
    }

    const ogImageMatch =
      html.match(/property=["']og:image["'][^>]*content=["']([^"']+)["']/) ||
      html.match(/content=["']([^"']+)["'][^>]*property=["']og:image["']/) ||
      html.match(/name=["']twitter:image["'][^>]*content=["']([^"']+)["']/);

    const ogVideoMatch =
      html.match(/property=["']og:video(?:_secure_url)?["'][^>]*content=["']([^"']+)["']/) ||
      html.match(/content=["']([^"']+)["'][^>]*property=["']og:video(?:_secure_url)?["']/) ||
      html.match(/name=["']twitter:player:stream["'][^>]*content=["']([^"']+)["']/);

    const rawImage = ogImageMatch ? unescapeInstagramString(ogImageMatch[1]) : null;
    let rawVideo = ogVideoMatch ? unescapeInstagramString(ogVideoMatch[1]) : null;

    // No-browser fallback scan: some pages embed video data as JSON without
    // an og:video tag. Same patterns (and CDN trust gate below) as the
    // Puppeteer interception path, so serverless resolves gain coverage.
    const embeddedMedia = extractMediaFromJson(html).filter((item) => isTrustedCdnUrl(item.url));
    if (!rawVideo) {
      for (const item of embeddedMedia) {
        if (item.type === "video") {
          rawVideo = item.url;
          break;
        }
      }
    }

    return {
      ogImage: rawImage && isTrustedCdnUrl(rawImage) ? rawImage : null,
      ogVideo: rawVideo && isTrustedCdnUrl(rawVideo) ? rawVideo : null,
      embeddedMedia,
      ...pageInfo,
      hasChallenge,
      title: extractTitleFromHtml(html),
      description: extractDescriptionFromHtml(html),
      author: extractAuthorFromHtml(html) || extractAuthorFromUrl(url),
      loginWall: false,
      sessionAccepted: detectSessionAccepted(html),
    };
  } catch {
    return empty;
  }
}

const SIDECAR_PAGE_TIMEOUT_MS = 8_000;
// Keep following pagination until Instagram says the collection is complete;
// the ceiling is only a defensive guard against a malformed cursor loop.
const SIDECAR_MAX_EXTRA_PAGES = 100;

/**
 * Follow a sidecar `end_cursor` with a plain-HTTP request against the same API
 * endpoint the browser used. Returns the next structured page, or null when
 * the provider refuses (login/session-gated — the caller keeps whatever was
 * already collected and logs the outcome honestly). Never throws.
 */
async function fetchSidecarPage(requestUrl: string, endCursor: string): Promise<SidecarPage | null> {
  try {
    let url = requestUrl;
    const encoded = encodeURIComponent(endCursor);
    if (/"after":"[^"]*"/.test(url)) {
      url = url.replace(/"after":"[^"]*"/, `"after":"${endCursor}"`);
    } else if (/after%22%3A%22[^&"]*/i.test(url)) {
      url = url.replace(/after%22%3A%22[^&"]*/i, `after%22%3A%22${encoded}`);
    } else if (/([?&])after=([^&]*)/.test(url)) {
      url = url.replace(/([?&])after=([^&]*)/, `$1after=${encoded}`);
    } else {
      url = `${url}${url.includes("?") ? "&" : "?"}after=${encoded}`;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SIDECAR_PAGE_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          "User-Agent": MOBILE_UA,
          Accept: "application/json",
          "Accept-Language": "en-US,en;q=0.9",
          Referer: "https://www.instagram.com/",
          "X-IG-App-ID": "936619743392459",
        },
        redirect: "manual",
      });
      const ct = res.headers.get("content-type") || "";
      if (!res.ok || !ct.includes("json")) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const text = await res.text();
      return extractSidecarFromJson(text);
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

export class PuppeteerProvider extends BaseProvider {
  readonly name = "puppeteer";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private browser: any = null;
  private launching: Promise<void> | null = null;
  private closing = false;
  private lastUsedAt = 0;
  /** Idle timer that releases Chromium memory when traffic goes quiet. */
  private idleTimer: NodeJS.Timeout | null = null;
  /** Live page-slot leases (released in `resolveInternal`'s finally). */
  private pageSlotLeases: Lease[] = [];

  /** Is the retained browser handle still attached to a live process? */
  private isBrowserConnected(): boolean {
    const browser = this.browser;
    if (!browser) return false;
    try {
      if (typeof browser.isConnected === "function") return Boolean(browser.isConnected());
      if (typeof browser.connected === "boolean") return browser.connected;
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Drop the browser handle so the next use relaunches Chromium. Used after
   * a dead-connection failure so the SAME URL works again on retry instead of
   * every future resolve failing with the stale handle.
   *
   * `resetBrowser` is now strictly serialised: a launch already in flight is
   * left to finish, and a handle installed after a reset is closed instead of
   * leaked. That removes the double-launch/orphan race.
   */
  private resetBrowser(reason: string): void {
    const had = Boolean(this.browser);
    this.browser = null;
    this.lastUsedAt = 0;
    this.clearIdleTimer();
    if (this.launching) {
      // A launch is in flight. When it settles it installs its own handle;
      // remember we want it gone so it is closed instead of retained.
      void this.launching
        .then(() => this.closeOrphanedBrowser())
        .catch(() => {});
      return;
    }
    if (had) {
      logger.warn("Puppeteer browser handle reset", { reason });
    }
  }

  /** Close a browser that was installed after a reset requested. */
  private async closeOrphanedBrowser(): Promise<void> {
    const orphan = this.browser;
    this.browser = null;
    if (!orphan) return;
    try {
      await orphan.close();
      logger.info("Puppeteer orphaned browser closed");
    } catch {
      /* already gone */
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /**
   * Chromium keeps hundreds of MB resident. When traffic goes quiet, release
   * it rather than holding that memory for the life of the process. The next
   * resolve relaunches transparently.
   */
  private scheduleIdleRelease(): void {
    this.clearIdleTimer();
    if (!this.browser || BROWSER_IDLE_TTL_MS <= 0) return;
    const timer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pageSlotLeases.length > 0) {
        this.scheduleIdleRelease();
        return;
      }
      if (this.browser) {
        void this.closeBrowser("idle-timeout");
      }
    }, BROWSER_IDLE_TTL_MS);
    // Never let the idle timer hold the process open.
    timer.unref?.();
    this.idleTimer = timer;
  }

  private async closeBrowser(reason: string): Promise<void> {
    const browser = this.browser;
    this.browser = null;
    this.lastUsedAt = 0;
    this.clearIdleTimer();
    if (!browser) return;
    try {
      await browser.close();
      logger.info("Puppeteer browser closed", { reason });
    } catch (err) {
      logger.warn("Puppeteer browser close failed", {
        reason,
        error: err instanceof Error ? err.message : "unknown",
      });
    }
  }

  private async ensureBrowser(): Promise<void> {
    if (isDraining()) {
      throw createError("SERVER_SHUTTING_DOWN");
    }
    // A retained handle can outlive the Chromium it points at (crash, OOM
    // kill, idle teardown). Detect that up front and relaunch — otherwise
    // every resolve after the first death fails with "Connection closed.".
    if (this.browser && !this.isBrowserConnected()) {
      this.resetBrowser("stale-handle-detected");
    }
    if (this.browser) {
      this.lastUsedAt = Date.now();
      this.scheduleIdleRelease();
      return;
    }
    if (this.launching) {
      await this.awaitLaunch();
      this.lastUsedAt = Date.now();
      return;
    }

    // One launch at a time per process, ever. Concurrent launches were the
    // source of duplicate Chromium processes under load.
    this.launching = (async () => {
      if (isServerlessRuntime()) {
        await this.launchServerless();
      } else {
        const p = await getPuppeteer();
        let executablePath: string | undefined;
        try {
          const bundled = p.default.executablePath();
          if (typeof bundled === "string" && existsSync(bundled)) executablePath = bundled;
        } catch {
          executablePath = undefined;
        }
        if (!executablePath) {
          executablePath = localBrowserExecutable();
          if (executablePath) {
            logger.info("Puppeteer using installed browser", { executablePath });
          }
        }
        this.browser = await p.default.launch({
          headless: true,
          ...(executablePath ? { executablePath } : {}),
          args: [
            "--no-sandbox",
            "--disable-setuid-sandbox",
            "--disable-dev-shm-usage",
            "--disable-gpu",
            "--disable-features=VizDisplayCompositor",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-extensions",
            "--disable-blink-features=AutomationControlled",
            // Bounded per-tab memory so one heavy page cannot balloon the
            // renderer set and OOM the instance.
            "--js-flags=--max-old-space-size=512",
            "--renderer-process-limit=2",
          ],
        });
      }
      this.lastUsedAt = Date.now();
      this.scheduleIdleRelease();

      // Apply stealth patches manually
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const pages = await this.browser!.pages();
      for (const pg of pages) {
        await applyStealthPatches(pg);
      }

      logger.info("Puppeteer browser launched (stealth-patched)");
    })()
      .catch((err) => {
        // Never cache a failed launch: a rejected `launching` promise would
        // poison every later resolve. Clear it so the next attempt retries.
        this.browser = null;
        throw err;
      })
      .finally(() => {
        this.launching = null;
      });

    await this.awaitLaunch();
  }

  /**
   * Bounded wait for the single in-flight launch (own or shared). A hung
   * Chromium spawn fails fast with retryable PROVIDER_UNAVAILABLE instead of
   * pinning the waiter — and its already-acquired page slot — until the
   * provider deadline. The launch itself is not cancelled (Chromium offers
   * no safe abort mid-spawn); resetBrowser() makes a late success
   * orphan-close instead of installing a stale handle.
   */
  private async awaitLaunch(): Promise<void> {
    const launching = this.launching;
    if (!launching) return;
    let timeoutId: NodeJS.Timeout | null = null;
    const timeout = new Promise<"timeout">((resolve) => {
      timeoutId = setTimeout(() => resolve("timeout"), LAUNCH_TIMEOUT_MS);
      timeoutId.unref?.();
    });
    const done = launching.then(
      () => "launched" as const,
      () => "failed" as const
    );
    const outcome = await Promise.race([done, timeout]);
    if (timeoutId) clearTimeout(timeoutId);
    if (outcome === "timeout") {
      this.resetBrowser("launch-timeout");
      logger.error("Puppeteer BROWSER_LAUNCH_TIMEOUT", { timeoutMs: LAUNCH_TIMEOUT_MS });
      throw createError("PROVIDER_UNAVAILABLE");
    }
    if (outcome === "failed") {
      // Rethrow the original launch error (its chain already cleared the
      // poisoned state); a launch is never worth a second blind attempt here.
      await launching;
    }
  }

  /**
   * Open a page with ONE bounded recovery: if the connection is already dead
   * (the classic `Connection closed.` from a stale handle), relaunch the
   * browser and try once more. This keeps a dead browser from becoming a
   * user-visible failure on the very next request.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async openPageWithRecovery(): Promise<any> {
    try {
      await this.ensureBrowser();
      return await this.browser!.newPage();
    } catch (err) {
      if (!isConnectionLostError(err)) throw err;
      this.resetBrowser("newPage-failed");
      logger.warn("Puppeteer newPage hit a closed connection — relaunching once");
      await this.ensureBrowser();
      return await this.browser!.newPage();
    }
  }

  /**
   * Vercel/serverless launch path: headless-shell Chromium provided by
   * @sparticuz/chromium, driven via puppeteer-core. No locally installed
   * Chrome is used or required. The local launch path above is untouched.
   */
  private async launchServerless(): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const coreMod = (await import("puppeteer-core")) as any;
    const core = coreMod.default ?? coreMod;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const chromiumMod = (await import("@sparticuz/chromium")) as any;
    const chromium = chromiumMod.default ?? chromiumMod;

    // No WebGL needed for DOM/API extraction; skips swiftshader extraction.
    chromium.setGraphicsMode = false;
    const executablePath: string = await chromium.executablePath();
    const defaultArgsFn =
      typeof core.defaultArgs === "function" ? core.defaultArgs.bind(core) : null;
    const args: string[] = defaultArgsFn
      ? await defaultArgsFn({ args: chromium.args, headless: "shell" })
      : [...(chromium.args as string[])];

    this.browser = await core.launch({
      args,
      defaultViewport: { width: 375, height: 812, isMobile: true, hasTouch: true },
      executablePath,
      headless: "shell",
    });

    logger.info("Puppeteer serverless browser launched (@sparticuz/chromium)");
  }

  /**
   * Bounded browser concurrency. The central `puppeteer` workload gate is the
   * single source of truth for this ceiling (limit/queue/stale are read from the
   * same MAX_CONCURRENT_PAGES / PUPPETEER_QUEUE_WAIT_MS / PUPPETEER_STALE_MS
   * env vars) so `/api/health/capacity` reports the REAL number of in-flight
   * browser jobs instead of a parallel, invisible counter.
   *
   * Returns a lease the caller MUST release, or `null` when the queue window
   * elapsed (a controlled 503) or the caller went away.
   */
  private async acquirePageSlot(signal?: AbortSignal): Promise<Lease | null> {
    try {
      const lease = await getGate("puppeteer").acquire({ signal, waitMs: PAGE_SLOT_QUEUE_MS });
      this.pageSlotLeases.push(lease);
      return lease;
    } catch (err) {
      if (signal?.aborted) return null;
      logger.warn("Puppeteer page slot refused", {
        reason: err instanceof Error ? err.message : "unknown",
        inFlight: getGate("puppeteer").inFlight,
        limit: getGate("puppeteer").limit,
      });
      return null;
    }
  }

  /**
   * Fast path: plain-HTML metadata already yielded a direct video URL.
   * Used for Story and audio-clip recoveries, where a single verified video
   * is the whole result. REEL/VIDEO pages use the ranked selectReelVideo()
   * path instead, which compares every collected rendition for audio.
   */
  private async buildResultFromVideo(
    url: string,
    videoUrl: string,
    meta: { ogImage: string | null; title: string | null; description: string | null; author: Author | null }
  ): Promise<ResolverResult | null> {
    // Safe diagnostic: WHY a fast-path video was accepted or dropped. Only
    // the CDN host (no query/token) is logged, never the signed URL.
    const verification = await verifyVideoCandidate(videoUrl);
    if (!verification.ok) {
      logger.warn("Puppeteer fast-path video rejected, falling back to browser", {
        contentType: this.detectContentType(url),
        reason: verification.reason,
        cdnHost: verification.cdnHost,
        hasSession: isInstagramSessionConfigured(),
      });
      return null;
    }
    const contentType = this.detectContentType(url);
    const author = meta.author || extractAuthorFromUrl(url);
    const decodedAuthor: Author | null = author
      ? {
          username: author.username,
          displayName: author.displayName ? decodeHtmlEntities(author.displayName) : null,
        }
      : null;
    const rawTitle = meta.title || meta.description;
    const media: MediaItem[] = [
      {
        url: videoUrl,
        type: "video",
        width: null,
        height: null,
        duration: null,
        thumbnail: meta.ogImage,
        format: "mp4",
      },
    ];
    const combined =
      verification.hasVideoTrack === true && verification.hasAudioTrack === true;
    logger.info("Puppeteer resolve via fast metadata path (no browser)", {
      contentType,
      verifyReason: verification.reason,
      cdnHost: verification.cdnHost,
      upstreamContentType: verification.contentType,
      mediaCount: 1,
      selectedMediaType: "video",
      combined,
    });
    return {
      type: contentType,
      sourceUrl: url,
      thumbnail: meta.ogImage,
      title: rawTitle ? decodeHtmlEntities(rawTitle) : null,
      author: decodedAuthor,
      media,
    };
  }

  /**
   * Build a REEL/VIDEO result from a ranked selection. The video URL is
   * already probe-verified by selectReelVideo; the paired split audio (when
   * present) rides along as `audioUrl` so the preview plays sound through the
   * hidden companion track and /api/audio extracts the real clip audio.
   */
  private buildReelResult(
    url: string,
    selection: ReelVideoSelection,
    meta: { ogImage: string | null; title: string | null; description: string | null; author: Author | null }
  ): ResolverResult {
    const contentType = this.detectContentType(url);
    const author = meta.author || extractAuthorFromUrl(url);
    const decodedAuthor: Author | null = author
      ? {
          username: author.username,
          displayName: author.displayName ? decodeHtmlEntities(author.displayName) : null,
        }
      : null;
    const rawTitle = meta.title || meta.description;
    // Rendition dimensions from the media graph when the winner carried them:
    // Resolution is then known at resolve time instead of Unknown.
    const media: MediaItem[] = [
      {
        url: selection.videoUrl,
        type: "video",
        width: selection.width,
        height: selection.height,
        duration: null,
        thumbnail: meta.ogImage,
        format: "mp4",
        ...(selection.audioUrl ? { audioUrl: selection.audioUrl } : {}),
      },
    ];
    if (!selection.combined && !selection.audioUrl) {
      // Honest signal, not an error: verified playable video, but no audible
      // rendition was found in the collected pool.
      logger.warn("Puppeteer fast-path video-only, no paired audio in pool", {
        contentType,
        probed: selection.probedCount,
      });
    } else {
      logger.info("Puppeteer fast-path audible selection", {
        contentType,
        combined: selection.combined,
        audioPaired: Boolean(selection.audioUrl),
        probed: selection.probedCount,
        selectedMediaHost: hostnameOf(selection.videoUrl),
      });
    }
    return {
      type: contentType,
      sourceUrl: url,
      thumbnail: meta.ogImage,
      title: rawTitle ? decodeHtmlEntities(rawTitle) : null,
      author: decodedAuthor,
      media,
    };
  }

  /**
   * Provider entry point.
   *
   * Adds the two guarantees the internal implementation cannot give by itself:
   *  - a HARD deadline, so a hung page/evaluate can never hold a page slot
   *    and a browser connection forever;
   *  - cancellation, so a client that disconnects (or a shutdown) stops the
   *    expensive browser work instead of finishing into the void.
   *
   * The inner work is abandoned on timeout, but its page and slot are still
   * released because the `finally` in the internal implementation runs when
   * the page/browser is torn down; the abandoned promise is explicitly
   * swallowed so it can never surface as an unhandled rejection.
   */
  async resolve(
    url: string,
    onProgress?: ResolveProgressCallback,
    options?: ResolveCallOptions
  ): Promise<ResolverResult> {
    const controller = new AbortController();
    const external = options?.signal;
    const onExternalAbort = (): void => controller.abort(CLIENT_GONE_REASON);
    external?.addEventListener("abort", onExternalAbort, { once: true });
    inc("puppeteerJobs");
    // Log correlation only: the API request this browser work belongs to.
    // Never into responses, never to the frontend.
    const requestId = options?.requestId ?? null;

    // One hard deadline per resolve. A hung page must not be able to hold a
    // browser slot (and its Chromium memory) indefinitely.
    const deadline = setTimeout(() => controller.abort(DEADLINE_REASON), RESOLVE_DEADLINE_MS);
    deadline.unref?.();

    const work = this.resolveInternal(url, onProgress, controller.signal, requestId).finally(() => {
      clearTimeout(deadline);
      external?.removeEventListener("abort", onExternalAbort);
    });

    // Fail the caller immediately on abort instead of waiting for the
    // abandoned work to unwind; the work promise is still observed so it can
    // never become an unhandled rejection.
    const guard = new Promise<never>((_, reject) => {
      controller.signal.addEventListener(
        "abort",
        () => {
          if (controller.signal.reason === DEADLINE_REASON) {
            reject(createError("PROVIDER_TIMEOUT"));
            return;
          }
          const cancelled = new Error("resolve cancelled by caller");
          cancelled.name = "AbortError";
          reject(cancelled);
        },
        { once: true }
      );
    });

    try {
      return await Promise.race([work, guard]);
    } catch (err) {
      inc("puppeteerFailures");
      throw err;
    } finally {
      void work.catch(() => {});
    }
  }

  private async resolveInternal(
    url: string,
    onProgress: ResolveProgressCallback | undefined,
    signal: AbortSignal,
    requestId: string | null = null
  ): Promise<ResolverResult> {
    const startTime = Date.now();
    const timings: Record<string, number> = {};

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let page: any;
    let slot: Lease | null = null;
    try {
      if (signal.aborted) {
        throw createError("PROVIDER_TIMEOUT");
      }
      // Step 0: Fetch metadata via plain HTTP (~1s, no browser, no bot detection)
      const metaStart = Date.now();
      // For /p/ pages the carousel fast path also needs the embed endpoint —
      // start that GET now so it overlaps the metadata page fetch instead of
      // paying for two sequential round-trips on every post resolve.
      const shortcodeMatch = !url.toLowerCase().includes("/share/")
        ? /instagram\.com\/(?:[^/?#]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i.exec(url)
        : null;
      const shortcode = shortcodeMatch?.[1];
      // Status-aware embed fetch: the HTML is consumed by the fast paths
      // below, while the HTTP STATUS is a dead-link oracle (Instagram's
      // public embed endpoint 404s for removed/private shortcodes). One
      // shared promise — never a second request for the same document.
      const embedSnapshotPromise =
        shortcode
          ? fetchPageSnapshot(`https://www.instagram.com/p/${shortcode}/embed/`).catch(() => null)
          : null;
      const accountGatePromise = shortcode ? fetchReelAccountGate(shortcode) : Promise.resolve(null);
      const embedHtmlPromise = embedSnapshotPromise
        ? embedSnapshotPromise.then((snap) => snap?.html ?? null)
        : null;
      const fetchMeta = await fetchMetadata(url);
      timings.metadataMs = Date.now() - metaStart;
      onProgress?.(35, "Media source opened");

      const mainHasVideoSignals =
        Boolean(fetchMeta.ogVideo) || fetchMeta.embeddedMedia.some((item) => item.type === "video");
      if (shortcode && !mainHasVideoSignals) {
        const accountGate = await accountGatePromise;
        if (accountGate === "account-limited") {
          logger.info("Instagram oEmbed reports this reel is account-limited", { shortcode });
          const limited = createError("CONTENT_UNAVAILABLE");
          throw new AppError(
            limited.code,
            "Instagram is not offering a public video for this reel. The account limits who can see it.",
            limited.statusCode,
            {
              provider: "puppeteer",
              runtime: isServerlessRuntime() ? "serverless" : "local",
              stage: "prefetch-account-gate",
              pageStatus: fetchMeta.pageStatus,
              finalResolutionState: "CONTENT_UNAVAILABLE",
            }
          );
        }
      }

      // Stop before spending a Chromium launch (~20s) on a request Instagram has
      // already refused with an explicit 429. Only a 429 is throttling: a
      // login redirect is a gate (handled below), and any other status
      // (403/404/...) flows into the normal pipeline so it fails honestly
      // instead of masquerading as a rate limit.
      const accessBlock = detectInstagramAccessBlock(fetchMeta);
      if (accessBlock === "rate-limited") {
        const throttled = createError("INSTAGRAM_RATE_LIMITED");
        logger.warn("Puppeteer page fetch throttled by Instagram (HTTP 429)", {
          normalizedUrl: url,
          pageStatus: fetchMeta.pageStatus,
          pageFinalHost: fetchMeta.pageFinalHost,
          pageFinalPath: fetchMeta.pageFinalPath,
          htmlLength: fetchMeta.htmlLength,
          upstreamRetryAfterSeconds: fetchMeta.pageRetryAfterSeconds,
        });
        throw new AppError(throttled.code, throttled.message, throttled.statusCode, {
          provider: "puppeteer",
          runtime: isServerlessRuntime() ? "serverless" : "local",
          stage: "prefetch-throttled",
          pageStatus: fetchMeta.pageStatus,
          upstreamRetryAfterSeconds: fetchMeta.pageRetryAfterSeconds,
        });
      }
      // Session rejected fast-fail: the page HTML positively shows the
      // configured session as NOT accepted (stale/expired credential). Every
      // downstream step — browser launch, navigation, extraction — would run
      // as anonymous and can only end in an empty shell, so fail now with the
      // actionable credential code instead of burning ~25s to get there.
      // `null` (no verdict in the HTML) changes nothing: continue normally.
      if (isInstagramSessionConfigured() && fetchMeta.sessionAccepted === false) {
        logger.warn("Puppeteer session rejected by Instagram (stale credential?)", {
          normalizedUrl: url,
          pageStatus: fetchMeta.pageStatus,
          pageFinalHost: fetchMeta.pageFinalHost,
          loginWall: fetchMeta.loginWall,
        });
        const stale = createError("INSTAGRAM_AUTH_INVALID");
        throw new AppError(stale.code, stale.message, stale.statusCode, {
          provider: "puppeteer",
          runtime: isServerlessRuntime() ? "serverless" : "local",
          stage: "prefetch-session-rejected",
          pageStatus: fetchMeta.pageStatus,
          loginWall: fetchMeta.loginWall,
        });
      }
      // Embed-404 dead-link fast path (audio pages excluded: their
      // shortcode regex captures "audio", whose /p/audio/embed/ 404s
      // spuriously). Conjunction rule: embed 404 AND the main fetch yielded
      // zero video signals — a flaky embed fetch alone can never kill a
      // resolve the main page could satisfy. Dead links fail here in ~1s
      // with CONTENT_NOT_FOUND instead of a ~17s browser odyssey to an
      // empty shell and the same answer.
      if (shortcode && embedSnapshotPromise && !url.includes("/reels/audio/")) {
        try {
          const embedSnap = await embedSnapshotPromise;
          const mainHasVideoSignals =
            Boolean(fetchMeta.ogVideo) || fetchMeta.embeddedMedia.some((m) => m.type === "video");
          if (embedSnap && embedSnap.status === 404 && !mainHasVideoSignals) {
            logger.warn("Puppeteer embed endpoint reports removed content", {
              normalizedUrl: url,
              shortcode,
              embedStatus: embedSnap.status,
            });
            const gone = createError("CONTENT_NOT_FOUND");
            throw new AppError(gone.code, gone.message, gone.statusCode, {
              provider: "puppeteer",
              runtime: isServerlessRuntime() ? "serverless" : "local",
              stage: "prefetch-embed-404",
              pageStatus: fetchMeta.pageStatus,
            });
          }
        } catch (err) {
          if (err instanceof AppError) throw err;
          // Embed fetch failed benignly: existing flow continues unchanged.
        }
      }
      if (accessBlock === "login-redirect") {
        // Gated, not throttled: never a rate-limit code. With a viewer session
        // the browser pass below (which sets the session cookies) may still
        // succeed, so continue. Without one the browser would only hit the
        // same wall — skip the launch and fail honestly instead.
        if (!isInstagramSessionConfigured()) {
          logger.warn("Puppeteer page fetch gated by Instagram login (no session)", {
            normalizedUrl: url,
            pageStatus: fetchMeta.pageStatus,
            pageFinalHost: fetchMeta.pageFinalHost,
            pageFinalPath: fetchMeta.pageFinalPath,
          });
          const gated = createError("CONTENT_UNAVAILABLE");
          throw new AppError(gated.code, gated.message, gated.statusCode, {
            provider: "puppeteer",
            runtime: isServerlessRuntime() ? "serverless" : "local",
            stage: "prefetch-login-gate",
            pageStatus: fetchMeta.pageStatus,
            loginWall: true,
          });
        }
        logger.info("Puppeteer page fetch hit login gate, continuing with session", {
          normalizedUrl: url,
        });
      }

      const isStory = this.detectContentType(url) === "STORY";
      const storySegments = new URL(url).pathname.split("/").filter(Boolean);
      if (isStory) {
        logger.info("Story extraction diagnostics", {
          normalizedUrl: url,
          username: storySegments[1] || null,
          storyId: storySegments[2] || null,
          pageStatus: fetchMeta.pageStatus,
          pageFinalHost: fetchMeta.pageFinalHost,
          pageFinalPath: fetchMeta.pageFinalPath,
          loginWall: fetchMeta.loginWall,
          challenge: fetchMeta.hasChallenge,
          hasOgImage: Boolean(fetchMeta.ogImage),
          hasOgVideo: Boolean(fetchMeta.ogVideo),
          embeddedMediaCount: fetchMeta.embeddedMedia.length,
          htmlLength: fetchMeta.htmlLength,
          pageError: fetchMeta.pageError,
        });
      }

      // Story pages may expose the actual item as og metadata or embedded
      // JSON. Resolve those candidates before opening a browser, while never
      // treating the story ID as a post shortcode.
      if (url.includes("/stories/") && !fetchMeta.loginWall) {
        const storyCandidate =
          (fetchMeta.ogVideo && { url: fetchMeta.ogVideo, type: "video" as const }) ||
          fetchMeta.embeddedMedia.find((item) => item.type === "video") ||
          (fetchMeta.ogImage && !isLikelyProfileImageUrl(fetchMeta.ogImage) && {
            url: fetchMeta.ogImage,
            type: "image" as const,
          }) ||
          fetchMeta.embeddedMedia.find(
            (item) => item.type === "image" && !isLikelyProfileImageUrl(item.url)
          );
        if (storyCandidate && this.validateMediaUrl(storyCandidate.url)) {
          logger.info("Puppeteer story fast path", {
            storyUrl: url,
            mediaType: storyCandidate.type,
          });
          const storyMeta = {
            ...fetchMeta,
            ogImage:
              fetchMeta.ogImage || (storyCandidate.type === "image" ? storyCandidate.url : null),
          };
          if (storyCandidate.type === "video") {
            const res = await this.buildResultFromVideo(url, storyCandidate.url, storyMeta);
            if (res) return res;
          } else {
            return this.buildResultFromMetadata(url, storyMeta);
          }
        }
      }

      // Fast path: video pages usually expose og:video in plain HTML.
      // Skips Chromium entirely when the direct video URL is already known.
      // Audio pages are included: when their sound page exposes a playable
      // source the audio flow can proceed without launching the browser.
      //
      // The pool ranks EVERY already-collected rendition (page graph plus the
      // embed document, which is already fetching in parallel — awaiting it
      // starts no new Instagram request). selectReelVideo prefers an audible
      // rendition over a larger silent one and pairs split audio, which is
      // what used to be lost when the first URL won unconditionally.
      const isVideoPage =
        url.includes("/reel/") ||
        url.includes("/reels/") ||
        url.includes("/tv/") ||
        url.includes("/reels/audio/");
      // Set once the ranked fast selection has run: the embed block below
      // must not re-probe the same pool (bounded work stays bounded).
      let fastRankedSelectionDone = false;
      if (isVideoPage && fetchMeta.ogVideo && !fetchMeta.loginWall) {
        let embedCands: ExtractedMedia[] = [];
        try {
          const earlyEmbed = embedHtmlPromise ? await embedHtmlPromise : null;
          if (earlyEmbed) embedCands = collectEmbedCandidates(earlyEmbed).items;
        } catch {
          // Embed fetch failed: the page-graph pool stands alone.
        }
        const pool: Array<{ url: string; width: number | null; height: number | null }> = [
          { url: fetchMeta.ogVideo, width: null, height: null },
        ];
        for (const item of [...fetchMeta.embeddedMedia, ...embedCands]) {
          if (item.type === "video") pool.push({ url: item.url, width: item.width, height: item.height });
        }
        const selection = await selectReelVideo(pool);
        fastRankedSelectionDone = true;
        if (selection) {
          const result = this.buildReelResult(url, selection, fetchMeta);
          timings.totalMs = Date.now() - startTime;
          logger.info("[resolve] fast path complete", { ...timings, mediaCount: 1 });
          return result;
        }
      }

      // Post & Reel fast path: the public embed endpoint carries the COMPLETE
      // sidecar collection and media graph, unlike the main page which only
      // exposes the first slides anonymously or strips videos.
      if (shortcode) {
        const embedStart = Date.now();
        const embedHtml = embedHtmlPromise ? await embedHtmlPromise : null;
        timings.embedMs = Date.now() - embedStart;
        if (embedHtml) {
          const embedCandidates = collectEmbedCandidates(embedHtml);
          const combinedEmbedMedia: ExtractedMedia[] = embedCandidates.items;

          if (combinedEmbedMedia.length > 0) {
            const validEmbed: MediaItem[] = [];
            for (const item of combinedEmbedMedia) {
              if (this.validateMediaUrl(item.url)) {
                validEmbed.push({
                  url: item.url,
                  type: item.type,
                  width: item.width,
                  height: item.height,
                  duration: null,
                  thumbnail: null,
                  format: item.type === "video" ? "mp4" : null,
                });
              }
            }

            const currentType = this.detectContentType(url);
            // A non-sidecar document whose media contains a video is a single
            // video post (Reel/video/TV). The poster image scraped next to
            // that video must never turn it into a 2-slide carousel.
            const isSingleVideoPost =
              !embedCandidates.structured &&
              validEmbed.some((m) => m.type === "video");
            const videoResultType =
              isSingleVideoPost && currentType === "POST" ? "VIDEO" : currentType;
            if (currentType === "REEL" || currentType === "VIDEO" || isSingleVideoPost) {
              if (fastRankedSelectionDone) {
                // The og:video fast path above already ranked this same pool
                // (page graph + embed candidates) and found nothing playable:
                // re-probing it would double the CDN probe traffic for zero
                // new information. Continue to the browser instead.
                logger.info("Embed candidates already ranked, continuing to browser", {
                  contentType: currentType,
                  discovered: combinedEmbedMedia.length,
                });
              } else {
                const selection = await selectReelVideo(
                  validEmbed.filter((m) => m.type === "video")
                );
                if (selection) {
                  const res = this.buildReelResult(url, selection, fetchMeta);
                  const typed =
                    videoResultType === "VIDEO" ? { ...res, type: "VIDEO" as const } : res;
                  timings.totalMs = Date.now() - startTime;
                  logger.info("Puppeteer resolve via embed video fast path (no browser)", {
                    contentType: videoResultType,
                    shortcode,
                    mediaCount: typed.media.length,
                  });
                  onProgress?.(85, "Media extracted");
                  return typed;
                }
              }
            }

            // A structured sidecar that reports further pages is only a
            // PREFIX of the carousel: answering from it would report fewer
            // slides than the post actually has. Falling through lets the
            // browser follow end_cursor until page_info says complete.
            const sidecarTruncated = embedCandidates.hasMore && embedCandidates.endCursor !== null;
            if (
              validEmbed.length > 0 &&
              currentType !== "REEL" &&
              currentType !== "VIDEO" &&
              !isSingleVideoPost &&
              !sidecarTruncated
            ) {
              const author = fetchMeta.author || extractAuthorFromUrl(url);
              const rawTitle = fetchMeta.title || fetchMeta.description;
              const decodedAuthor: Author | null = author
                ? {
                    username: author.username,
                    displayName: author.displayName
                      ? decodeHtmlEntities(author.displayName)
                      : null,
                  }
                : null;
              logger.info("Puppeteer resolve via embed sidecar (no browser)", {
                contentType: currentType,
                mediaCount: validEmbed.length,
                hasVideo: validEmbed.some((m) => m.type === "video"),
              });
              timings.totalMs = Date.now() - startTime;
              onProgress?.(85, "Media extracted");
              return {
                type: currentType,
                sourceUrl: url,
                thumbnail:
                  validEmbed.find((m) => m.type === "image")?.url ||
                  fetchMeta.ogImage ||
                  null,
                title: rawTitle ? decodeHtmlEntities(rawTitle) : null,
                author: decodedAuthor,
                media: validEmbed,
              };
            }
            if (sidecarTruncated) {
              logger.info("Embed sidecar truncated, continuing to browser", {
                contentType: currentType,
                discovered: validEmbed.length,
              });
            } else {
              logger.info("Embed html had no verified media, continuing to browser", {
                discovered: combinedEmbedMedia.length,
              });
            }
          }
        }
      }

      const lease = await this.acquirePageSlot(signal);
      if (!lease) {
        // A caller that already went away gets a cancellation, not a lie about
        // capacity: the response is never written for them either way.
        if (signal.aborted) {
          const cancelled = new Error("resolve cancelled by caller");
          cancelled.name = "AbortError";
          throw cancelled;
        }
        throw createError("SERVER_OVERLOADED");
      }
      slot = lease;

      const browserStart = Date.now();
      try {
        await this.ensureBrowser();
      } catch (err) {
        // First-divergence context: when Chromium itself fails (common on
        // constrained serverless), the log must still show whether the
        // server-side prefetch had already failed or held video — otherwise
        // a launch failure and an Instagram restriction are indistinguishable.
        // Hostnames/booleans/counts only; never cookies, keys, or signed URLs.
        logger.error("Puppeteer BROWSER_LAUNCH_FAILED", {
          error: err instanceof Error ? err.message : String(err),
          duration: Date.now() - startTime,
          pageStatus: fetchMeta.pageStatus,
          pageFinalHost: fetchMeta.pageFinalHost,
          hasOgVideo: Boolean(fetchMeta.ogVideo),
          embeddedMediaCount: fetchMeta.embeddedMedia.length,
          htmlLength: fetchMeta.htmlLength,
          hasSession: isInstagramSessionConfigured(),
          isServerless: isServerlessRuntime(),
        });

        // If browser fails, return what we got from fetch
        if (fetchMeta.ogImage && (!isStory || !isLikelyProfileImageUrl(fetchMeta.ogImage))) {
          return this.buildResultFromMetadata(url, fetchMeta);
        }
        throw createError("PROVIDER_UNAVAILABLE");
      }
      timings.browserMs = Date.now() - browserStart;
      onProgress?.(50, "Browser ready");

      if (!this.browser) {
        if (fetchMeta.ogImage && (!isStory || !isLikelyProfileImageUrl(fetchMeta.ogImage))) {
          return this.buildResultFromMetadata(url, fetchMeta);
        }
        throw createError("PROVIDER_UNAVAILABLE");
      }

      page = await this.openPageWithRecovery();

      // Viewer session for the rendered page: without it Instagram hydrates
      // a video-stripped DOM for automated clients. Cookies are scoped to
      // .instagram.com by the parser and failures here must never fail the
      // resolve (anonymous extraction still gets its chance).
      // SYNTAX GATE: only a complete session (csrftoken present) is worth
      // injecting. A sessionid-only cookie is rejected by Instagram with a
      // hard 302 on every content page — that is exactly the "bounced once,
      // then re-navigate" first round-trip this avoids.
      if (isInstagramSessionConfigured()) {
        try {
          const complete = Boolean(
            getInstagramSessionCookie()?.includes("csrftoken=")
          );
          // Only a COMPLETE session (sessionid + csrftoken) is injected. A
          // sessionid-only cookie is silently rejected by Instagram with a
          // hard 302 on every content page — that exact bounce is the
          // "redirected away, then re-navigate" round-trip this avoids.
          const jar = complete ? parseSessionCookies() : [];
          if (jar.length > 0) {
            await page.setCookie(...jar);
          }
          // Presence proof only: count + cookie NAMES (generic identifiers
          // like sessionid/ds_user_id, never values). Whether Instagram
          // ACCEPTED the session is decided later from document markers
          // (detectSessionAccepted), never assumed from this line.
          logger.info("Puppeteer session cookies applied", {
            count: jar.length,
            cookies: jar.map((c) => c.name),
            sessionConfigured: true,
            completeSession: complete,
          });
        } catch {
          /* anonymous fallback below */
        }
      } else {
        logger.info("Puppeteer anonymous navigation (no session configured)", {
          sessionConfigured: false,
        });
      }

      // Apply stealth patches to this page
      await applyStealthPatches(page);

      // Page identity for the navigation below.
      //
      // ROOT CAUSE (verified against live Instagram, not guessed): this
      // provider navigated every URL with a *mobile app* identity (iPhone UA
      // + mobile viewport + `X-IG-App-ID`). Instagram answers that identity
      // with a video-stripped document: HTTP 200, no login wall, no
      // challenge, but zero `video_versions` / `dash_manifest` /
      // `playable_url` and no `<video>` at all — which is exactly why every
      // Reel failed with VIDEO_SOURCE_NOT_FOUND.
      //
      // A controlled live bisect (same URL, same session, same stealth
      // patches) isolated the mobile identity as the decisive factor: a
      // desktop UA + viewport returned the real media (verified `video/mp4`
      // responses from the fbcdn CDN, readyState 4, 720x1280) both with and
      // without `X-IG-App-ID`, while the mobile identity stayed stripped
      // either way. The app-id header is therefore kept OFF page navigations
      // entirely — it is a client-identity signal, not something a web page
      // request should send.
      //
      // So: desktop identity for Reels/Videos/Posts (where the video lives),
      // and mobile identity is confined to Story navigations, whose
      // extraction path does not depend on the web document.
      const useDesktopIdentity = !isStory;
      if (useDesktopIdentity) {
        await page.setViewport({ width: 1280, height: 900, isMobile: false, hasTouch: false });
        await page.setUserAgent(DESKTOP_UA);
      } else {
        await page.setViewport({ width: 375, height: 812, isMobile: true, hasTouch: true });
        await page.setUserAgent(MOBILE_UA);
      }

      const extraHeaders: Record<string, string> = { "Accept-Language": "en-US,en;q=0.9" };
      if (!useDesktopIdentity) {
        extraHeaders["X-IG-App-ID"] = IG_APP_ID;
      }
      await page.setExtraHTTPHeaders(extraHeaders);

      // Counters used by both the request and response listeners below. They
      // are declared BEFORE the listeners are attached: the interception
      // handlers run on the event loop, and a listener that closed over these
      // bindings before their declaration would hit the temporal dead zone.
      let blockedRequestCount = 0;
      let jsonInspectedCount = 0;
      let jsonSkippedCount = 0;
      let jsonBytesRead = 0;
      let interceptedMediaRequestCount = 0;
      // DOM/script extraction passes performed (initial + settle polls +
      // the bounded second attempt). Surfaced as `extractionAttempt` in
      // diagnostics so production shows how hard media was looked for.
      let extractionPasses = 0;
      let capturedCdnMediaUrlCount = 0;
      // Failure observability: which subresources die before hydration,
      // grouped by host/type/chromium-error. Host + type + error text only —
      // never URLs, headers, or cookies. Intentional optimizer aborts are
      // filtered out at the requestfailed listener (see intentionalAbortCount),
      // so a "document"/"script"/"xhr"/"fetch" failure here is the empty-shell
      // smoking gun, never our own interception.
      let failedRequestTotal = 0;
      const failedRequestGroups: Record<string, number> = {};
      // Requests aborted by OUR OWN interception handler (bandwidth
      // optimization). Puppeteer surfaces these as net::ERR_FAILED, exactly
      // like a genuine network failure — without the abort set below they
      // would be misread as Instagram blocking us. Never counted as upstream
      // failures, never part of failedRequestGroups.
      let intentionalAbortCount = 0;
      const intentionallyAborted = new Set<string>();
      // Main-document navigation failure (exception text), when goto itself
      // threw rather than returning a (possibly bounced) response.
      let navError: string | null = null;
      let consoleErrorCount = 0;
      let firstConsoleError: string | null = null;
      let pageErrorCount = 0;
      let firstPageError: string | null = null;
      // Document navigation outcome (§1 diagnostics): status/final URL behind
      // redirects, content type, per-hop redirect statuses/hosts. No query
      // strings, no locations, no headers, no cookies.
      let navStatus: number | null = null;
      let navFinalHost: string | null = null;
      let navFinalPath: string | null = null;
      let navFinalUrl: string | null = null;
      let navContentType: string | null = null;
      let navRedirectHops = 0;
      let navRedirectStatuses: number[] = [];
      let navRedirectHosts: string[] = [];

      // Two-phase interception (§2/§3): hydrate first, optimize only after
      // the browser itself captured a video candidate. Scripts/XHR/fetch/
      // documents/media are never aborted in either phase — API JSON
      // interception and hydration depend on them.
      await page.setRequestInterception(true).catch(() => {});
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      page.on("request", (intercepted: any) => {
        try {
          // A second listener resolving the same request would race abort
          // against continue and wedge the navigation: stand down when the
          // resolution was already handled elsewhere.
          if (
            typeof intercepted.isInterceptResolutionHandled === "function" &&
            intercepted.isInterceptResolutionHandled()
          ) {
            return;
          }
          const type = intercepted.resourceType();
          const target = intercepted.url();
          if (type === "media" || type === "image" || type === "video") {
            interceptedMediaRequestCount++;
          }
          const phase: InterceptionPhase = interceptedMedia.some((m) => m.type === "video")
            ? "optimize"
            : "hydrate";
          if (shouldAbortRequest(target, type, phase, isStory)) {
            blockedRequestCount++;
            // Bounded: one entry per distinct subresource URL on this page.
            if (intentionallyAborted.size > 2000) intentionallyAborted.clear();
            intentionallyAborted.add(target);
            intercepted.abort().catch(() => {});
          } else {
            intercepted.continue().catch(() => {});
          }
        } catch {
          try {
            intercepted.continue().catch(() => {});
          } catch {
            /* page already closed */
          }
        }
      });

      // Intercept responses to capture API data with media URLs.
      // Use a broad content check: Instagram serves media data from many
      // different API endpoints (GraphQL, web API, feed, etc.) so we must
      // check ALL JSON responses for media-related keywords.
      const interceptedMedia: ExtractedMedia[] = [];
      // Pagination state for sidecar children: when an intercepted API page
      // reports has_next_page, the cursor is followed after the browser pass.
      // Stored on a const container because TS control-flow ignores writes
      // made inside the response callback when narrowing a plain `let`.
      const sidecarState: { page: { url: string; endCursor: string } | null } = { page: null };
      // True once a STRUCTURED sidecar/carousel collection (`carousel_media`
      // / `edge_sidecar_to_children`) was seen in an intercepted API response.
      // A /p/ post that is really a single video never carries one — its
      // poster image is chrome, not a second slide.
      const carouselState: { structured: boolean } = { structured: false };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      page.on("response", async (res: any) => {
        try {
          const resUrl = res.url();
          const resContentType = res.headers()["content-type"] || "";

          if (resContentType.includes("json")) {
            // Only Instagram's own API surfaces carry media JSON, and buffering
            // every JSON response on the page (config blobs, feature flags,
            // manifests) wasted time and memory on every resolve. Anything
            // else is skipped, and a body over the cap is never buffered.
            if (!isMediaBearingApiUrl(resUrl)) {
              jsonSkippedCount++;
              return;
            }
            const declared = Number(res.headers()["content-length"] || "0");
            if (Number.isFinite(declared) && declared > MAX_INTERCEPT_BODY_BYTES) {
              jsonSkippedCount++;
              return;
            }
            try {
              const text = await res.text();
              jsonInspectedCount++;
              jsonBytesRead += text.length;
              if (text.length > MAX_INTERCEPT_BODY_BYTES) {
                // Defensive: a chunked response can lie about (or omit) its
                // length. Parsing a huge body would be a memory spike, so drop
                // it rather than risk the process.
                jsonSkippedCount++;
                return;
              }
              if (
                text.includes("video_url") ||
                text.includes("display_url") ||
                text.includes("image_versions") ||
                text.includes("playback_url") ||
                text.includes("dash_manifest") ||
                text.includes("video_dash_manifest") ||
                text.includes("edge_sidecar_to_children") ||
                text.includes("carousel_media")
              ) {
                const media = extractMediaFromJson(text);
                for (const item of media) {
                  const exists = interceptedMedia.some((m) => m.url === item.url);
                  if (!exists) interceptedMedia.push({ ...item, source: "api-json" });
                }
                // Structured pass: complete ordered children with real
                // per-slide dimensions plus pagination state.
                const sidecar = extractSidecarFromJson(text);
                if (sidecar.items.length > 0) carouselState.structured = true;
                for (const item of sidecar.items) {
                  const exists = interceptedMedia.some((m) => m.url === item.url);
                  if (!exists) {
                    interceptedMedia.push({ ...item, source: "api-json" });
                  } else if (item.width && item.height) {
                    // Upgrade the regex-found entry with real dimensions.
                    const prev = interceptedMedia.find((m) => m.url === item.url);
                    if (prev && (!prev.width || !prev.height)) {
                      prev.width = item.width;
                      prev.height = item.height;
                    }
                  }
                }
                if (sidecar.hasMore && sidecar.endCursor) {
                  sidecarState.page = { url: resUrl, endCursor: sidecar.endCursor };
                }
                let responseHost: string | null = null;
                try {
                  responseHost = new URL(resUrl).hostname;
                } catch {
                  responseHost = null;
                }
                logger.debug("Intercepted media from API", {
                  host: responseHost,
                  count: media.length,
                });
              }
            } catch {
              // Response body may not be available
            }
          }

          // Some public Reels expose DASH only through a separate MPD
          // response rather than embedding `video_dash_manifest` in JSON or
          // HTML. Capture that bounded XML response and feed its video
          // representations into the same candidate pipeline; raw media
          // segments remain rejected below.
          const isDashManifestResponse =
            /dash\+xml|application\/xml|text\/xml/i.test(resContentType) ||
            /(?:^|[/?._-])(?:manifest|stream)\.mpd(?:[?#]|$)/i.test(resUrl);
          if (isDashManifestResponse && (isTrustedCdnUrl(resUrl) || isMediaBearingApiUrl(resUrl))) {
            try {
              const manifestText = await res.text();
              if (manifestText.length <= MAX_INTERCEPT_BODY_BYTES) {
                const representations = extractDashVideoRepresentations(manifestText);
                for (const representation of representations) {
                  if (!interceptedMedia.some((m) => m.url === representation)) {
                    interceptedMedia.push({
                      url: representation,
                      type: "video",
                      width: null,
                      height: null,
                      source: "dash-manifest",
                    });
                  }
                }
                if (representations.length > 0) {
                  logger.debug("Captured DASH manifest representations", {
                    host: hostnameOf(resUrl),
                    count: representations.length,
                  });
                }
              }
            } catch {
              // A manifest body can disappear when the page is torn down.
            }
          }

          // Media-delivery diagnostics (dev only via logger.debug): surface
          // any response that looks like actual video bytes being delivered.
          // Hostname only — never query strings or tokens.
          try {
            const req = typeof res.request === "function" ? res.request() : null;
            const resourceType =
              req && typeof req.resourceType === "function" ? req.resourceType() : "unknown";
            const ctLower = resContentType.toLowerCase();
            const statusCode = typeof res.status === "function" ? res.status() : -1;
            const looksLikeMedia =
              resourceType === "media" ||
              ctLower.startsWith("video/") ||
              (isStory && ctLower.startsWith("image/") && isTrustedCdnUrl(resUrl) && !isLikelyStaticInstagramAssetUrl(resUrl)) ||
              (ctLower.includes("octet-stream") && /fbcdn|cdninstagram|scontent/i.test(resUrl));
            if (looksLikeMedia) {
              let host: string | null = null;
              try {
                host = new URL(resUrl).hostname;
              } catch {
                host = null;
              }
              logger.debug("[Downloadit Puppeteer Media Debug] media response", {
                host,
                resourceType,
                status: statusCode,
                contentType: resContentType.slice(0, 80),
              });
              if (
                isTrustedCdnUrl(resUrl) &&
                (resourceType === "media" || ctLower.startsWith("video/") || isStory)
              ) {
                capturedCdnMediaUrlCount++;
                const requestHeaders: Record<string, string> = {};
                if (req && typeof req.headers === "function") {
                  const originalHeaders = req.headers() as Record<string, string>;
                  for (const name of ["accept", "accept-language", "origin", "range", "referer", "user-agent"]) {
                    const value = originalHeaders[name];
                    if (typeof value === "string" && value.length > 0) requestHeaders[name] = value;
                  }
                }
                const responseHeaders: Record<string, string> = {};
                const rawResponseHeaders = res.headers() as Record<string, string>;
                for (const name of ["accept-ranges", "content-length", "content-range", "content-type"]) {
                  const value = rawResponseHeaders[name];
                  if (typeof value === "string" && value.length > 0) responseHeaders[name] = value;
                }
                // Preserve the signed query string EXACTLY (resUrl untouched):
                // Upgrade an API/DOM candidate when the browser has actually
                // delivered that exact URL. This is the trusted-capture path:
                // discovery provenance must never hide stronger response evidence.
                if (statusCode === 200 || statusCode === 206) {
                  const captured: ExtractedMedia = {
                    url: resUrl,
                    type: ctLower.startsWith("video/") || resourceType === "media" ? "video" : "image",
                    width: null,
                    height: null,
                    source: "network-video-response",
                    capturedContentType: ctLower.slice(0, 80) || null,
                    capturedResourceType: resourceType || null,
                    capturedStatus: statusCode,
                    capturedRequestHeaders: requestHeaders,
                    capturedResponseHeaders: responseHeaders,
                  };
                  const existing = interceptedMedia.find((m) => m.url === resUrl);
                  if (existing) {
                    existing.source = captured.source;
                    existing.type = captured.type;
                    existing.capturedContentType = captured.capturedContentType;
                    existing.capturedResourceType = captured.capturedResourceType;
                    existing.capturedStatus = captured.capturedStatus;
                    existing.capturedRequestHeaders = captured.capturedRequestHeaders;
                    existing.capturedResponseHeaders = captured.capturedResponseHeaders;
                  } else {
                    interceptedMedia.push(captured);
                  }
                }
              }
            }
          } catch {
            /* diagnostics must never break interception */
          }
        } catch {
          // Ignore response processing errors
        }
      });

      // Failure listeners: attached before navigation so nothing is missed.
      // All three are defensive (never throw) and record safe scalars only.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      page.on("requestfailed", (failed: any) => {
        try {
          const furl = typeof failed?.url === "function" ? failed.url() : "";
          const rtype = typeof failed?.resourceType === "function" ? failed.resourceType() : "unknown";
          const failure = typeof failed?.failure === "function" ? failed.failure() : null;
          const errText =
            failure && typeof failure.errorText === "string" ? failure.errorText : "unknown";
          // Our own interception aborts surface here as net::ERR_FAILED —
          // attribute them before counting anything as an upstream failure.
          if (classifyRequestFailure(furl, intentionallyAborted) === "intentional-abort") {
            intentionalAbortCount++;
            return;
          }
          let host = "(unparsable)";
          try {
            host = new URL(furl).hostname;
          } catch {
            /* keep placeholder */
          }
          failedRequestTotal++;
          const key = `${host}|${rtype}|${errText}`.slice(0, 160);
          if (failedRequestGroups[key] === undefined && Object.keys(failedRequestGroups).length >= 25) {
            failedRequestGroups["(more)"] = (failedRequestGroups["(more)"] ?? 0) + 1;
          } else {
            failedRequestGroups[key] = (failedRequestGroups[key] ?? 0) + 1;
          }
        } catch {
          /* diagnostics must never break extraction */
        }
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      page.on("console", (msg: any) => {
        try {
          if (msg && typeof msg.type === "function" && msg.type() === "error") {
            consoleErrorCount++;
            if (firstConsoleError === null && typeof msg.text === "function") {
              firstConsoleError = String(msg.text()).slice(0, 160) || null;
            }
          }
        } catch {
          /* diagnostics must never break extraction */
        }
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      page.on("pageerror", (err: any) => {
        try {
          pageErrorCount++;
          if (firstPageError === null) {
            firstPageError = (err instanceof Error ? err.message : String(err)).slice(0, 160) || null;
          }
        } catch {
          /* diagnostics must never break extraction */
        }
      });

      // Records one navigation outcome into the nav* diagnostics. Shared by
      // the initial navigation and the single redirect-fallback retry so
      // both hops are instrumented identically (statuses/hosts only — never
      // Location URLs, queries, headers, or cookies).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const recordNavResponse = (navResponse: any): void => {
        navRedirectStatuses = [];
        navRedirectHosts = [];
        navRedirectHops = 0;
        if (!navResponse || typeof navResponse.status !== "function") return;
        navStatus = navResponse.status();
        try {
          const finalUrl = new URL(navResponse.url());
          navFinalUrl = finalUrl.toString();
          navFinalHost = finalUrl.hostname;
          navFinalPath = finalUrl.pathname;
        } catch {
          /* keep nulls */
        }
        try {
          const headers = typeof navResponse.headers === "function" ? navResponse.headers() : {};
          const ct = headers["content-type"] || headers["Content-Type"] || "";
          navContentType = String(ct).split(";")[0].slice(0, 80) || null;
        } catch {
          /* keep null */
        }
        try {
          const chain =
            typeof navResponse.request === "function" ? navResponse.request().redirectChain() : null;
          navRedirectHops = Array.isArray(chain) ? chain.length : 0;
          if (Array.isArray(chain)) {
            // Per-hop status + host only (never Location URLs/queries):
            // proves whether Instagram bounced the target to the homepage.
            for (const hop of chain.slice(0, 8)) {
              try {
                const hopRes = hop && typeof hop.response === "function" ? hop.response() : null;
                const hopStatus = hopRes && typeof hopRes.status === "function" ? hopRes.status() : null;
                if (typeof hopStatus === "number") navRedirectStatuses.push(hopStatus);
                const hopUrl = hop && typeof hop.url === "function" ? hop.url() : "";
                const hopHost = new URL(hopUrl).hostname;
                if (hopHost) navRedirectHosts.push(hopHost);
              } catch {
                /* per-hop best effort */
              }
            }
          }
        } catch {
          navRedirectHops = 0;
        }
      };

      const navStart = Date.now();
      try {
        // domcontentloaded instead of networkidle2: Instagram never goes idle
        // (analytics/background polling), so networkidle would burn the full
        // timeout on nearly every request.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const navResponse: any = await page.goto(url, {
          waitUntil: "domcontentloaded",
          timeout: NAVIGATION_TIMEOUT_MS,
        });
        recordNavResponse(navResponse);
      } catch (err) {
        navError = err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160);
        logger.warn("Puppeteer PAGE_NAVIGATION_INTERRUPTED", {
          error: navError,
          url,
        });
      }
      timings.navigationMs = Date.now() - navStart;
      logger.info("[RESOLVE] navigation-complete", {
        requestId,
        docStatus: navStatus,
        docHost: navFinalHost,
        docPath: navFinalPath,
        docContentType: navContentType,
        redirects: navRedirectHops,
        navError,
      });
      onProgress?.(65, "Page loaded");

      // Redirect-away gate: if Instagram bounced the navigation off the
      // requested content (homepage, off-domain, shortcode lost), the wrong
      // document must never be treated as the Reel. A 302-to-home is often
      // transient rotation rather than a dead Reel, so bounded re-navigation
      // of the SAME public URL is attempted (same page: interception
      // listeners persist across attempts). Attempt 1 ALWAYS preserves the
      // session cookies — a transient bounce clears on its own and a valid
      // session gets its chance. Attempt 2 (anonymous, session stripped) runs
      // only when the session was never positively accepted AND budget
      // remains. At most two re-navigations per resolve — never a loop. Only
      // if the target still does not load do data-wait, settle polls, the
      // shell reload and carousel clicks get skipped in favor of the redirect
      // verdict (which still reads one page-state + the document for the
      // session verdict).
      const checkRedirectedAway = (): boolean => {
        try {
          return isRedirectedAwayFromTarget(url, {
            finalUrl: navFinalUrl,
            finalHost: navFinalHost,
            finalPath: navFinalPath,
          });
        } catch {
          return false;
        }
      };
      let redirectedAway = checkRedirectedAway();
      if (redirectedAway) {
        logger.warn("Puppeteer redirected away from target", {
          requestId,
          requestedUrl: url.slice(0, 100),
          finalHost: navFinalHost,
          finalPath: navFinalPath,
          redirectHops: navRedirectHops,
          redirectStatuses: navRedirectStatuses,
          redirectHosts: navRedirectHosts,
          docStatus: navStatus,
        });
      }
      if (
        redirectedAway &&
        shouldAttemptRedirectFallback({
          redirectedAway: true,
          sessionRejected: fetchMeta.sessionAccepted === false,
          remainingMs: RESOLVE_DEADLINE_MS - (Date.now() - startTime),
        }) &&
        !signal?.aborted
      ) {
        // Captures belonging to the bounced load are dropped if — and only
        // if — a retry lands on the target. Until then they stay counted
        // in diagnostics but out of the candidate pool (see combine below).
        const bouncedCaptureCount = interceptedMedia.length;
        const sessionConfigured = isInstagramSessionConfigured();
        let sessionCookiesPresent = false;
        try {
          sessionCookiesPresent = sessionConfigured && parseSessionCookies().length > 0;
        } catch {
          sessionCookiesPresent = false;
        }
        let sessionStripped = false;
        for (let attempt = 1; attempt <= 2 && redirectedAway && !signal?.aborted; attempt++) {
          // The second navigation must not eat assembly/probe time: it needs
          // its own navigation window plus room for the verdict below.
          if (
            attempt === 2 &&
            RESOLVE_DEADLINE_MS - (Date.now() - startTime) < FALLBACK_NAV_TIMEOUT_MS + 8_000
          ) {
            break;
          }
          const mode = decideRedirectRetryMode({
            sessionConfigured,
            sessionAccepted: fetchMeta.sessionAccepted,
            cookiesPresent: sessionCookiesPresent && !sessionStripped,
            attempt,
          });
          if (!mode) break;
          if (mode === "anonymous") {
            // A session that has now failed twice (initial load + first
            // retry) is what bounces this Reel to `/`: retry once without
            // it. This is not an auth bypass: public content may resolve
            // anonymously, while private content remains unavailable and the
            // bounded retry never loops.
            try {
              const jar = parseSessionCookies();
              if (jar.length > 0) {
                await page.deleteCookie(...jar);
              }
              sessionStripped = true;
              // Same number as the page-load phase (65): the stage string
              // carries the retry meaning, so the numeric sequence never
              // moves backwards for progress consumers.
              onProgress?.(65, "Retrying without session");
              logger.info("Puppeteer retrying redirected Reel anonymously", {
                requestId,
                reason: fetchMeta.sessionAccepted === false ? "session-rejected" : "session-not-accepted",
                attempt,
              });
            } catch {
              // Cookie cleanup failure leaves the original bounded retry intact.
            }
          } else {
            // Same number as the page-load phase (see above): retry
            // visibility lives in the stage string, monotonicity in the
            // number.
            onProgress?.(65, "Retrying target page");
            logger.info("Puppeteer redirect fallback re-navigation", {
              requestId,
              requestedUrl: url.slice(0, 100),
              remainingMs: RESOLVE_DEADLINE_MS - (Date.now() - startTime),
              attempt,
            });
          }
          const fallbackStart = Date.now();
          try {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const retryResponse: any = await page.goto(url, {
              waitUntil: "domcontentloaded",
              timeout: FALLBACK_NAV_TIMEOUT_MS,
            });
            recordNavResponse(retryResponse);
          } catch (err) {
            logger.warn("Puppeteer fallback navigation interrupted", {
              requestId,
              attempt,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          if (attempt === 1) {
            timings.fallbackNavigationMs = Date.now() - fallbackStart;
          } else {
            timings.fallbackAnonymousMs = Date.now() - fallbackStart;
          }
          redirectedAway = checkRedirectedAway();
          if (!redirectedAway) {
            // Target loaded: forget the bounced load's captures and any
            // sidecar cursor it planted, then run the normal flow below
            // against the RIGHT document.
            interceptedMedia.splice(bouncedCaptureCount);
            sidecarState.page = null;
            timings.navigationMs = Date.now() - navStart;
            onProgress?.(65, "Page loaded");
            logger.info("Puppeteer redirect fallback landed on target", {
              requestId,
              finalHost: navFinalHost,
              finalPath: navFinalPath,
              redirectHops: navRedirectHops,
              attempt,
              anonymous: sessionStripped,
            });
          } else {
            logger.warn("Puppeteer redirect fallback still away from target", {
              requestId,
              finalHost: navFinalHost,
              finalPath: navFinalPath,
              redirectHops: navRedirectHops,
              redirectStatuses: navRedirectStatuses,
              attempt,
              anonymous: sessionStripped,
            });
          }
        }
        if (redirectedAway) {
          onProgress?.(68, "Target not loaded");
        }
      } else if (redirectedAway) {
        onProgress?.(68, "Target not loaded");
      }

      // Wait only for the data we actually need (video tag, article, or
      // video meta) instead of a blind multi-second sleep. Skipped when the
      // navigation already proved the target never loaded.
      const waitStart = Date.now();
      if (!redirectedAway) {
        await page
          .waitForFunction(
            `!!document.querySelector('${isStory ? "video[src], img[src]," : "video[src],"} article, meta[property="og:video"]')`,
            { timeout: DATA_WAIT_TIMEOUT_MS }
          )
          .catch(() => {});
      }
      timings.dataWaitMs = Date.now() - waitStart;

      // Helper: extract video candidates from current page DOM & scripts.
      // The HTML <video> element is NOT required to expose the final URL:
      // the network layer may already have captured the valid video
      // response (source "network-video-response"), which the assembly
      // stage treats as authoritative. DOM hits are tagged "dom" /
      // "video-graph" so the selected source stays diagnosable.
      const extractVideoCandidatesFromPage = async (): Promise<ExtractedMedia[]> => {
        const found: ExtractedMedia[] = [];
        try {
          const pageData = await page.evaluate(EXTRACT_VIDEO_GRAPH_FN).catch(() => null);
          if (pageData) {
            if (Array.isArray(pageData.domVideos)) {
              for (const src of pageData.domVideos) {
                if (typeof src === "string" && src.startsWith("http") && this.validateMediaUrl(src)) {
                  found.push({ url: src, type: "video", width: null, height: null, source: "dom" });
                }
              }
            }
            if (Array.isArray(pageData.scripts)) {
              for (const snippet of pageData.scripts) {
                if (typeof snippet === "string" && snippet.length > 0) {
                  const media = extractMediaFromJson(snippet);
                  for (const item of media) {
                    if (item.type === "video" && this.validateMediaUrl(item.url)) {
                      found.push({ ...item, source: "video-graph" });
                    }
                  }
                }
              }
            }
          }
        } catch {
          // Page evaluate may fail if frame detached
        }
        return found;
      };

      const hasVideoBeenExtracted = (): boolean => {
        return (
          interceptedMedia.some((m) => m.type === "video") ||
          Boolean(fetchMeta.ogVideo && this.validateMediaUrl(fetchMeta.ogVideo))
        );
      };

      // Safe stage diagnostics for failure responses: scalars/counts/stage
      // names only — never cookies, keys, or signed URLs. Lets a production
      // VIDEO_SOURCE_NOT_FOUND name its exact internal stage without log
      // access. `assembly` carries post-validation counts plus the top
      // per-candidate rejection reasons at the assembly throw site.
      const failureDiagnostics = (
        stage: string,
        normalized?: { count: number; types: string[] },
        assembly?: {
          validVideoCount?: number;
          rejectedCount?: number;
          rejectionReasons?: Record<string, number>;
          verifiedByProbe?: number;
          trustedCapture?: number;
        },
        docSessionAccepted?: boolean | null,
        // Internal outcome classification. Defaults to TEMPORARY_NO_MEDIA:
        // without positive block evidence no failure may claim the content
        // is unavailable.
        finalState?: ResolutionState
      ): ResolveDiagnostics => ({
        provider: "puppeteer",
        runtime: isServerlessRuntime() ? "serverless" : "local",
        stage,
        pageStatus: fetchMeta.pageStatus,
        loginWall: fetchMeta.loginWall,
        challenge: fetchMeta.hasChallenge,
        docStatus: navStatus,
        docFinalHost: navFinalHost,
        docFinalPath: navFinalPath,
        sessionAccepted: docSessionAccepted ?? fetchMeta.sessionAccepted ?? null,
        interceptedMediaCount: interceptedMedia.length,
        interceptedMediaTypes: [...new Set(interceptedMedia.map((m) => m.type))],
        videoCandidateCount: interceptedMedia.filter((m) => m.type === "video").length,
        videoGraphFound: hasVideoBeenExtracted(),
        hydrationEntered: "settleMs" in timings,
        hydrationDurationMs: timings.settleMs ?? 0,
        extractionAttempts: [
          "prefetch",
          ...(shortcode ? ["embed"] : []),
          ...(page ? ["browser"] : []),
        ],
        normalizedMediaCount: normalized?.count ?? 0,
        normalizedMediaTypes: normalized?.types ?? [],
        validVideoCandidateCount: assembly?.validVideoCount ?? 0,
        rejectedCandidateCount: assembly?.rejectedCount ?? 0,
        rejectionReasons: assembly?.rejectionReasons ?? {},
        verifiedByProbeCount: assembly?.verifiedByProbe ?? 0,
        trustedCaptureCount: assembly?.trustedCapture ?? 0,
        selectedCandidateSource: null,
        selectedMediaHost: null,
        finalResolutionState: finalState ?? "TEMPORARY_NO_MEDIA",
        extractionAttempt: extractionPasses,
        totalDurationMs: Date.now() - startTime,
      });

      const videoFailure = (
        stage: string,
        normalized?: { count: number; types: string[] },
        assembly?: {
          validVideoCount?: number;
          rejectedCount?: number;
          rejectionReasons?: Record<string, number>;
          verifiedByProbe?: number;
          trustedCapture?: number;
        },
        finalState?: ResolutionState
      ): AppError => {
        const err = createError("VIDEO_SOURCE_NOT_FOUND");
        return new AppError(
          err.code,
          err.message,
          err.statusCode,
          failureDiagnostics(stage, normalized, assembly, undefined, finalState)
        );
      };

      // 1. Initial media inspection from page DOM & scripts. Skipped when
      // redirected away: the loaded document is not the requested content and
      // its assets must never enter the candidate pool (see eligibleMedia).
      const extractionStart = Date.now();
      let initialVideos: ExtractedMedia[] = [];
      if (!redirectedAway) {
        // Extraction phase 1 of at most 3 (initial → settle → 2nd attempt):
        // phases are counted, never polls, so the counter cannot run away.
        // 75 marks the extraction phase deterministically: it fires whenever
        // extraction actually runs, even when the first pass already finds
        // video and the settle/second-attempt waits are correctly skipped.
        onProgress?.(75, "Extracting media");
        extractionPasses++;
        initialVideos = await extractVideoCandidatesFromPage();
        for (const item of initialVideos) {
          if (!interceptedMedia.some((m) => m.url === item.url)) {
            interceptedMedia.push(item);
          }
        }
      }

      // 1b. Empty-shell recovery, exactly once: when the document rendered no
      // app content at all (no video signals, no intercepted API media, no
      // <article>, tiny body) and declares no gate, the first load likely
      // dropped a bundle or hydration raced. One bounded reload is the only
      // recovery with a plausible payoff — linear flow, no loop, no retry
      // counter needed because this block runs at most once per resolve.
      // Skipped for declared gates (reload cannot lift a login wall or
      // challenge) and whenever any media signal already exists.
      //
      // When the reload ALSO renders an empty shell, the 12s settle + 2s
      // second attempt below are skipped (skipSettleWaits): a document with
      // no app content cannot grow a video graph by waiting, and the blind
      // wait is what turned transient shells into ~30s failures. Prefetch
      // seeds and the embed fallback still get their chance at assembly.
      let skipSettleWaits = false;
      if (!hasVideoBeenExtracted() && interceptedMedia.length === 0 && !signal?.aborted && !redirectedAway) {
        try {
          const [shellProbe, shellState] = await Promise.all([
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            page.evaluate(FETCH_META_FN).catch(() => null) as Promise<any>,
            page.evaluate(PAGE_STATE_FN).catch(() => null) as Promise<{
              hasUnavailableMessage?: boolean;
              hasLoginWall?: boolean;
              hasChallenge?: boolean;
            } | null>,
          ]);
          const shellWalled = Boolean(
            shellState &&
              (shellState.hasUnavailableMessage || shellState.hasLoginWall || shellState.hasChallenge)
          );
          logger.info("[RESOLVE] document-inspection", {
            requestId,
            docStatus: navStatus,
            docContentType: navContentType,
            hasArticle: Boolean((shellProbe as { hasArticle?: unknown } | null)?.hasArticle),
            domVideos: Array.isArray((shellProbe as { videos?: unknown } | null)?.videos)
              ? ((shellProbe as { videos: unknown[] }).videos.length)
              : -1,
            domImages: Array.isArray((shellProbe as { images?: unknown } | null)?.images)
              ? ((shellProbe as { images: unknown[] }).images.length)
              : -1,
            bodyChars: typeof (shellProbe as { bodySnippet?: unknown } | null)?.bodySnippet === "string"
              ? ((shellProbe as { bodySnippet: string }).bodySnippet.length)
              : -1,
            interceptedMedia: interceptedMedia.length,
            walled: shellWalled,
          });
          if (isReloadableShell(shellProbe, shellWalled)) {
            logger.warn("Puppeteer empty shell detected, attempting one bounded reload", { url });
            const reloadStart = Date.now();
            try {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const reloadResponse: any = await page.reload({ waitUntil: "domcontentloaded", timeout: 10_000 });
              recordNavResponse(reloadResponse);
            } catch {
              // Reload navigation threw: continue with what was captured.
            }
            timings.shellReloadMs = Date.now() - reloadStart;
            const retryVideos = await extractVideoCandidatesFromPage();
            for (const item of retryVideos) {
              if (!interceptedMedia.some((m) => m.url === item.url)) {
                interceptedMedia.push(item);
              }
            }
            logger.info("Puppeteer shell reload complete", {
              url,
              reloadMs: timings.shellReloadMs,
              retryVideoCount: retryVideos.length,
              reloadedDocStatus: navStatus,
              reloadedDocPath: navFinalPath,
            });
            // Re-probe: if the reloaded document is STILL an empty shell,
            // waiting cannot help — skip straight to the verdict paths.
            if (!hasVideoBeenExtracted()) {
              const rescan = await page.evaluate(FETCH_META_FN).catch(() => null);
              if (isReloadableShell(rescan, shellWalled)) {
                skipSettleWaits = true;
                logger.info("[RESOLVE] empty-shell-verdict-path", {
                  requestId,
                  reason: "reload-still-empty-shell",
                });
              }
            }
          }
        } catch {
          // Reload failed or frame detached: continue with what was captured.
        }
      }

      // 2. Bounded video graph hydration.
      // Instagram returns poster/image media before the actual video graph.
      // NEVER use interceptedMedia.length === 0 as condition: poster/image presence
      // must NOT mean video extraction is finished.
      // The condition MUST be whether an actual VIDEO candidate has been extracted.
      //
      // State-machine rule: "no media signals yet" on a loaded, ungated page
      // is TEMPORARY — the wait keeps the complete configured budget so late
      // hydration (posters first, video graph/API media seconds later) is
      // observed instead of misdiagnosed. Only a page that already declares
      // itself blocked gets a short grace (the video graph is never coming,
      // and the blocked-state handlers below produce the same honest outcome
      // sooner).
      if (!hasVideoBeenExtracted() && !redirectedAway && !skipSettleWaits) {
        // Extraction phase 2 (final value 2): one bounded hydration wait.
        extractionPasses++;
        const settleStart = Date.now();
        const fullBudget = readBoundedInt("PUPPETEER_VIDEO_SETTLE_MS", 12_000, 500, 30_000);
        let budget = fullBudget;
        try {
          const early = await page.evaluate(PAGE_STATE_FN).catch(() => null) as {
            hasUnavailableMessage?: boolean;
            hasLoginWall?: boolean;
            hasChallenge?: boolean;
          } | null;
          const blocked = Boolean(
            early &&
              (early.hasUnavailableMessage === true ||
                early.hasLoginWall === true ||
                early.hasChallenge === true)
          );
          const decision = decideSettleBudget(blocked, fullBudget);
          budget = decision.budgetMs;
          if (decision.reason === "blocked-state") {
            logger.info("Puppeteer settle shortened", {
              requestId,
              url,
              reason: decision.reason,
              fullBudgetMs: fullBudget,
              shortenedBudgetMs: budget,
            });
          } else {
            logger.info("Puppeteer settle full budget", {
              requestId,
              url,
              reason: decision.reason,
              fullBudgetMs: fullBudget,
              budgetMs: budget,
              interceptedMediaCount: interceptedMedia.length,
              initialVideoCount: initialVideos.length,
            });
          }
          } catch {
          // Evaluate failed (frame detached mid-navigation): keep full budget.
        }
        // Real stage transition for progress consumers (SSE 65 → 75 → 85 →
        // 95 → 100): the hydration wait genuinely starts here.
        onProgress?.(75, "Extracting media");
        while (Date.now() - settleStart < budget) {
          if (signal?.aborted) break;

          // Check if intercepted media received a video from network responses
          if (hasVideoBeenExtracted()) break;

          // Re-extract from hydrated page DOM and scripts (polls are not
          // extraction attempts — the phase was counted once on entry).
          const pageVideos = await extractVideoCandidatesFromPage();
          if (pageVideos.length > 0) {
            for (const item of pageVideos) {
              if (!interceptedMedia.some((m) => m.url === item.url)) {
                interceptedMedia.push(item);
              }
            }
            if (hasVideoBeenExtracted()) break;
          }

          await new Promise((r) => setTimeout(r, 250));
        }
        timings.settleMs = Date.now() - settleStart;
      }

      // 2b. Controlled second extraction attempt (same page, no new browser):
      // when the settle phase found no video and the page declares no gate,
      // hydration may simply be late. Poll DOM/scripts once more within a
      // hard cap that never reaches past the resolve deadline (room is kept
      // for assembly and candidate verification). One attempt, then conclude.
      if (!hasVideoBeenExtracted() && !signal?.aborted && !redirectedAway && !skipSettleWaits) {
        // Extraction phase 3 (final value 3): the single controlled second
        // attempt. After this the extraction story is over — assembly decides.
        extractionPasses++;
        const gate = await page.evaluate(PAGE_STATE_FN).catch(() => null) as {
          hasUnavailableMessage?: boolean;
          hasLoginWall?: boolean;
          hasChallenge?: boolean;
        } | null;
        const gated = Boolean(
          gate &&
            (gate.hasUnavailableMessage === true ||
              gate.hasLoginWall === true ||
              gate.hasChallenge === true)
        );
        if (!gated) {
          const secondBudget = secondAttemptBudgetMs(Date.now() - startTime, RESOLVE_DEADLINE_MS);
          if (secondBudget >= 500) {
            onProgress?.(75, "Extracting media");
            const secondStart = Date.now();
            let secondPasses = 0;
            while (Date.now() - secondStart < secondBudget) {
              if (signal?.aborted || hasVideoBeenExtracted()) break;
              secondPasses++;
              const more = await extractVideoCandidatesFromPage();
              for (const item of more) {
                if (!interceptedMedia.some((m) => m.url === item.url)) {
                  interceptedMedia.push(item);
                }
              }
              if (hasVideoBeenExtracted()) break;
              await new Promise((r) => setTimeout(r, 250));
            }
            timings.secondAttemptMs = Date.now() - secondStart;
            logger.info("Puppeteer second extraction attempt", {
              requestId,
              url,
              budgetMs: secondBudget,
              remainingBudgetMs: Math.max(0, RESOLVE_DEADLINE_MS - (Date.now() - startTime)),
              passes: secondPasses,
              foundVideo: hasVideoBeenExtracted(),
              interceptedMediaCount: interceptedMedia.length,
            });
            // Final sweep (§6): one bounded re-read of the rendered document
            // before concluding. Late hydration can land video_versions,
            // playable_url, browser_native_hd|sd_url or og:video in the HTML
            // after the DOM/script polls — merge any new video entries so the
            // assembly below sees the complete pool. One call, never a loop.
            if (!hasVideoBeenExtracted() && !signal?.aborted) {
              try {
                const rescanHtml = await page.content().catch(() => "");
                if (rescanHtml) {
                  const rescanned = extractMediaFromHtml(rescanHtml);
                  let fresh = 0;
                  for (const item of rescanned) {
                    if (item.type !== "video" || !this.validateMediaUrl(item.url)) continue;
                    if (!interceptedMedia.some((m) => m.url === item.url)) {
                      interceptedMedia.push({ ...item, source: item.source ?? "rendered-html" });
                      fresh++;
                    }
                  }
                  if (fresh > 0) {
                    logger.info("Puppeteer final HTML re-sweep found video", {
                      requestId,
                      fresh,
                      interceptedMediaCount: interceptedMedia.length,
                    });
                  }
                }
              } catch {
                // Re-scan failed: conclude with what was captured.
              }
            }
          }
        }
      }

      timings.extractionMs = Date.now() - extractionStart;

      // Check page state
      const documentInspectionStart = Date.now();
      const pageState = await page.evaluate(PAGE_STATE_FN).catch(() => ({
        title: "",
        hasUnavailableMessage: false,
        hasLoginWall: false,
        hasChallenge: false,
      }));

      if (pageState.hasLoginWall && !hasVideoBeenExtracted()) {
        logger.warn("Instagram login wall detected", { requestId, url });
        if (this.detectContentType(url) === "STORY") {
          logger.warn("STORY_SOURCE_UNAVAILABLE", { requestId, url, reason: "authentication-required" });
          throw createError("STORY_SOURCE_UNAVAILABLE");
        }
        if (fetchMeta.ogImage) {
          return this.buildResultFromMetadata(url, fetchMeta);
        }
        // Declared gate with positive evidence (not timing): keep the
        // existing code, but attach the accurate state so it is never
        // confused with a temporary extraction failure.
        const walled = createError("CONTENT_UNAVAILABLE");
        throw new AppError(walled.code, walled.message, walled.statusCode, {
          provider: "puppeteer",
          runtime: isServerlessRuntime() ? "serverless" : "local",
          stage: "browser-login-wall",
          pageStatus: fetchMeta.pageStatus,
          loginWall: true,
          challenge: fetchMeta.hasChallenge,
          finalResolutionState: "LOGIN_REQUIRED",
          extractionAttempt: extractionPasses,
        });
      }

      if (pageState.hasChallenge && !hasVideoBeenExtracted()) {
        logger.warn("Instagram challenge detected", { requestId, url });
        if (this.detectContentType(url) === "STORY") {
          logger.warn("STORY_SOURCE_UNAVAILABLE", { requestId, url, reason: "challenge-required" });
          throw createError("STORY_SOURCE_UNAVAILABLE");
        }
        if (fetchMeta.ogImage) {
          return this.buildResultFromMetadata(url, fetchMeta);
        }
        const challenged = createError("CONTENT_UNAVAILABLE");
        throw new AppError(challenged.code, challenged.message, challenged.statusCode, {
          provider: "puppeteer",
          runtime: isServerlessRuntime() ? "serverless" : "local",
          stage: "browser-challenge",
          pageStatus: fetchMeta.pageStatus,
          loginWall: fetchMeta.loginWall,
          challenge: true,
          finalResolutionState: "CHALLENGE",
          extractionAttempt: extractionPasses,
        });
      }

      if (pageState.hasUnavailableMessage && !hasVideoBeenExtracted()) {
        logger.info("Instagram reports content unavailable", {
          url,
          title: pageState.title,
          hasOgVideo: Boolean(fetchMeta.ogVideo),
          hasEmbeddedVideo: fetchMeta.embeddedMedia.some((m) => m.type === "video"),
          hasSession: isInstagramSessionConfigured(),
        });
        if (this.detectContentType(url) === "STORY") {
          logger.warn("STORY_SOURCE_UNAVAILABLE", { url, reason: "instagram-reported-unavailable" });
          throw createError("STORY_SOURCE_UNAVAILABLE");
        }
        // The browser was blocked by Instagram (datacenter IP / rate-limit),
        // but the server-side prefetch (fetchMetadata) may have already
        // captured a usable video from the og:video tag or embedded JSON.
        // Seed those into interceptedMedia so the assembly pipeline below
        // can verify and return them instead of failing immediately.
        if (fetchMeta.ogVideo && this.validateMediaUrl(fetchMeta.ogVideo)) {
          if (!interceptedMedia.some((m) => m.url === fetchMeta.ogVideo)) {
            logger.info("Using og:video from prefetch as browser-fallback candidate", { url });
            interceptedMedia.push({ url: fetchMeta.ogVideo!, type: "video", width: null, height: null, source: "prefetch-og" });
          }
        }
        for (const item of fetchMeta.embeddedMedia) {
          if (item.type === "video" && this.validateMediaUrl(item.url)) {
            if (!interceptedMedia.some((m) => m.url === item.url)) {
              logger.info("Using embedded video from prefetch as browser-fallback candidate", { url });
              interceptedMedia.push({ ...item, source: "prefetch-embed" });
            }
          }
        }
        // If we still have nothing, surface an honest error. Instagram
        // explicitly reported the content unavailable (positive evidence),
        // so CONTENT_UNAVAILABLE here is a verdict — never timing.
        if (!hasVideoBeenExtracted()) {
          const notFound = createError("CONTENT_NOT_FOUND");
          throw new AppError(
            notFound.code,
            notFound.message,
            notFound.statusCode,
            failureDiagnostics(
              "browser-blocked-no-prefetch-video",
              undefined,
              undefined,
              undefined,
              "CONTENT_UNAVAILABLE"
            )
          );
        }
        logger.info("Browser-blocked resolve: proceeding with prefetch video candidates", { url });
      }

      // Try to get additional media from the rendered DOM
      let domResult: {
        videos: string[];
        images: string[];
        hasArticle: boolean;
        bodySnippet: string;
      } = { videos: [], images: [], hasArticle: false, bodySnippet: "" };
      try {
        domResult = await page.evaluate(FETCH_META_FN);
      } catch {
        // DOM extraction failed
      }

      // Carousel expansion: post slides beyond the first lazy-load as the
      // user advances, so a single DOM snapshot undercounts multi-image
      // posts. For /p/ URLs, click ONLY the article carousel "Next" control
      // (never feed/explore Next buttons). Instagram allows at most 20
      // slides — stop after that, after the control disappears, or after
      // two consecutive advances with no new article media.
      if (url.includes("/p/") && !redirectedAway) {
        const seenDom = new Set<string>([...domResult.videos, ...domResult.images]);
        let quietClicks = 0;
        const IG_CAROUSEL_MAX = 20;
        for (let step = 0; step < IG_CAROUSEL_MAX && quietClicks < 2; step++) {
          let clicked = false;
          try {
            clicked = await page.evaluate(
              `(function(){` +
                `var root=document.querySelector('article')||document;` +
                `var btns=Array.from(root.querySelectorAll('button[aria-label="Next"]'));` +
                `if(!btns.length){btns=Array.from(root.querySelectorAll('button')).filter(function(b){return (b.getAttribute('aria-label')||'').toLowerCase().indexOf('next')!==-1;});}` +
                `for(var i=0;i<btns.length;i++){var r=btns[i].getBoundingClientRect();if(r.width>0&&r.height>0){btns[i].click();return true;}}` +
                `return false;` +
                `})()`
            );
          } catch {
            break;
          }
          if (!clicked) break;
          await new Promise((r) => setTimeout(r, 800));
          let more: { videos: string[]; images: string[] } | null = null;
          try {
            more = await page.evaluate(FETCH_META_FN);
          } catch {
            break;
          }
          if (!more) break;
          let grew = false;
          const videoSet = new Set(more.videos);
          for (const src of [...more.videos, ...more.images]) {
            if (!seenDom.has(src)) {
              seenDom.add(src);
              grew = true;
              if (videoSet.has(src)) {
                domResult.videos.push(src);
              } else {
                domResult.images.push(src);
              }
            }
          }
          if (grew) {
            quietClicks = 0;
          } else {
            quietClicks++;
          }
        }
        if (typeof timings === "object") {
          timings.carouselExpandSlides = seenDom.size;
        }
      }

      // Sidecar pagination: when the API exposed only the first page of
      // children, follow the cursor (bounded to extra pages, never a media
      // limit) so the COMPLETE collection is returned. If the provider
      // refuses, whatever was collected stands and the outcome is logged.
      const pagedMedia: ExtractedMedia[] = [];
      const pagination = sidecarState.page;
      if (pagination) {
        let cursor: string | null = pagination.endCursor;
        for (let p = 0; p < SIDECAR_MAX_EXTRA_PAGES && cursor; p++) {
          const next = await fetchSidecarPage(pagination.url, cursor);
          if (!next || next.items.length === 0) {
            logger.info("Sidecar pagination stopped", {
              page: p + 1,
              reason: next ? "empty-page" : "provider-blocked",
            });
            break;
          }
          const known = new Set([...interceptedMedia, ...pagedMedia].map((m) => m.url));
          let fresh = 0;
          for (const item of next.items) {
            if (!known.has(item.url)) {
              known.add(item.url);
              pagedMedia.push(item);
              fresh++;
            }
          }
          logger.info("Sidecar page merged", { page: p + 1, fresh, total: pagedMedia.length });
          cursor = next.hasMore ? next.endCursor : null;
        }
      }

      // Inspect actual <video> elements: currentSrc (not just the src
      // attribute) reveals blob:-based playback; poster is logged as a
      // boolean only. Hostnames only — never query strings or tokens.
      try {
        const videoDetails = (await page
          .evaluate(
            `Array.from(document.querySelectorAll("video")).slice(0, 5).map((v) => { var host = null; try { var u = new URL(v.currentSrc); host = u.protocol === "blob:" ? ("blob:" + u.hostname) : u.hostname; } catch (e) { host = null; } return { hasSrcAttr: !!v.getAttribute("src"), currentSrcHost: host, hasPoster: !!v.getAttribute("poster") }; })`
          )
          .catch(() => [])) as Array<{
          hasSrcAttr: boolean;
          currentSrcHost: string | null;
          hasPoster: boolean;
        }>;
        logger.debug("[Downloadit Puppeteer Media Debug] video elements", {
          count: videoDetails.length,
          details: videoDetails,
        });
      } catch {
        /* diagnostics must never break extraction */
      }

      // Also try to extract from rendered HTML
      let renderedHtmlMedia: ExtractedMedia[] = [];
      let renderedHtmlText = "";
      try {
        renderedHtmlText = await page.content();
        renderedHtmlMedia = extractMediaFromHtml(renderedHtmlText);
      } catch {
        // Page content not available
      }
      timings.documentInspectionMs = Date.now() - documentInspectionStart;

      // Combine all sources. First-seen provenance wins, except a later
      // network-video-response upgrades a weaker earlier source (the network
      // delivery is the authoritative signal). Exact-URL duplicates are
      // dropped and counted — the signed query string is part of the identity,
      // so distinct signatures are never collapsed.
      const allMedia: ExtractedMedia[] = [];
      const seenUrls = new Set<string>();
      const normalizationRejections: Record<string, number> = {};
      let duplicateCount = 0;

      const addUnique = (item: ExtractedMedia) => {
        if (isStory && isLikelyStaticInstagramAssetUrl(item.url)) return;
        if (isStory && item.type === "image" && isLikelyProfileImageUrl(item.url)) return;
        if (seenUrls.has(item.url)) {
          duplicateCount++;
          normalizationRejections["duplicate"] = (normalizationRejections["duplicate"] ?? 0) + 1;
          const prev = allMedia.find((m) => m.url === item.url);
          if (
            prev &&
            prev.source !== "network-video-response" &&
            item.source === "network-video-response"
          ) {
            prev.source = item.source;
            prev.capturedContentType = item.capturedContentType;
            prev.capturedResourceType = item.capturedResourceType;
            prev.capturedStatus = item.capturedStatus;
            if (item.width && item.height && (!prev.width || !prev.height)) {
              prev.width = item.width;
              prev.height = item.height;
            }
          }
          return;
        }
        seenUrls.add(item.url);
        allMedia.push(item);
      };

      // Redirect containment: when the browser bounced off-target, only
      // evidence fetched FOR the requested URL (prefetch seeds) may become
      // candidates. Bounced-document captures stay counted in diagnostics
      // but can never become the Reel's result — not even a verified
      // homepage clip. Order matches the historic per-source passes, so the
      // non-redirect outcome is byte-identical to before.
      const combinedSources: ExtractedMedia[] = [
        ...interceptedMedia,
        ...pagedMedia.map((item) => ({ ...item, source: item.source ?? "api-json" })),
        ...renderedHtmlMedia.map((item) => ({ ...item, source: item.source ?? "rendered-html" })),
        ...domResult.videos.map(
          (src): ExtractedMedia => ({ url: src, type: "video", width: null, height: null, source: "dom" })
        ),
        ...domResult.images.map(
          (src): ExtractedMedia => ({ url: src, type: "image", width: null, height: null, source: "dom" })
        ),
      ];
      for (const item of combinedSources) {
        if (!redirectedAway || isRedirectSafeCandidate(item.source)) addUnique(item);
      }

      // Server-side metadata may already hold trusted video URLs (og:video
      // and embedded page JSON, trust-filtered at extraction). Seed them so
      // video posts are covered even when the browser pass finds nothing new
      // — and so a redirected-away resolve still has the REQUESTED url's
      // evidence eligible (these belong to the Reel URL, never to a bounced
      // document). Extension-less CDN URLs stay eligible: validation is
      // host/type based, never extension based.
      if (fetchMeta.ogVideo && !seenUrls.has(fetchMeta.ogVideo)) {
        addUnique({ url: fetchMeta.ogVideo, type: "video", width: null, height: null, source: "prefetch-og" });
      }
      for (const item of fetchMeta.embeddedMedia) {
        if (item.type === "video" && !seenUrls.has(item.url) && this.validateMediaUrl(item.url)) {
          addUnique({ ...item, source: "prefetch-embed" });
        }
      }
      if (fetchMeta.ogImage && !seenUrls.has(fetchMeta.ogImage)) {
        if (!isStory || !isLikelyProfileImageUrl(fetchMeta.ogImage)) {
          addUnique({ url: fetchMeta.ogImage, type: "image", width: null, height: null, source: "prefetch-og" });
        }
      }

      logger.debug("[Downloadit Puppeteer Media Debug] candidates", {
        intercepted: interceptedMedia.length,
        paged: pagedMedia.length,
        renderedHtml: renderedHtmlMedia.length,
        domVideos: domResult.videos.length,
        domImages: domResult.images.length,
        combined: allMedia.length,
        videoCandidates: allMedia.filter((m) => m.type === "video").length,
      });

      let contentType = this.detectContentType(url);

      // Validate and filter. Reel/video pages must never degrade to a poster
      // or profile image when no playable video was exposed. Every drop is
      // tallied by machine-readable reason (never the URL) for production
      // diagnostics.
      const validMedia: MediaItem[] = [];
      const originByUrl = new Map<string, ExtractedMedia>();
      for (const item of allMedia) {
        originByUrl.set(item.url, item);
        if (this.validateMediaUrl(item.url)) {
          validMedia.push({
            url: item.url,
            type: item.type,
            width: item.width,
            height: item.height,
            duration: null,
            thumbnail:
              item.type === "video"
                ? allMedia.find((m) => m.type === "image")?.url ||
                  fetchMeta.ogImage ||
                  null
                : null,
            format: item.type === "video" ? "mp4" : null,
          });
        } else {
          const reason = classifyNormalizationRejection(item.url);
          normalizationRejections[reason] = (normalizationRejections[reason] ?? 0) + 1;
        }
      }

      // A /p/ POST (URL hint only) that carries a real video but NO structured
      // carousel is a single video post — its poster images are chrome, not
      // slides. Route it through the verified-video pipeline so it can never
      // surface as a "1/2" carousel whose first item downloads as a .jpg.
      if (
        (contentType === "POST" || contentType === "PHOTO" || contentType === "UNKNOWN") &&
        !carouselState.structured &&
        validMedia.some((m) => m.type === "video")
      ) {
        contentType = "VIDEO";
      }

      // Reel/video pages accept ONLY verified playable video candidates:
      // an image/thumbnail/HTML URL must never become the video source.
      //
      // Pipeline (§1, §4, §5):
      //   1. Partition: DASH segments are tallied for diagnostics and NEVER
      //      verified — a fragment earns zero probe traffic and can never
      //      become the Reel source through any tier.
      //   2. Score: remaining video candidates are ordered by representation
      //      (video_versions > og:video > playable/browser-native > trusted
      //      capture > other), dimensions breaking ties. Stable: discovery
      //      order survives equal scores.
      //   3. Bounded priority verification: at most VERIFY_CONCURRENCY probes
      //      in flight, dispatch stops once a playable video is proven
      //      (in-flight probes still finish and are ranked, so quality
      //      selection sees every proof obtained).
      //   4. Two-tier acceptance: probe-verified wins (combined audio+video
      //      outranks silent, then largest); trusted network capture is used
      //      ONLY when no probe passes. Audio-only renditions are diverted
      //      for pairing, never selected as video.
      //
      // Safety is unchanged: javascript:/data:/blob:/localhost/private/
      // non-http(s)/credentialed URLs never carry a trusted-capture source
      // and still fail validation; duplicates were already removed above.
      const verifyTally: Record<string, number> = {};
      const rejectionReasons: Record<string, number> = { ...normalizationRejections };
      let playableMedia: MediaItem[] = validMedia;
      let verifiedByProbeCount = 0;
      let trustedCaptureCount = 0;
      let audioOnlyCount = 0;
      // Provenance of the finally selected video (source + host only).
      let selectedCandidateSource: string | null = null;
      // Winning rank evidence (§12): bytes + combined flag of the top-ranked
      // probe-verified rendition (null unless a probe verified a winner).
      let selectedVideoBytes: number | null = null;
      let selectedCombined: boolean | null = null;
      if (contentType === "REEL" || contentType === "VIDEO") {
        const videoCandidates = validMedia.filter((item) => item.type === "video");
        // §1 partition: DASH/MSE segments are diagnostics, never candidates.
        // No verifyVideoCandidate call happens for these — zero traffic.
        const scored: Array<{ item: MediaItem; score: number }> = [];
        for (const item of videoCandidates) {
          const origin = originByUrl.get(item.url);
          const candidate: ExtractedMedia = origin ?? {
            url: item.url,
            type: "video",
            width: item.width,
            height: item.height,
          };
          if (isDashSegmentUrl(item.url)) {
            verifyTally["dash-segment"] = (verifyTally["dash-segment"] ?? 0) + 1;
            rejectionReasons["dash-segment"] = (rejectionReasons["dash-segment"] ?? 0) + 1;
            logger.debug("Puppeteer candidate rejected as DASH segment (no probe)", {
              requestId,
              host: hostnameOf(item.url),
              source: origin?.source ?? null,
              variant: origin?.variant ?? null,
            });
            continue;
          }
          scored.push({ item, score: scoreVideoCandidate(candidate).score });
        }
        // Priority order, highest score first; stable for equal scores.
        scored.sort((a, b) => b.score - a.score);
        const probePassed: RankedVideoCandidate[] = [];
        const captureFallback: Array<{ item: MediaItem; origin: ExtractedMedia }> = [];
        // Instagram split renditions: audio-only MP4s that belong to the same
        // clip. They can never be a video source, so they are diverted here
        // instead of being probed into the video tier.
        const audioOnly: Array<{ item: MediaItem; size: number }> = [];
        if (scored.length > 0) {
          // 85 fires only when verifiable video candidates actually exist —
          // never on an empty pool, never for DASH-only discoveries.
          onProgress?.(85, "Media extracted");
          // 95 marks the verification phase that proves a playable source.
          onProgress?.(95, "Verifying playable source");
        }
        const verificationStart = Date.now();
        await verifyInPriorityOrder({
          items: scored,
          concurrency: VERIFY_CONCURRENCY,
          signal,
          verify: async ({ item }) => verifyVideoCandidate(item.url),
          onResult: ({ item }, _index, check) => {
            verifyTally[check.reason] = (verifyTally[check.reason] ?? 0) + 1;
            const origin = originByUrl.get(item.url);
            // Structured per-candidate diagnostics (§12): every field that
            // decides selection, host-only scalars — never the signed URL.
            logger.debug("Puppeteer candidate verification", {
              requestId,
              host: check.cdnHost,
              source: origin?.source ?? null,
              variant: origin?.variant ?? null,
              reason: check.reason,
              ok: check.ok,
              status: check.status,
              probeContentType: check.contentType,
              contentLength: check.contentLength,
              capturedResourceType: origin?.capturedResourceType ?? null,
              capturedStatus: origin?.capturedStatus ?? null,
              capturedContentType: origin?.capturedContentType ?? null,
              isDashSegment: isDashSegmentUrl(item.url),
              trustedCapture: origin ? isTrustedNetworkCapture(origin) : false,
              hasVideoTrack: check.hasVideoTrack,
              hasAudioTrack: check.hasAudioTrack,
            });
            if (check.reason === "audio-only-payload") {
              audioOnly.push({ item, size: check.contentLength ?? 0 });
              return;
            }
            if (check.ok) {
              probePassed.push({
                item,
                size: check.contentLength ?? 0,
                combined: check.hasVideoTrack === true && check.hasAudioTrack === true,
              });
              return;
            }
            // A DASH segment delivered with a media resourceType is still a
            // fragment, never progressive video: the network delivery proves
            // bytes arrived, not that they are playable. Excluded here so a
            // dash init fragment can never become the Reel source through the
            // fallback tier (its rejection is tallied as dash-segment below).
            if (origin && !isDashSegmentUrl(item.url) && isTrustedNetworkCapture(origin)) {
              captureFallback.push({ item, origin });
              return;
            }
            // Rejected by both tiers: record WHY (probe reason slug).
            rejectionReasons[check.reason] = (rejectionReasons[check.reason] ?? 0) + 1;
          },
          // Dispatch stops once a playable video is proven; in-flight probes
          // still complete and join the ranking below.
          isComplete: () => probePassed.length > 0,
        });
        timings.verificationMs = Date.now() - verificationStart;
        logger.info("[RESOLVE] candidates-verified", {
          requestId,
          verified: probePassed.length,
          trustedFallback: captureFallback.length,
          verifyTally,
          verificationMs: timings.verificationMs,
        });
        probePassed.sort(compareReelVideoCandidates);
        audioOnly.sort((a, b) => b.size - a.size);
        verifiedByProbeCount = probePassed.length;
        trustedCaptureCount = probePassed.length === 0 ? captureFallback.length : 0;
        audioOnlyCount = audioOnly.length;
        // Winning rank evidence (§12): the score that selected the result —
        // largest combined (video+audio) rendition wins, else largest video.
        const winningEntry = probePassed.length > 0 ? probePassed[0] : null;
        selectedVideoBytes = winningEntry ? winningEntry.size : null;
        selectedCombined = winningEntry ? winningEntry.combined : null;
        if (probePassed.length > 0) {
          // A Reel/video is ONE file: every probe-passed entry is a rendition
          // of the SAME clip, so only the top-ranked copy becomes the result.
          // (Selection order is unchanged — compareReelVideoCandidates already
          // put the audible/largest winner first.)
          playableMedia = [probePassed[0].item];
          const firstOrigin = originByUrl.get(playableMedia[0].url);
          selectedCandidateSource = firstOrigin?.source ?? "probe-verified";
        } else if (captureFallback.length > 0) {
          // Trusted network capture fallback: same single-file rule — only the
          // first (discovery-order) captured rendition becomes the result.
          playableMedia = [captureFallback[0].item];
          selectedCandidateSource = captureFallback[0].origin.source ?? "network-video-response";
          logger.info("Puppeteer assembly using trusted network capture (probe passed 0)", {
            requestId,
            contentType,
            captureFallbackCount: captureFallback.length,
            verifyTally,
            captureHost: hostnameOf(captureFallback[0].item.url),
            captureContentType: captureFallback[0].origin.capturedContentType ?? null,
            captureContentRange: captureFallback[0].origin.capturedResponseHeaders?.["content-range"] ?? null,
            captureStatus: captureFallback[0].origin.capturedStatus ?? null,
            captureResourceType: captureFallback[0].origin.capturedResourceType ?? null,
          });
        } else {
          playableMedia = [];
          selectedCandidateSource = null;
        }
        // A Reel whose video renditions all failed verification but whose audio
        // rendition passed is exactly the blank-preview bug: report the real
        // cause instead of an empty playable set.
        if (playableMedia.length === 0 && audioOnly.length > 0) {
          logger.info("Puppeteer found audio renditions but no playable video", {
            contentType,
            audioOnlyCount: audioOnly.length,
            verifyTally,
          });
        }
        // Pair the split audio rendition onto probe-verified, video-only files.
        // Every entry in playableMedia is a rendition of the SAME clip, so
        // they share one audio track; the largest is the most complete encode.
        // A combined file already contains sound: adding the companion would
        // play the same audio twice. Unverified fallback files are also left
        // alone because their track layout is unknown.
        const pairedAudio = audioOnly[0];
        if (pairedAudio && probePassed.length > 0) {
          for (const entry of probePassed) {
            if (!entry.combined && entry.item.type === "video") {
              entry.item.audioUrl = pairedAudio.item.url;
            }
          }
          logger.info("Puppeteer paired split audio rendition", {
            contentType,
            audioOnlyCount: audioOnly.length,
            pairedVideoCount: probePassed.filter((entry) => !entry.combined && entry.item.type === "video").length,
            audioCdnHost: hostnameOf(pairedAudio.item.url),
          });
        }
      } else if (validMedia.length > 0) {
        // Photo / carousel posts: drop avatar/thumbnail chrome, then prefer
        // structured API sidecar children over page-wide HTML scrapes so the
        // slide count matches the real Instagram carousel.
        const cleaned = validMedia.filter(
          (m) => m.type === "video" || !isLikelyPostThumbnailUrl(m.url)
        );
        const fromApi = cleaned.filter((m) => {
          const src = originByUrl.get(m.url)?.source;
          return src === "api-json" || src === "embed-html" || src === "prefetch-embed";
        });
        const fromDom = cleaned.filter((m) => originByUrl.get(m.url)?.source === "dom");
        if (fromApi.length > 0) {
          playableMedia = fromApi;
        } else if (fromDom.length > 0) {
          playableMedia = fromDom;
        } else {
          playableMedia = cleaned.length > 0 ? cleaned : validMedia;
        }
        const firstOrigin = originByUrl.get(playableMedia[0]?.url ?? "");
        selectedCandidateSource = firstOrigin?.source ?? null;
      }

      // Candidate-lifecycle summary (STEP 7): one deterministic accounting of
      // every discovered candidate. For REEL/VIDEO kinds a progressiveVideo > 0
      // structurally implies selected > 0 (probePassed feeds playableMedia),
      // so `selected: 0` with `progressiveVideo: 0` always pairs with the
      // per-reason tallies above explaining each rejection.
      const selectionSummary = {
        discovered: allMedia.length,
        duplicates: duplicateCount,
        images: validMedia.filter((m) => m.type === "image").length,
        audio: audioOnlyCount,
        dashSegments: verifyTally["dash-segment"] ?? 0,
        progressiveVideo: verifiedByProbeCount,
        trusted: trustedCaptureCount,
        selected: playableMedia.length,
      };
      logger.info("[RESOLVE] candidates-found", {
        requestId,
        contentType,
        ...selectionSummary,
      });

      if (playableMedia.length === 0) {
        const rejectedVideoCount = validMedia.filter((item) => item.type === "video").length;
        // Empty-shell signal for the branch below and the log line: whether
        // the browser rendered app content at all. Scalars/booleans only.
        const shellWalled =
          pageState.hasLoginWall || pageState.hasChallenge || pageState.hasUnavailableMessage;
        // Browser-document session verdict for the branch below (positive
        // evidence only; null keeps prior behavior everywhere).
        const docSessionAcceptedForLog = detectSessionAccepted(renderedHtmlText);
        const emptyShell = isEmptyShellRender({
          hasArticle: domResult.hasArticle,
          domVideoCount: domResult.videos.length,
          domImageCount: domResult.images.length,
          interceptedCount: interceptedMedia.length,
          walled: shellWalled,
        });
        // A bounce off the requested content is its own verdict — never
        // "temporary" (which would invite pointless retries against the same
        // bounce) and never a content-deleted claim without proof.
        const noMediaState: ResolutionState = redirectedAway
          ? "REDIRECTED_AWAY_FROM_TARGET"
          : classifyResolutionState({
              loginWall: pageState.hasLoginWall,
              challenge: pageState.hasChallenge,
              unavailable: pageState.hasUnavailableMessage,
              emptyShell,
            });
        logger.error("Puppeteer NO_MEDIA_FOUND", {
          requestId,
          url: url.slice(0, 100),
          contentType,
          finalResolutionState: noMediaState,
          extractionAttempt: extractionPasses,
          redirectedAway,
          selection: selectionSummary,
          finalUrl: navFinalHost ? `${navFinalHost}${navFinalPath ?? ""}` : null,
          redirectHops: navRedirectHops,
          redirectStatuses: navRedirectStatuses,
          isServerless: isServerlessRuntime(),
          browserLaunchStatus: this.browser ? "launched" : "not-launched",
          status: fetchMeta.pageStatus,
          finalHost: fetchMeta.pageFinalHost,
          finalPath: fetchMeta.pageFinalPath,
          htmlLength: fetchMeta.htmlLength,
          loginWall: fetchMeta.loginWall,
          challenge: fetchMeta.hasChallenge,
          ogVideoPresence: Boolean(fetchMeta.ogVideo),
          embeddedMediaCount: fetchMeta.embeddedMedia.length,
          videoCandidateCount: rejectedVideoCount,
          validVideoCandidateCount: rejectedVideoCount,
          rejectedCandidateCount: rejectedVideoCount,
          interceptedMediaCount: interceptedMedia.length,
          mediaInterceptCount: interceptedMediaRequestCount,
          cdnMediaCount: capturedCdnMediaUrlCount,
          verifyTally,
          rejectionReasons,
          normalizationRejections,
          duplicateCount,
          verifiedByProbeCount,
          trustedCaptureCount,
          progressiveCandidateCount: verifiedByProbeCount,
          dashSegmentCount: verifyTally["dash-segment"] ?? 0,
          audioCandidateCount: audioOnlyCount,
          imageCandidateCount: validMedia.filter((m) => m.type === "image").length,
          verifiedCandidateCount: verifiedByProbeCount,
          selectedCandidateHost: null,
          selectedCandidateType: null,
          selectedWidth: null,
          selectedHeight: null,
          selectedContentLength: null,
          hasSession: isInstagramSessionConfigured(),
          sessionConfigured: isInstagramSessionConfigured(),
          sessionAccepted: docSessionAcceptedForLog ?? fetchMeta.sessionAccepted ?? null,
          // Request-lifecycle attribution (§1/§6/§18): intentional aborts
          // (our bandwidth optimization) are counted separately and NEVER
          // mixed into upstream failures. navError names a thrown goto;
          // mainDocumentFailure is true only when the document itself failed.
          intentionalAbortCount,
          mainDocumentFailure: navError !== null,
          navError,
          documentBodyLength: renderedHtmlText.length,
          apiResponseCount: jsonInspectedCount,
          mediaRequestCount: interceptedMediaRequestCount,
          mediaResponseCount: capturedCdnMediaUrlCount,
          domVideoCount: domResult.videos.length,
          videoElementCount: domResult.videos.length,
          domImageCount: domResult.images.length,
          renderedHtmlMediaCount: renderedHtmlMedia.length,
          renderedHtmlStoryMediaCount: renderedHtmlMedia.filter(
            (item) => !isStory || !isLikelyProfileImageUrl(item.url)
          ).length,
          domStoryMediaCount: isStory
            ? [...domResult.videos, ...domResult.images].filter(
                (item) => !isLikelyProfileImageUrl(item)
              ).length
            : domResult.videos.length + domResult.images.length,
          // Browser-side render state: distinguishes an empty shell
          // (hydration/bot-mitigation failure) from a rendered but
          // videoless post. Scalars only — never body text or URLs.
          pageHasArticle: domResult.hasArticle,
          pageBodyChars: domResult.bodySnippet.length,
          pageLoginWall: pageState.hasLoginWall,
          pageChallenge: pageState.hasChallenge,
          pageUnavailableMessage: pageState.hasUnavailableMessage,
          emptyShell,
          // Document navigation outcome: did Instagram serve a document at
          // all, or redirect elsewhere, or nothing?
          docStatus: navStatus,
          docFinalHost: navFinalHost,
          docFinalPath: navFinalPath,
          docSessionAccepted: docSessionAcceptedForLog,
          docContentType: navContentType,
          docRedirectHops: navRedirectHops,
          // Pre-hydration failures: genuine upstream subresource deaths only
          // (host/type/chromium-error). Intentional optimizer aborts are
          // counted separately above and never appear here — a document,
          // script, xhr or fetch failure in these groups is the empty-shell
          // smoking gun.
          failedRequestTotal,
          failedRequestGroups,
          consoleErrorCount,
          firstConsoleError,
          pageErrorCount,
          firstPageError,
          // Stage timings (§19): where the milliseconds actually went.
          ...timings,
          duration: Date.now() - startTime,
          elapsedMs: Date.now() - startTime,
        });
        // A Reel/TV page with no discoverable video must NEVER degrade into
        // a fake photo result — surface an honest diagnostic error instead.
        // `contentType` (not a fresh URL sniff) is used because a /p/ post
        // carrying only a video was already reclassified to VIDEO above; a
        // fresh URL sniff would see POST and could return its poster .jpg.
        const noVideoKind = contentType;
        if (noVideoKind === "AUDIO") {
          // Audio pages often link the clips using the sound instead of
          // embedding a playable video: try those before giving up.
          const clip = await this.tryResolveAudioClip(url, renderedHtmlText, fetchMeta);
          if (clip) {
            onProgress?.(85, "Audio source found");
            return clip;
          }
          throw createError("AUDIO_NO_SOURCE");
        }
        if (noVideoKind === "REEL" || noVideoKind === "VIDEO") {
          // Empty-shell decision tree — every branch requires positive
          // evidence, never an unknown:
          // 1. Session configured but the rendered document shows it rejected
          //    → stale credential: INSTAGRAM_AUTH_INVALID (operator action).
          // 2. Instagram bounced the URL to the homepage with zero content:
          //    with a proven-accepted session the link resolves to nothing
          //    (deleted/private/moved) → CONTENT_NOT_FOUND; without proof of
          //    acceptance it stays retryable → CONTENT_UNAVAILABLE.
          // 3. Otherwise a transient/infra shell → EMPTY_INSTAGRAM_SHELL.
          // A declared gate (walled=true) never reaches here as empty-shell.
          if (emptyShell) {
            const normalized = {
              count: validMedia.length,
              types: [...new Set(validMedia.map((m) => m.type))],
            };
            const docSessionAccepted = detectSessionAccepted(renderedHtmlText);
            const shellError = (
              code: Parameters<typeof createError>[0],
              stage: string,
              state: ResolutionState
            ): AppError => {
              const err = createError(code);
              return new AppError(
                err.code,
                err.message,
                err.statusCode,
                failureDiagnostics(stage, normalized, undefined, docSessionAccepted, state)
              );
            };
            // Decision tree with positive evidence only (see
            // decideEmptyShellError): a credential verdict, a proven home
            // redirect, or the retryable empty shell — never CONTENT_UNAVAILABLE
            // on timing alone.
            const shellDecision = decideEmptyShellError({
              sessionConfigured: isInstagramSessionConfigured(),
              sessionAccepted: docSessionAccepted,
              redirectHome: navFinalPath === "/",
            });
            let shellStage = shellDecision.stage;
            let shellState: ResolutionState =
              shellDecision.code === "INSTAGRAM_AUTH_INVALID"
                ? "AUTH_INVALID"
                : shellDecision.code === "EMPTY_INSTAGRAM_SHELL"
                  ? "TEMPORARY_NO_MEDIA"
                  : "CONTENT_UNAVAILABLE";
            // Bounced off-target without stronger evidence: name the bounce.
            // Codes stay retryable; only the state/stage become precise.
            if (
              redirectedAway &&
              shellDecision.code !== "INSTAGRAM_AUTH_INVALID" &&
              shellDecision.code !== "CONTENT_NOT_FOUND"
            ) {
              if (shellDecision.code === "EMPTY_INSTAGRAM_SHELL") {
                shellStage = "assembly-redirected-away";
              }
              shellState = "REDIRECTED_AWAY_FROM_TARGET";
            }
            throw shellError(shellDecision.code, shellStage, shellState);
          }
          // No gate evidence here means the video simply never materialized
          // within the bounded wait: TEMPORARY_NO_MEDIA via the existing
          // retryable VIDEO_SOURCE_NOT_FOUND — never CONTENT_UNAVAILABLE.
          // A bounce off-target is named instead (still retryable).
          throw videoFailure(
            redirectedAway ? "assembly-redirected-away" : assemblyFailureStage(shellWalled),
            {
              count: validMedia.length,
              types: [...new Set(validMedia.map((m) => m.type))],
            },
            {
              validVideoCount: validMedia.filter((m) => m.type === "video").length,
              rejectedCount: validMedia.filter((m) => m.type === "video").length,
              rejectionReasons,
              verifiedByProbe: verifiedByProbeCount,
              trustedCapture: trustedCaptureCount,
            },
            redirectedAway
              ? "REDIRECTED_AWAY_FROM_TARGET"
              : classifyResolutionState({
                  loginWall: pageState.hasLoginWall,
                  challenge: pageState.hasChallenge,
                  unavailable: pageState.hasUnavailableMessage,
                  emptyShell: false,
                })
          );
        }
        if (noVideoKind === "STORY") {
          logger.warn("STORY_SOURCE_UNAVAILABLE", {
            url,
            reason: pageState.hasLoginWall
              ? "authentication-required"
              : pageState.hasChallenge
                ? "challenge-required"
                : fetchMeta.pageStatus !== 200
                  ? `instagram-page-status-${fetchMeta.pageStatus ?? "unknown"}`
                  : "no-public-media-exposed",
            interceptedMediaRequestCount,
            capturedCdnMediaUrlCount,
            renderedHtmlMediaCount: renderedHtmlMedia.length,
            embeddedMediaCount: fetchMeta.embeddedMedia.length,
          });
          throw createError("STORY_SOURCE_UNAVAILABLE");
        }
        if (fetchMeta.ogImage) {
          return this.buildResultFromMetadata(url, fetchMeta);
        }
        throw createError("CONTENT_UNAVAILABLE");
      }

      // An audio page whose media is only cover art (no playable video) must
      // never masquerade as a result: look for a linked clip first, then fail
      // honestly so the audio route never reports a confusing "no video".
      if (contentType === "AUDIO" && !validMedia.some((m) => m.type === "video")) {
        const clip = await this.tryResolveAudioClip(url, renderedHtmlText, fetchMeta);
        if (clip) {
          onProgress?.(85, "Audio source found");
          return clip;
        }
        throw createError("AUDIO_NO_SOURCE");
      }

      const orderedMedia = sortVideoFirst(playableMedia, contentType);

      const author =
        fetchMeta.author ||
        extractAuthorFromUrl(url) ||
        extractAuthorFromHtml(JSON.stringify(domResult));

      const rawTitle =
        fetchMeta.title || extractDescriptionFromHtml(JSON.stringify(domResult)) || null;
      const title = rawTitle ? decodeHtmlEntities(rawTitle) : null;
      const decodedAuthor: Author | null = author
        ? {
            username: author.username,
            displayName: author.displayName
              ? decodeHtmlEntities(author.displayName)
              : null,
          }
        : null;

      const thumbnail =
        validMedia.find((m) => m.type === "image")?.url ||
        fetchMeta.ogImage ||
        null;

      logger.info("Puppeteer resolve SUCCESS", {
        requestId,
        contentType,
        finalResolutionState: "MEDIA_FOUND" as ResolutionState,
        extractionAttempt: extractionPasses,
        discovered: allMedia.length,
        invalidSkipped: allMedia.length - validMedia.length,
        returned: validMedia.length,
        finalCount: orderedMedia.length,
        hasVideo: validMedia.some((m) => m.type === "video"),
        selectedType: orderedMedia[0]?.type ?? null,
        // Production assembly diagnostics: how the playable video was proven
        // and where it came from. Host only — never query, tokens, or cookies.
        validVideoCandidateCount: validMedia.filter((m) => m.type === "video").length,
        verifiedByProbeCount,
        trustedCaptureCount,
        rejectionReasons,
        selectedCandidateSource,
        selectedCandidateHost: orderedMedia[0] ? hostnameOf(orderedMedia[0].url) : null,
        selectedCandidateType: orderedMedia[0]?.type ?? null,
        selectedCandidate: orderedMedia.length > 0,
        selectedVideoBytes,
        selectedCombined,
        selectedWidth: orderedMedia[0]?.width ?? null,
        selectedHeight: orderedMedia[0]?.height ?? null,
        selectedContentLength: selectedVideoBytes,
        progressiveCandidateCount: verifiedByProbeCount,
        dashSegmentCount: verifyTally["dash-segment"] ?? 0,
        audioCandidateCount: audioOnlyCount,
        imageCandidateCount: validMedia.filter((m) => m.type === "image").length,
        verifiedCandidateCount: verifiedByProbeCount,
        selection: selectionSummary,
        selectedMediaHost: orderedMedia[0] ? hostnameOf(orderedMedia[0].url) : null,
        videoCandidateCount: validMedia.filter((m) => m.type === "video").length,
        mediaInterceptCount: interceptedMediaRequestCount,
        videoElementCount: domResult.videos.length,
        embeddedMediaCount: fetchMeta.embeddedMedia.length,
        verifyTally,
        duration: Date.now() - startTime,
        elapsedMs: Date.now() - startTime,
        // Timing diagnostics: where the time actually went, so a slow resolve
        // is attributed instead of guessed.
        ...timings,
        // Resource-interception diagnostics: how much work the page was allowed
        // to do vs blocked, and how much JSON was buffered to find the media.
        interception: {
          blockedRequests: blockedRequestCount,
          mediaRequests: interceptedMediaRequestCount,
          jsonInspected: jsonInspectedCount,
          jsonSkipped: jsonSkippedCount,
          jsonKbRead: Math.round(jsonBytesRead / 1024),
          cdnMediaCaptured: capturedCdnMediaUrlCount,
        },
      });
      // No further progress event here: 85 (candidates) and 95 (verifying)
      // already fired in order during assembly, and the route emits 100 on
      // completion. A post-success 85 would break the monotonic sequence.

      return {
        type: contentType,
        sourceUrl: url,
        thumbnail,
        title,
        author: decodedAuthor,
        media: orderedMedia,
      };
    } catch (error) {
      // Only OUR errors (createError) may propagate as-is. Puppeteer's
      // ProtocolError/ConnectionClosedError also carry a `code` property —
      // checking `"code" in error` let them escape raw and reach the route
      // as unknown failures (surfacing the generic "temporary issue").
      if (error instanceof AppError) throw error;

      logger.error("Puppeteer RESOLVER_FAILED", {
        error: error instanceof Error ? error.message : String(error),
        errorName: error instanceof Error ? error.name : "unknown",
        url,
        duration: Date.now() - startTime,
      });

      // A cancellation must not kill the shared browser for everyone else:
      // close this page (the `finally` below) and report a plain cancellation.
      // Only a DEADLINE means the page itself may be wedged, so that case
      // still tears the browser down.
      if (signal.aborted && !isConnectionLostError(error)) {
        if (signal.reason === DEADLINE_REASON) {
          this.resetBrowser("resolve-deadline");
          throw createError("PROVIDER_TIMEOUT");
        }
        const cancelled = new Error("resolve cancelled by caller");
        cancelled.name = "AbortError";
        throw cancelled;
      }

      if (isConnectionLostError(error)) {
        // Transport died mid-resolve: reset the handle so this URL works on
        // the next attempt instead of failing forever on a dead socket.
        this.resetBrowser("resolve-connection-lost");
        throw createError("PROVIDER_UNAVAILABLE");
      }
      if (isTimeoutError(error)) {
        throw createError("PROVIDER_TIMEOUT");
      }
      throw createError("PROVIDER_UNAVAILABLE");
    } finally {
      if (slot) {
        slot.release();
        const i = this.pageSlotLeases.indexOf(slot);
        if (i >= 0) this.pageSlotLeases.splice(i, 1);
      }
      if (page) {
        await page.close().catch(() => {});
      }
      this.lastUsedAt = Date.now();
      this.scheduleIdleRelease();
    }
  }

  /**
   * Audio-page recovery: `/reels/audio/<id>/` pages frequently contain no
   * playable video themselves but link clips using the sound. Scan the
   * rendered page for up to 2 linked reel/post shortcodes and probe each with
   * a cheap plain-HTTP metadata fetch (no extra browser work). Returns an
   * AUDIO result backed by the first clip with a trusted playable video, or
   * null when no accessible source exists. Never throws.
   */
  private async tryResolveAudioClip(
    url: string,
    renderedHtml: string,
    meta: { ogImage: string | null; title: string | null; description: string | null; author: Author | null }
  ): Promise<ResolverResult | null> {
    const codes: string[] = [];
    const seen = new Set<string>();
    try {
      const re = /\/(?:reel|reels|p)\/([A-Za-z0-9_-]{5,30})\/?/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(renderedHtml)) !== null && codes.length < 2) {
        const code = m[1];
        if (!seen.has(code) && code !== "audio") {
          seen.add(code);
          codes.push(code);
        }
      }
    } catch {
      return null;
    }

    for (const code of codes) {
      try {
        const clipMeta = await fetchMetadata(`https://www.instagram.com/reel/${code}/`);
        if (!clipMeta.ogVideo || clipMeta.loginWall) continue;
        const author = meta.author || clipMeta.author || extractAuthorFromUrl(url);
        const decodedAuthor: Author | null = author
          ? {
              username: author.username,
              displayName: author.displayName ? decodeHtmlEntities(author.displayName) : null,
            }
          : null;
        const rawTitle = meta.title || meta.description || clipMeta.title || clipMeta.description;
        logger.info("Puppeteer audio page resolved via linked clip", { code: code.slice(0, 12) });
        return {
          type: "AUDIO",
          sourceUrl: url,
          thumbnail: clipMeta.ogImage || meta.ogImage,
          title: rawTitle ? decodeHtmlEntities(rawTitle) : null,
          author: decodedAuthor,
          media: [
            {
              url: clipMeta.ogVideo,
              type: "video",
              width: null,
              height: null,
              duration: null,
              thumbnail: clipMeta.ogImage || meta.ogImage,
              format: "mp4",
            },
          ],
        };
      } catch {
        // Try the next candidate clip.
      }
    }
    return null;
  }

  private buildResultFromMetadata(
    url: string,
    meta: { ogImage: string | null; ogVideo?: string | null; title: string | null; description: string | null; author: Author | null }
  ): ResolverResult {
    const contentType = this.detectContentType(url);
    if (contentType === "AUDIO") {
      // Cover art alone is not an audio result: the audio route could only
      // fail downstream with a confusing "no video" message. Fail honestly
      // here so callers get a clear audio error instead.
      throw createError("AUDIO_NO_SOURCE");
    }
    const author = meta.author || extractAuthorFromUrl(url);

    const decodedAuthor: Author | null = author
      ? {
          username: author.username,
          displayName: author.displayName
            ? decodeHtmlEntities(author.displayName!)
            : null,
        }
      : null;
    const rawTitle = meta.title || meta.description;
    const title = rawTitle ? decodeHtmlEntities(rawTitle) : null;

    const media: MediaItem[] = [];

    // For Reel/Video: prioritize og:video (the actual playable MP4 from the
    // page meta) before the poster image. This enables a pure-prefetch fallback
    // when the headless browser is blocked by Instagram on datacenter IPs.
    if (meta.ogVideo && this.validateMediaUrl(meta.ogVideo)) {
      media.push({
        url: meta.ogVideo,
        type: "video",
        width: null,
        height: null,
        duration: null,
        thumbnail: meta.ogImage && this.validateMediaUrl(meta.ogImage) ? meta.ogImage : null,
        format: "mp4",
      });
    }

    if (meta.ogImage && this.validateMediaUrl(meta.ogImage)) {
      media.push({
        url: meta.ogImage,
        type: "image",
        width: null,
        height: null,
        duration: null,
        thumbnail: null,
        format: null,
      });
    }

    if (media.length === 0) {
      // Same honesty rule as the main path: never fake a photo for a Reel.
      const fallbackKind = this.detectContentType(url);
      if (fallbackKind === "REEL" || fallbackKind === "VIDEO") {
        const err = createError("VIDEO_SOURCE_NOT_FOUND");
        throw new AppError(err.code, err.message, err.statusCode, {
          provider: "puppeteer",
          runtime: isServerlessRuntime() ? "serverless" : "local",
          stage: "metadata-fallback-no-media",
          videoGraphFound: false,
          normalizedMediaCount: 0,
          normalizedMediaTypes: [],
        });
      }
      throw createError("CONTENT_UNAVAILABLE");
    }

    logger.info("Puppeteer resolve from metadata (no video)", {
      contentType,
      mediaCount: media.length,
    });

    return {
      type: contentType,
      sourceUrl: url,
      thumbnail: meta.ogImage,
      title,
      author: decodedAuthor,
      media,
    };
  }

  private detectContentType(url: string): InstagramContentType {
    if (url.includes("/reels/audio/")) return "AUDIO";
    if (url.includes("/reel/") || url.includes("/reels/")) return "REEL";
    if (url.includes("/stories/")) {
      if (url.includes("/highlights/")) return "HIGHLIGHT";
      return "STORY";
    }
    if (url.includes("/p/")) return "POST";
    if (url.includes("/tv/")) return "VIDEO";
    return "UNKNOWN";
  }

  /**
   * Release every browser resource. Safe to call repeatedly and during
   * shutdown: it clears the idle timer, refuses new work, waits for an
   * in-flight launch, and closes Chromium so no orphan process survives.
   */
  async close(): Promise<void> {
    this.closing = true;
    this.clearIdleTimer();
    // Wait for an in-flight launch so we close the handle it installs rather
    // than leaking a freshly spawned Chromium.
    const launching = this.launching;
    if (launching) {
      await launching.catch(() => {});
    }
    await this.closeBrowser("close-requested");
    // Release every page-slot lease so a caller blocked in the gate queue is
    // woken and refused (503) instead of waiting out the whole queue window
    // during shutdown. The gate reclaims its own counters; the provider's
    // `closing` flag stops new browser work.
    for (const lease of this.pageSlotLeases) lease.release();
    this.pageSlotLeases = [];
  }
}

// Release Chromium on graceful shutdown even when nothing calls close()
// explicitly (e.g. a long-lived server drained by SIGTERM).
registerCleanup("puppeteer-browser", async () => {
  try {
    const { getProvider } = await import("./index.js");
    const provider = getProvider() as { close?: () => Promise<void> };
    if (typeof provider.close === "function") {
      await provider.close();
    }
  } catch (err) {
    logger.warn("Puppeteer shutdown cleanup failed", {
      error: err instanceof Error ? err.message : "unknown",
    });
  }
});
