import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import Breadcrumb from "@/components/Breadcrumb";
import { renderArticleBlocks } from "@/components/BlogArticle";
import ProseSection from "@/components/ProseSection";
import ReadMore from "@/components/ReadMore";
import { SITE_URL } from "@/config/site";
import { getAllPosts, getHindiPostBySlug, getPostBySlug, splitFaq } from "@/lib/blog";

export function generateStaticParams() {
  return getAllPosts().map((p) => ({ slug: p.slug }));
}

/**
 * Keep the SERP title inside ~60 characters: append the brand only when it
 * still fits, otherwise let the article headline stand alone.
 */
function serpTitle(title: string): string {
  const suffix = " | Downloadit";
  return title.length + suffix.length <= 60 ? `${title}${suffix}` : title;
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const post = getPostBySlug(slug);
  if (!post) return {};
  const hindiPost = getHindiPostBySlug(post.slug);
  const title = serpTitle(post.title);
  const isMixedLanguagePost = post.slug === "pinterest-video-download-kaise-kare";
  return {
    title: { absolute: title },
    description: post.description,
    ...(isMixedLanguagePost
      ? { robots: { index: false, follow: true } }
      : {}),
    alternates: {
      canonical: `/blog/${post.slug}`,
      languages: {
        en: `${SITE_URL}/blog/${post.slug}`,
        ...(hindiPost ? { hi: `${SITE_URL}/hi/blog/${post.slug}` } : {}),
        "x-default": `${SITE_URL}/blog/${post.slug}`,
      },
    },
    openGraph: {
      title: { absolute: title },
      description: post.description,
      url: `${SITE_URL}/blog/${post.slug}`,
      type: "article",
      images: [{ url: "/og-downloadit.png", width: 1200, height: 630, alt: post.title }],
    },
    twitter: {
      card: "summary_large_image",
      title: { absolute: title },
      description: post.description,
      images: ["/og-downloadit.png"],
    },
  };
}

const TOOL_LABELS: Record<string, string> = {
  "/instagram-reels-downloader": "Instagram Reels Downloader",
  "/instagram-video-downloader": "Instagram Video Downloader",
  "/instagram-photo-downloader": "Instagram Photo Downloader",
  "/instagram-story-downloader": "Instagram Story Downloader",
  "/instagram-audio-downloader": "Instagram Audio Downloader",
  "/pinterest-video-downloader": "Pinterest Video Downloader",
  "/pinterest-image-downloader": "Pinterest Image Downloader",
};

export default async function BlogPostPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const post = getPostBySlug(slug);
  if (!post) notFound();

  const { article, faqs } = splitFaq(post.body);
  const related = getAllPosts()
    .filter(
      (p) =>
        p.slug !== post.slug &&
        p.slug !== "pinterest-video-download-kaise-kare"
    )
    .slice(0, 3);
  const toolLabel = TOOL_LABELS[post.tool] ?? "Instagram Downloader";

  return (
    <>
      <Header showBreadcrumbs={false} />
      <main id="main-content" className="flex-1">
        <Breadcrumb
          items={[
            { name: "Home", path: "/" },
            { name: "Blog", path: "/blog" },
            { name: post.title, path: `/blog/${post.slug}` },
          ]}
          containerClassName="mx-auto max-w-[900px] px-5 sm:px-6 lg:px-12 pt-4"
        />
        <section className="mx-auto max-w-[900px] px-5 sm:px-6 lg:px-12 pb-12 pt-2 sm:pt-4">
          <h1 className="mt-4 text-[32px] font-extrabold tracking-[-0.02em] text-fg sm:text-[42px] leading-[1.1]">
            {post.title}
          </h1>
          <p className="mt-3 text-[15px] text-fg-subtle">
            By {post.author}
            {post.date ? ` · ${post.date}` : ""} · Downloadit Blog · about{" "}
            {Math.max(1, Math.round(post.words / 200))} min read
          </p>

          <ProseSection>
          <ReadMore label="guide">
          {renderArticleBlocks(article)}
          </ReadMore>
          <p>
            A reminder that applies to every guide here: only download content
            you own or have permission to reuse. Saving your own posts is
            always fine; republishing someone else&apos;s work needs their
            permission first.
          </p>
          </ProseSection>

          {faqs.length > 0 && (
            <ProseSection>
            <section className="mt-12">
              <h2>Frequently asked questions</h2>
              <div className="mt-4">
                {faqs.map((item) => (
                  <div key={item.q}>
                    <h3>{item.q}</h3>
                    <p>{item.a}</p>
                  </div>
                ))}
              </div>
            </section>
            </ProseSection>
          )}

          <div
            className="mt-10 rounded-2xl p-5 sm:p-6"
            style={{ background: "var(--card)", border: "1px solid var(--border)" }}
          >
            <p className="text-[16px] font-bold text-fg">Try it on a real link</p>
            <p className="mt-2 text-[14px] leading-[1.6] text-fg-muted">
              Open the{" "}
              <Link href={post.tool} className="font-semibold text-primary-strong hover:underline">
                {toolLabel}
              </Link>{" "}
              and paste a public link to put this guide into practice.
            </p>
          </div>

          <h2 className="mt-10 text-[18px] font-bold text-fg">More guides</h2>
          <div className="mt-4 grid gap-3 sm:grid-cols-3">
            {related.map((r) => (
              <Link
                key={r.slug}
                href={`/blog/${r.slug}`}
                className="rounded-2xl p-4 hover:bg-primary-light transition-colors"
                style={{ border: "1px solid var(--border)", background: "var(--card)" }}
              >
                <span className="text-[14px] font-semibold text-primary-strong">{r.title}</span>
              </Link>
            ))}
          </div>
        </section>
      </main>
      <Footer />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify({
            "@context": "https://schema.org",
            "@type": "BlogPosting",
            headline: post.title,
            description: post.description,
            url: `${SITE_URL}/blog/${post.slug}`,
            inLanguage: "en",
            isPartOf: { "@id": `${SITE_URL}/blog#blog` },
            author: { "@type": "Organization", name: post.author, url: SITE_URL },
            publisher: { "@type": "Organization", name: "Downloadit", url: SITE_URL },
            ...(post.date ? { datePublished: post.date } : {}),
            ...(post.date ? { dateModified: post.date } : {}),
          }),
        }}
      />
      {faqs.length > 0 && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify({
              "@context": "https://schema.org",
              "@type": "FAQPage",
              mainEntity: faqs.map((item) => ({
                "@type": "Question",
                name: item.q,
                acceptedAnswer: { "@type": "Answer", text: item.a },
              })),
            }),
          }}
        />
      )}
    </>
  );
}
