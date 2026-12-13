import type { InstagramResolver, ResolverResult, ResolveProgressCallback, MediaItem } from "../types.js";
import { createProvider } from "../providers/index.js";
import { getCachedResult, setCachedResult, deleteCachedResult } from "../provider-cache.js";
import { enrichMediaItems } from "../media-enrich.js";
import { resolveAudioPage, isAudioPageUrl } from "../audio-resolve.js";
import { resolveStoryUrl, isStoryOrHighlightUrl } from "../story-resolve.js";
import { hashUrl } from "../crypto.js";
import { logger } from "../logger.js";
import { getGate } from "../capacity.js";
import { getResolverPool } from "../resolver-pool.js";
import { readBoundedInt } from "../env.js";
import { inc, observe } from "../metrics.js";
import { AppError } from "../errors.js";
import { resolveInstagramReelYtDlp } from "../instagram-reel-ytdlp.js";
import { canonicalReelUrl, isExpandableInstagramShareUrl } from "../validators/instagram-url.js";
import { expandInstagramShareUrl } from "../instagram-share.js";

let resolverInstance: InstagramResolver | null = null;
let lastProviderName: string | null = null;

const inflight = new Map<string, Promise<ResolverResult>>();

/**
 * Hard bound on distinct in-flight resolutions. Coalescing already collapses
 * identical URLs; this caps the total so a flood of distinct URLs cannot build
 * an unbounded promise map (each entry pins a provider/browser slot).
 */
const MAX_INFLIGHT_RESOLUTIONS = readBoundedInt("MAX_INFLIGHT_RESOLUTIONS", 64, 1, 512);

function getResolver(): InstagramResolver {
  const currentProvider = process.env.RESOLVER_PROVIDER || "placeholder";
  if (!resolverInstance || currentProvider !== lastProviderName) {
    resolverInstance = createProvider();
    lastProviderName = currentProvider;
  }
  return resolverInstance;
}

export function resetResolver(): void {
  resolverInstance = null;
  lastProviderName = null;
}

/** Name of the currently active provider (for structured logging). */
export function getActiveProviderName(): string {
  return getResolver().name;
}

/**
 * Single normalized-type rule shared by all providers: a POST that resolved
 * to multiple media items is a carousel. Provider responses (and URL hints)
 * are unreliable here — /p/SHORTCODE/ covers both single photos and
 * carousels — so the real media count is the source of truth.
 */
export function normalizeResultType(result: ResolverResult): ResolverResult {
  if (result.type === "POST" && result.media.length > 1) {
    return { ...result, type: "CAROUSEL" };
  }
  return result;
}

/**
 * Defensive progress gate: forwards only non-decreasing percentages so one
 * stream can never visibly roll backwards (e.g. a late event from a
 * superseded job arriving after newer progress). Equal values still pass so
 * stage text keeps updating. This is a safeguard only — duplicate callers
 * themselves must still be fixed at the source.
 */
export function createMonotonicProgress(
  onProgress?: ResolveProgressCallback
): ResolveProgressCallback {
  let max = -1;
  return (progress: number, stage: string) => {
    if (!Number.isFinite(progress) || progress < max) return;
    max = progress;
    onProgress?.(progress, stage);
  };
}

/** Drop byte-identical URL duplicates (exact string match). */
export function dedupeExactUrls(items: MediaItem[]): MediaItem[] {
  const seen = new Set<string>();
  return items.filter((m) => {
    if (seen.has(m.url)) return false;
    seen.add(m.url);
    return true;
  });
}

function mediaScore(m: MediaItem): [number, number] {
  const w = typeof m.width === "number" ? m.width : 0;
  const h = typeof m.height === "number" ? m.height : 0;
  const size = typeof m.size === "number" ? m.size : 0;
  return [w * h, size];
}

/**
 * Collapse same-image renditions: Instagram serves every carousel image at
 * several resolutions (e.g. s640x640 + full 1440) under the same CDN path —
 * often even from different CDN hosts — with different query strings, and
 * page scrapes collect each rendition as a separate "slide". Grouping by
 * pathname (which embeds the unique media ID) keeps every unique image once,
 * preferring the largest rendition. Order of first appearance is preserved.
 * Never reorders unique images.
 */
