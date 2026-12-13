import { logger } from "./logger.js";
import { isPrivateOrReservedHost } from "./providers/base.js";
import {
  isExpandableInstagramShareUrl,
  validateInstagramUrl,
} from "./validators/instagram-url.js";

const MAX_REDIRECTS = 5;
const SHARE_EXPAND_TIMEOUT_MS = 6_000;
const MAX_HTML_CHARS = 256 * 1024;

const SHARE_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

function isAllowedInstagramRedirectHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (isPrivateOrReservedHost(host)) return false;
  return (
    host === "instagram.com" ||
    host.endsWith(".instagram.com") ||
    host === "instagr.am" ||
    host === "www.instagr.am"
  );
}

/**
 * Unwrap `/accounts/login/?next=...` redirects that Instagram sometimes emits
 * for share links when an anonymous probe hits a login interstitial.
 */
function unwrapLoginNextUrl(candidate: URL): string | null {
  if (!candidate.pathname.toLowerCase().startsWith("/accounts/login")) {
    return null;
  }
  const next = candidate.searchParams.get("next");
  if (!next) return null;
  try {
    const resolved = new URL(next, "https://www.instagram.com/");
    if (!isAllowedInstagramRedirectHost(resolved.hostname)) return null;
    if (resolved.pathname.toLowerCase().startsWith("/accounts/login")) return null;
    return resolved.href;
  } catch {
    return null;
  }
}

function unescapeInlineUrl(raw: string): string {
  return raw
    .replace(/\\u0026/gi, "&")
    .replace(/\\u002f/gi, "/")
    .replace(/\\\//g, "/")
    .replace(/&amp;/g, "&")
    .trim();
}

function extractCanonicalCandidatesFromHtml(html: string): string[] {
  const candidates: string[] = [];
  const pushMatch = (value: string | undefined) => {
    if (!value) return;
    const cleaned = unescapeInlineUrl(value);
    if (cleaned) candidates.push(cleaned);
  };

  const canonical =
    html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i) ||
    html.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i);
  pushMatch(canonical?.[1]);

  const ogUrl =
    html.match(/<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:url["']/i);
  pushMatch(ogUrl?.[1]);

  const metaRefresh = html.match(
    /<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^"']*url=([^"';\s>]+)["']/i
  );
  pushMatch(metaRefresh?.[1]);

  const jsonCanonical =
    html.match(/"canonical_url"\s*:\s*"([^"]+)"/) ||
    html.match(/"permalink"\s*:\s*"([^"]+)"/);
  pushMatch(jsonCanonical?.[1]);

  return candidates;
}

function normalizeResolvedCandidate(raw: string, baseUrl: string): {
  resolvedUrl: string | null;
  needsFurtherExpansion: boolean;
} {
  let target: URL;
  try {
    target = new URL(raw, baseUrl);
  } catch {
    return { resolvedUrl: null, needsFurtherExpansion: false };
  }

  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return { resolvedUrl: null, needsFurtherExpansion: false };
  }
  if (!isAllowedInstagramRedirectHost(target.hostname)) {
    return { resolvedUrl: null, needsFurtherExpansion: false };
  }

  const unwrapped = unwrapLoginNextUrl(target);
  const candidateHref = unwrapped ?? target.href;

  const validated = validateInstagramUrl(candidateHref);
  if (!validated.valid || !validated.parsed) {
    return { resolvedUrl: null, needsFurtherExpansion: false };
  }

  const normalized = validated.parsed.normalized;
  if (isExpandableInstagramShareUrl(normalized)) {
    return { resolvedUrl: normalized, needsFurtherExpansion: true };
  }

  return { resolvedUrl: normalized, needsFurtherExpansion: false };
}

/**
 * Expand Instagram `/share/...` and `instagr.am/...` URLs by following
 * bounded HTTP redirects (and HTML canonical/og:url metadata when a 200 shell
 * carries the target permalink).
 *
 * Always fails open to the original URL on network/upstream errors so
 * downstream providers (like Puppeteer) can still attempt resolution, while
 * propagating caller aborts immediately.
 */
export async function expandInstagramShareUrl(
  url: string,
  signal?: AbortSignal
): Promise<string> {
  if (!isExpandableInstagramShareUrl(url)) {
    return url;
  }

  let current = url;
  const visited = new Set<string>([current]);

  for (let hop = 0; hop < MAX_REDIRECTS; hop++) {
    if (signal?.aborted) {
      const err = new Error("Share expansion aborted");
      err.name = "AbortError";
      throw err;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SHARE_EXPAND_TIMEOUT_MS);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const response = await fetch(current, {
        method: "GET",
        redirect: "manual",
        headers: SHARE_HEADERS,
        signal: controller.signal,
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => {});
        if (!location) break;

        const next = normalizeResolvedCandidate(location, current);
        if (!next.resolvedUrl) break;
        if (!next.needsFurtherExpansion) {
          logger.info("[INSTAGRAM] share link redirected", {
            from: url.slice(0, 80),
            to: next.resolvedUrl.slice(0, 80),
            hops: hop + 1,
          });
          return next.resolvedUrl;
        }
        if (visited.has(next.resolvedUrl)) break;
        visited.add(next.resolvedUrl);
        current = next.resolvedUrl;
        continue;
      }

      if (response.ok) {
        // Check if fetch somehow resolved response.url or HTML carries canonical/og:url.
        if (response.url && response.url !== current) {
          const fromResponseUrl = normalizeResolvedCandidate(response.url, current);
          if (fromResponseUrl.resolvedUrl && !fromResponseUrl.needsFurtherExpansion) {
            await response.body?.cancel().catch(() => {});
            return fromResponseUrl.resolvedUrl;
          }
        }

        const contentType = (response.headers.get("content-type") || "").toLowerCase();
        if (contentType.includes("text/html") || contentType === "") {
          const html = (await response.text()).slice(0, MAX_HTML_CHARS);
          for (const candidate of extractCanonicalCandidatesFromHtml(html)) {
            const parsed = normalizeResolvedCandidate(candidate, current);
            if (parsed.resolvedUrl && !parsed.needsFurtherExpansion) {
              logger.info("[INSTAGRAM] share link resolved from HTML", {
                from: url.slice(0, 80),
                to: parsed.resolvedUrl.slice(0, 80),
              });
              return parsed.resolvedUrl;
            }
          }
        } else {
          await response.body?.cancel().catch(() => {});
        }
      } else {
        await response.body?.cancel().catch(() => {});
      }

      break;
    } catch (err) {
      if (signal?.aborted) {
        const abortErr = new Error("Share expansion aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      logger.info("[INSTAGRAM] share link expansion skipped", {
        url: current.slice(0, 80),
        reason: err instanceof Error ? err.message.slice(0, 80) : "unknown",
      });
      break;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  return url;
}
