import { afterEach, describe, expect, it, vi } from "vitest";
import { expandInstagramShareUrl } from "@/lib/instagram-share";
import { isRedirectedAwayFromTarget } from "@/lib/providers/puppeteer";

describe("expandInstagramShareUrl", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("expands /share/<id> via HTTP redirect and strips tracking params", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: {
          location: "https://www.instagram.com/reel/DH56yy7p3lZ/?igsh=tracking123",
        },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const expanded = await expandInstagramShareUrl("https://www.instagram.com/share/E8zrdRFIg");
    expect(expanded).toBe("https://www.instagram.com/reel/DH56yy7p3lZ/");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("unwraps /accounts/login/?next=... redirect to canonical post URL", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: {
          location:
            "https://www.instagram.com/accounts/login/?next=https%3A%2F%2Fwww.instagram.com%2Fp%2FCxyz123%2F%3Figsh%3Dabc",
        },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const expanded = await expandInstagramShareUrl("https://www.instagram.com/share/E8zrdRFIg");
    expect(expanded).toBe("https://www.instagram.com/p/Cxyz123/");
  });

  it("follows chained redirects from instagr.am through /share/ to canonical URL", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          headers: { location: "https://www.instagram.com/share/reel/BAC123/" },
        })
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://www.instagram.com/reel/RealCode99/" },
        })
      );
    vi.stubGlobal("fetch", fetchMock);

    const expanded = await expandInstagramShareUrl("https://instagr.am/Cxyz123");
    expect(expanded).toBe("https://www.instagram.com/reel/RealCode99/");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("extracts canonical permalink from 200 HTML when no 3xx redirect is returned", async () => {
    const html = `<!doctype html><html><head>
      <meta property="og:url" content="https://www.instagram.com/reel/FromHtml42/?igsh=xyz" />
    </head><body></body></html>`;
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const expanded = await expandInstagramShareUrl("https://www.instagram.com/share/E8zrdRFIg");
    expect(expanded).toBe("https://www.instagram.com/reel/FromHtml42/");
  });

  it("refuses off-Instagram SSRF redirects and fails open to the original URL", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1/reel/Secret/" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const expanded = await expandInstagramShareUrl("https://www.instagram.com/share/E8zrdRFIg");
    expect(expanded).toBe("https://www.instagram.com/share/E8zrdRFIg");
  });

  it("returns original non-share URLs without making network requests", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await expandInstagramShareUrl("https://www.instagram.com/reel/DH56yy7p3lZ/");
    expect(result).toBe("https://www.instagram.com/reel/DH56yy7p3lZ/");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("isRedirectedAwayFromTarget for share URLs", () => {
  it("does not treat /share/reel/<token> redirecting to /reel/<shortcode>/ as redirected away", () => {
    expect(
      isRedirectedAwayFromTarget("https://www.instagram.com/share/reel/BAC123/", {
        finalUrl: "https://www.instagram.com/reel/RealCode99/",
        finalHost: "www.instagram.com",
        finalPath: "/reel/RealCode99/",
      })
    ).toBe(false);
  });
});
