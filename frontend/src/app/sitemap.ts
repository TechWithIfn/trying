import type { MetadataRoute } from "next";
import { SITE_URL } from "@/config/site";
import { getAllPosts, getHindiPosts } from "@/lib/blog";

const LAST_MODIFIED = new Date("2026-12-02T00:00:00.000Z");

const EXCLUDED_ENGLISH_SLUGS = new Set(["pinterest-video-download-kaise-kare"]);

const PATHS = [
  "/",
  "/hi",
  "/help",
  "/about",
  "/contact",
  "/blog",
  "/instagram-video-downloader",
  "/instagram-reels-downloader",
  "/instagram-photo-downloader",
  "/instagram-story-downloader",
  "/instagram-audio-downloader",
  "/pinterest-video-downloader",
  "/pinterest-image-downloader",
  "/facebook-video-downloader",
  "/twitter-video-downloader",
  "/threads-video-downloader",
  "/hi/instagram-video-downloader",
  "/hi/pinterest-video-downloader",
  "/hi/facebook-video-downloader",
  "/hi/twitter-video-downloader",
  "/hi/threads-video-downloader",
  "/privacy",
  "/terms",
  "/dmca",
  "/disclaimer",
  "/hi/blog",
  ...getAllPosts()
    .filter((post) => !EXCLUDED_ENGLISH_SLUGS.has(post.slug))
    .map((post) => `/blog/${post.slug}`),
  ...getHindiPosts().map((post) => `/hi/blog/${post.slug}`),
];

export default function sitemap(): MetadataRoute.Sitemap {
  return PATHS.map((path) => ({
    url: path === "/" ? SITE_URL : `${SITE_URL}${path}`,
    lastModified: LAST_MODIFIED,
  }));
}