export function dedupeMediaItems(items: MediaItem[]): MediaItem[] {
  const byKey = new Map<string, MediaItem>();
  const order: string[] = [];
  let unkeyed = 0;
  for (const item of items) {
    let key: string;
    try {
      // A half-unescaped CDN URL ("https:\/\/…") parses to a doubled-slash
      // pathname that never equals the clean copy of the same image, so it
      // would survive dedupe as a phantom extra slide. Backslashes never
      // occur in a real URL — strip them first so both forms key identically.
      key = new URL(item.url.replace(/\\/g, "")).pathname;
    } catch {
      key = `\0unkeyed-${unkeyed++}`;
    }
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, item);
      order.push(key);
      continue;
    }
    const [ea, es] = mediaScore(existing);
    const [ia, is] = mediaScore(item);
    if (ia > ea || (ia === ea && is > es)) {
      byKey.set(key, item);
    }
  }
  return order.map((k) => byKey.get(k) as MediaItem);
}

export interface ResolveOptions {
  /**
   * Skip the resolve cache read (used for expiry recovery: the cached CDN
   * URL is known-bad, so fresh provider data is required). The fresh result
   * is still stored, keeping the cache warm for subsequent requests.
   */
  bypassCache?: boolean;
  /**
   * Cancellation for provider work (client disconnect / shutdown). A queued
   * admission wait and a running browser operation both observe it.
   */
  signal?: AbortSignal;
  /**
   * Request correlation for provider server-side logs only (never into
   * responses). Lets expensive browser stages be traced to the API request.
   */
  requestId?: string;
}

/**
 * True when this exact URL is already being resolved, so a new caller will
 * join the existing in-flight work instead of starting a second provider
 * call. Used by per-client admission: joining an in-flight resolution costs
 * no extra browser page or provider slot, so it must not be throttled as if it
 * were new work.
 */
export function isResolutionInFlight(url: string): boolean {
  return inflight.has(hashUrl(url));
}

