"use client";

import { useEffect, useRef } from "react";

import { ADSENSE_CLIENT } from "@/config/site";

const ADSENSE_SRC =
  `https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${ADSENSE_CLIENT}`;
const STORAGE_KEY = "downloadit-cookie-consent";

type AdsbygoogleQueue = unknown[] & { requestNonPersonalizedAds?: number };

/**
 * Loads the AdSense library in a consent-aware, non-blocking way.
 * - If consent is rejected: ads are never loaded.
 * - If consent is accepted or unset: loads on first user interaction or
 *   when the main thread becomes idle (~2.5-3.5s) so crawlers and Auto Ads
 *   verification always detect the script without blocking LCP. When consent
 *   has not yet been accepted, non-personalized ads are requested.
 */
export default function AdsenseLoader() {
  const doneRef = useRef(false);

  useEffect(() => {
    if (doneRef.current) return;
    if (document.querySelector(`script[src="${ADSENSE_SRC}"]`)) {
      doneRef.current = true;
      return;
    }

    const consent =
      typeof window !== "undefined" ? window.localStorage.getItem(STORAGE_KEY) : null;
    if (consent === "rejected") {
      return;
    }

    let idleId: number | null = null;
    let isTimeoutFallback = false;

    const cleanup = () => {
      window.removeEventListener("scroll", onInteract);
      window.removeEventListener("pointerdown", onInteract);
      window.removeEventListener("keydown", onInteract);
      window.removeEventListener("touchstart", onInteract);
      if (idleId !== null) {
        if (!isTimeoutFallback && typeof window.cancelIdleCallback === "function") {
          window.cancelIdleCallback(idleId);
        } else {
          window.clearTimeout(idleId);
        }
        idleId = null;
      }
    };

    const load = () => {
      if (doneRef.current) return;
      const currentConsent = window.localStorage.getItem(STORAGE_KEY);
      if (currentConsent === "rejected") return;

      doneRef.current = true;
      cleanup();

      if (currentConsent !== "accepted") {
        const w = window as Window & { adsbygoogle?: AdsbygoogleQueue };
        w.adsbygoogle = w.adsbygoogle || [];
        w.adsbygoogle.requestNonPersonalizedAds = 1;
      }

      const s = document.createElement("script");
      s.src = ADSENSE_SRC;
      s.async = true;
      s.crossOrigin = "anonymous";
      document.head.appendChild(s);
    };

    const onInteract = () => load();

    window.addEventListener("scroll", onInteract, { passive: true, once: true });
    window.addEventListener("pointerdown", onInteract, { passive: true, once: true });
    window.addEventListener("touchstart", onInteract, { passive: true, once: true });
    window.addEventListener("keydown", onInteract, { once: true });

    if (typeof window.requestIdleCallback === "function") {
      idleId = window.requestIdleCallback(load, { timeout: 3500 });
    } else {
      isTimeoutFallback = true;
      idleId = window.setTimeout(load, 2500);
    }

    return cleanup;
  }, []);

  return null;
}
