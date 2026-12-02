import type { Metadata, Viewport } from "next";
import { Poppins, Lora } from "next/font/google";
import Script from "next/script";
import { LanguageProvider } from "@/i18n";
import ScrollToTop from "@/components/ScrollToTop";
import BackToTop from "@/components/BackToTop";
import AdsenseLoader from "@/components/AdsenseLoader";
import CookieConsent from "@/components/CookieConsent";
import Analytics from "@/components/Analytics";
import {
  ADSENSE_CLIENT,
  BRAND_DESCRIPTION,
  BRAND_NAME,
  BRAND_TITLE,
  HOME_OG_IMAGE_ALT,
  SITE_URL,
  SOCIAL_PROFILES,
} from "@/config/site";
import "./globals.css";

const poppins = Poppins({
  variable: "--font-poppins",
  subsets: ["latin"],
  weight: ["400", "500", "600", "700", "800"],
  display: "swap",
});

const lora = Lora({
  variable: "--font-lora",
  subsets: ["latin"],
  // Only 600 italic is used (hero title accent, font-semibold italic).
  // Loading 500 as well would cost an extra render-blocking woff2 + preload
  // for a weight nothing renders.
  weight: ["600"],
  style: ["italic"],
  display: "swap",
});

const googleVerification = process.env.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION?.trim();
const bingVerification = process.env.NEXT_PUBLIC_BING_SITE_VERIFICATION?.trim();
const verificationOther: Record<string, string> = {
  "google-adsense-account": ADSENSE_CLIENT,
  ...(bingVerification ? { "msvalidate.01": bingVerification } : {}),
};
const verification = {
  ...(googleVerification ? { google: googleVerification } : {}),
  other: verificationOther,
};

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  verification,
  title: {
    default: BRAND_TITLE,
    template: `%s | ${BRAND_NAME}`,
  },
  description: BRAND_DESCRIPTION,
  applicationName: BRAND_NAME,
  authors: [{ name: BRAND_NAME, url: SITE_URL }],
  creator: BRAND_NAME,
  publisher: BRAND_NAME,
  alternates: {
    canonical: SITE_URL,
  },
  openGraph: {
    title: BRAND_TITLE,
    description: BRAND_DESCRIPTION,
    type: "website",
    siteName: BRAND_NAME,
    url: SITE_URL,
    locale: "en_US",
    images: [
      {
        url: "/og-downloadit.png",
        width: 1200,
        height: 630,
        alt: HOME_OG_IMAGE_ALT,
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: BRAND_TITLE,
    description: BRAND_DESCRIPTION,
    images: ["/og-downloadit.png"],
  },
  icons: {
    icon: [
      { url: "/favicon.svg", type: "image/svg+xml" },
      { url: "/favicon.ico", sizes: "16x16 32x32 48x48" },
      { url: "/favicon-16x16.png", sizes: "16x16", type: "image/png" },
      { url: "/favicon-32x32.png", sizes: "32x32", type: "image/png" },
      { url: "/favicon-48x48.png", sizes: "48x48", type: "image/png" },
    ],
    apple: [
      {
        url: "/apple-touch-icon.png",
        sizes: "180x180",
        type: "image/png",
      },
    ],
    shortcut: "/favicon.ico",
  },
  manifest: "/manifest.webmanifest",
  robots: {
    index: true,
    follow: true,
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 5,
  viewportFit: "cover",
  // Single light theme — one theme-color, no media variants.
  themeColor: "#f5f4fa",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html
      lang="en"
      className={`${poppins.variable} ${lora.variable}`}
      suppressHydrationWarning
    >
      <head>
        {/* Single light theme: tell browsers and form controls never to
            apply dark styling. No dark class or data-theme is ever added. */}
        <meta name="color-scheme" content="light" />
        {/* DNS prefetch for the deferred AdSense library (loaded by
            AdsenseLoader after first interaction/idle — no duplicate script in head,
            which blocks mobile rendering and downloads 220KB+ before first paint). */}
        <link rel="dns-prefetch" href="https://pagead2.googlesyndication.com" />

        {/* Website Structured Data. Plain <script> tags so the JSON-LD is
            server-rendered for crawlers — next/script only injects it after
            hydration, which bots never see. */}
        <script
          id="website-structured-data"
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify({
              "@context": "https://schema.org",
              "@type": "WebSite",
              "@id": `${SITE_URL}/#website`,
              name: BRAND_NAME,
              alternateName: [
                "Downloadit.pro",
                "Downloadit Instagram Downloader",
              ],
              url: SITE_URL,
              inLanguage: "en",
            }),
          }}
        />

        {/* Web Application Structured Data (factual claims only: no ratings,
            reviews, prices, awards, or social profiles) */}
        <script
          id="webapp-structured-data"
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify({
              "@context": "https://schema.org",
              "@type": ["SoftwareApplication", "WebApplication"],
              "@id": `${SITE_URL}/#webapplication`,
              name: BRAND_NAME,
              url: SITE_URL,
              applicationCategory: "MultimediaApplication",
              operatingSystem: "Web",
              inLanguage: "en",
              isAccessibleForFree: true,
              browserRequirements: "Requires JavaScript. Requires HTML5.",
              description: BRAND_DESCRIPTION,
              offers: {
                "@type": "Offer",
                price: "0",
                priceCurrency: "USD",
              },
              ...(SOCIAL_PROFILES.length
                ? { sameAs: SOCIAL_PROFILES.map((profile) => profile.href) }
                : {}),
            }),
          }}
        />

        {/* Scripting flag: marks scripting as active so CSS can keep content
            visible (ScrollReveal's opacity:0 state) when JS is unavailable.
            (Theme switching was removed — the site is dark-only.) */}
        <Script
          id="downloadit-js-flag"
          strategy="beforeInteractive"
          dangerouslySetInnerHTML={{
            __html: `(function(){try{document.documentElement.classList.add('js');}catch(e){}})();`,
          }}
        />
      </head>

      <body className="min-h-full flex flex-col antialiased">
        <a href="#main-content" className="skip-link">
          Skip to main content
        </a>
        <LanguageProvider>
          <ScrollToTop />
          {children}
          <BackToTop />
          <AdsenseLoader />
          <Analytics />
          <CookieConsent />
        </LanguageProvider>
      </body>
    </html>
  );
}