export async function resolveUrl(
  url: string,
  onProgress?: ResolveProgressCallback,
  opts?: ResolveOptions
): Promise<ResolverResult> {
  const signal = opts?.signal;
  const startedAt = Date.now();

  if (!opts?.bypassCache) {
    const lookupStart = Date.now();
    const cached = getCachedResult(url);
    if (cached) {
      logger.info("Cache hit", {
        url: url.slice(0, 80),
        cacheHit: true,
        lookupMs: Date.now() - lookupStart,
      });
      onProgress?.(90, "Cached result found");
      observe("resolve", Date.now() - startedAt);
      return cached;
    }
  } else {
    // A known-bad signed CDN URL: the cached copy is dropped so the fresh
    // provider result below replaces it instead of leaving a dead entry.
    deleteCachedResult(url);
    inc("cacheRefreshes");
  }

  const key = hashUrl(url);
  const existing = inflight.get(key);
  if (existing) {
    // A coalesced caller subscribes to the owner's result ONLY. It must not
    // emit its own progress: a synthetic low value here would roll the UI
    // backwards (e.g. 70 → 30) on a stream whose owner is already ahead.
    // The owner remains the sole emitter of authoritative resolver progress.
    logger.info("Request coalesced", { url: url.slice(0, 80) });
    inc("coalescedResolutions");
    const result = await existing;
    observe("resolve", Date.now() - startedAt);
    return result;
  }

  if (inflight.size >= MAX_INFLIGHT_RESOLUTIONS) {
    // Refuse before creating another promise: a controlled 503 beats an
    // unbounded map of pending resolutions.
    logger.warn("Too many distinct in-flight resolutions", {
      inflight: inflight.size,
      limit: MAX_INFLIGHT_RESOLUTIONS,
    });
    const { createError } = await import("../errors.js");
    throw createError("CAPACITY_EXHAUSTED");
  }

  const providerGate = getGate("provider");

  const promise = (async () => {
    // Phase timings below feed the dev observability logs: provider network
    // latency vs local enrichment vs cache lookup, so a slow resolve can be
    // attributed instead of guessed.
    const resolveStart = Date.now();
    const providerName = process.env.RESOLVER_PROVIDER || "placeholder";
    let targetUrl = url;
    if (providerName !== "mock" && isExpandableInstagramShareUrl(url)) {
      onProgress?.(12, "Expanding share link...");
      targetUrl = await expandInstagramShareUrl(url, signal);
      if (targetUrl !== url && !opts?.bypassCache) {
        const expandedCached = getCachedResult(targetUrl);
        if (expandedCached) {
          logger.info("Cache hit (expanded share target)", {
            url: url.slice(0, 80),
            targetUrl: targetUrl.slice(0, 80),
            cacheHit: true,
          });
          setCachedResult(url, expandedCached);
          onProgress?.(90, "Cached result found");
          return expandedCached;
        }
      }
    }

    // Direct audio pages NEVER go through the post/reel resolver: they carry
    // no playable media of their own and need the dedicated audio lookup.
    if (isAudioPageUrl(targetUrl)) {
      logger.info("Resolving via dedicated audio lookup", { url: targetUrl.slice(0, 80) });
      const audio = await providerGate.run(() => resolveAudioPage(targetUrl, onProgress), { signal });
      const media = await enrichMediaItems(audio.media, { signal });
      const result: ResolverResult = { ...audio, media };
      logger.info("Audio resolve normalized", {
        type: result.type,
        finalCount: result.media.length,
        resolveMs: Date.now() - resolveStart,
        url: targetUrl.slice(0, 80),
      });
      setCachedResult(url, result);
      if (targetUrl !== url) setCachedResult(targetUrl, result);
      return result;
    }

    // Stories and Highlights use a dedicated API-based resolver that is
    // Vercel-compatible (pure fetch, no browser) and correctly handles
    // story-specific endpoints (reels_media) with optional session cookie.
    // This must run BEFORE the generic provider, which treats stories as
    // generic post pages and hits Instagram's login wall.
    // When the mock provider is active (tests/dev), let it handle stories
    // so deterministic mock data is preserved.
    if (isStoryOrHighlightUrl(targetUrl) && providerName !== "mock") {
      logger.info("Resolving via dedicated story resolver", { url: targetUrl.slice(0, 80) });
      const storyResult = await providerGate.run(
        () => resolveStoryUrl(targetUrl, onProgress, { requestId: opts?.requestId, bypassCache: opts?.bypassCache }),
        { signal }
      );
      const normalized = normalizeResultType(storyResult);
      const unique = dedupeExactUrls(normalized.media);
      const enriched = await enrichMediaItems(unique, { signal });
      const media = dedupeMediaItems(enriched);
      const result: ResolverResult = { ...normalized, media };
      logger.info("Story resolve normalized", {
        type: result.type,
        discovered: normalized.media.length,
        exactDupesRemoved: normalized.media.length - unique.length,
        renditionsRemoved: unique.length - media.length,
        finalCount: media.length,
        resolveMs: Date.now() - resolveStart,
        url: targetUrl.slice(0, 80),
      });
      setCachedResult(url, result);
      if (targetUrl !== url) setCachedResult(targetUrl, result);
      return result;
    }

    if (
      process.env.VITEST !== "true" &&
      providerName !== "mock" &&
      canonicalReelUrl(new URL(targetUrl))
    ) {
      try {
        onProgress?.(20, "Connecting to Instagram...");
        const reel = await resolveInstagramReelYtDlp(targetUrl, signal, onProgress);
        if (reel.result) {
          onProgress?.(90, "Preparing media items...");
          const enriched = await enrichMediaItems(reel.result.media, { signal });
          const result: ResolverResult = { ...reel.result, media: dedupeMediaItems(enriched) };
          logger.info("Reel resolved via yt-dlp", {
            duration: result.media[0]?.duration ?? null,
            hasSeparateAudio: Boolean(result.media[0]?.audioUrl),
            resolveMs: Date.now() - resolveStart,
            url: result.sourceUrl,
          });
          setCachedResult(url, result);
          if (targetUrl !== url) setCachedResult(targetUrl, result);
          return result;
        }
        if (reel.failure && reel.terminal && reel.failure.kind !== "ip-block") {
          throw new AppError(reel.failure.code, reel.failure.message, reel.failure.statusCode, {
            provider: "yt-dlp",
            stage: `instagram-${reel.failure.kind}`,
          });
        }
        logger.info("[INSTAGRAM] yt-dlp did not resolve media, falling back to provider", {
          url: targetUrl.slice(0, 80),
          failureKind: reel.failure?.kind,
        });
        onProgress?.(35, "Checking secondary resolver...");
      } catch (err) {
        if (err instanceof AppError) throw err;
        logger.warn("[INSTAGRAM] yt-dlp threw, falling back to provider", { error: err });
      }
    }

    const resolver = getResolver();
    logger.info("Resolving via provider", {
      provider: resolver.name,
      url: targetUrl.slice(0, 80),
    });
    onProgress?.(20, "Resolver started");
    // The 3-worker resolver pool is the choke point for expensive resolution
    // work (browser pages, upstream API calls). It routes to the least-loaded
    // healthy worker, bounds concurrency and queue depth per worker, and
    // returns a controlled 503 when every worker is genuinely saturated.
    // In-flight coalescing above guarantees one user action still creates one
    // provider call; the pool executes each admitted job exactly once and
    // never retries, so it can never duplicate an Instagram request.
    // (Audio/story lookups below stay on the lightweight provider gate: they
    // are pure-fetch work and must not consume browser-sized worker slots.)
    const raw = await getResolverPool().run((execSignal) => {
      const providerStart = Date.now();
      inc("providerResolutions");
      // The pool hands down its own linked signal (caller cancel + job
      // timeout); the provider already observes AbortSignal, so a dead client
      // or an expired budget frees the browser page instead of finishing
      // unseen. `signal` here is intentionally the pool's, not the caller's.
      void signal;
      return resolver.resolve(targetUrl, onProgress, { signal: execSignal, requestId: opts?.requestId }).finally(() => {
        observe("provider", Date.now() - providerStart);
      });
    }, {
      signal,
      // Per-request pool trace: exactly one admission line per resolve job —
      // worker, queue wait, and live load. The three legs that prove no
      // duplicate job was created for one user action.
      onAdmitted: (admission) => {
        logger.info("[resolver-pool] job admitted", {
          url: targetUrl.slice(0, 80),
          workerId: admission.workerId,
          queueWaitMs: admission.queueWaitMs,
          activeJobs: admission.active,
          queuedJobs: admission.queued,
          loadPercent: admission.loadPct,
        });
      },
    });
    const normalized = normalizeResultType(raw);
    // Collapse exact duplicates before probing so the same bytes are never
    // fetched twice, then fill gaps the provider left (size/format/dims)
    // from the real media bytes, then collapse same-image renditions keeping
    // the largest copy. The final list is what gets cached.
    const unique = dedupeExactUrls(normalized.media);
    const enriched = await enrichMediaItems(unique, { signal });
    const media = dedupeMediaItems(enriched);
    const result: ResolverResult = { ...normalized, media };
    logger.info("Resolve normalized", {
      type: result.type,
      provider: resolver.name,
      discovered: normalized.media.length,
      exactDupesRemoved: normalized.media.length - unique.length,
      renditionsRemoved: unique.length - media.length,
      finalCount: media.length,
      resolveMs: Date.now() - resolveStart,
      url: url.slice(0, 80),
    });
    // TEMPORARY Reel video diagnostics (MEDIA_DIAG=1). Result shape only:
    // counts, types and hosts — never a signed CDN query string, cookie or
    // API key, so the log line is safe to read while debugging playback.
    if (process.env.MEDIA_DIAG === "1") {
      logger.info("[media-diag] resolve", {
        type: result.type,
        provider: resolver.name,
        mediaCount: media.length,
        selectedType: media[0]?.type ?? null,
        hasVideo: media.some((item) => item.type === "video"),
        videoHosts: media
          .filter((item) => item.type === "video")
          .map((item) => {
            try {
              return new URL(item.url).hostname;
            } catch {
              return "invalid";
            }
          }),
        hasDuration: media.some((item) => typeof item.duration === "number"),
      });
    }
    setCachedResult(url, result);
    if (targetUrl !== url) setCachedResult(targetUrl, result);
    return result;
  })();

  inflight.set(key, promise);
  try {
    const result = await promise;
    onProgress?.(95, "Preparing result");
    observe("resolve", Date.now() - startedAt);
    return result;
  } catch (err) {
    // A failure is never cached and the in-flight entry is removed below, so
    // one bad resolve cannot poison later requests for the same URL. Count it
    // so a rising provider failure rate is visible before users report it.
    inc("providerFailures");
    throw err;
  } finally {
    inflight.delete(key);
  }
}
