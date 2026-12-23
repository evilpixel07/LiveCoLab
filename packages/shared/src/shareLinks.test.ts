import { describe, expect, it } from "vitest";
import {
  EMBED_ORIGINS_MAX,
  embedSitesBodySchema,
  embedSnippet,
  shareLinkCreateBodySchema,
  siteOrigin,
} from "./shareLinks.js";

describe("siteOrigin", () => {
  it("reduces a site to its origin", () => {
    for (const [input, origin] of [
      ["https://a.example", "https://a.example"],
      [" https://A.Example:443/ ", "https://a.example"],
      ["https://a.example:8443", "https://a.example:8443"],
      ["https://bücher.example", "https://xn--bcher-kva.example"],
      ["http://localhost:5000", "http://localhost:5000"],
    ] as const) {
      expect(siteOrigin(input), input).toBe(origin);
    }
  });

  it("refuses anything that is not exactly one site, or could change the header", () => {
    for (const input of [
      "",
      "*",
      "a.example",
      "http://a.example",
      "https://*.a.example",
      "https://*",
      "https://a.example; script-src *",
      "https://a.example;script-src",
      "https://a.example,b.example",
      "https://a.example https://b.example",
      "https://a.example'",
      "https://a.example/page",
      "https://a.example?x=1",
      "https://a.example#x",
      "https://user@a.example",
      "https://a.example.",
      "https://[::1]",
      "http://localhost.evil.example",
      "javascript:alert(1)",
      "data:text/html,x",
      "'none'",
    ]) {
      expect(siteOrigin(input), input).toBeNull();
    }
    // The URL parser drops line breaks, so they cannot reach the header.
    expect(siteOrigin("https://a.exam\r\nple")).toBe("https://a.example");
  });
});

describe("an embed's sites", () => {
  const sites = (allowedOrigins: string[], confirmAnyOrigin?: boolean) =>
    embedSitesBodySchema.safeParse({ allowedOrigins, confirmAnyOrigin });

  it("are kept once each, and are one to twenty", () => {
    const { data } = sites(["https://a.example", "https://A.example/", "https://b.example"]);
    expect(data?.allowedOrigins).toEqual(["https://a.example", "https://b.example"]);
    expect(sites([]).success).toBe(false);
    const many = (count: number) =>
      Array.from({ length: count }, (_, n) => `https://s${n}.example`);
    expect(sites(many(EMBED_ORIGINS_MAX)).success).toBe(true);
    expect(sites(many(EMBED_ORIGINS_MAX + 1)).success).toBe(false);
  });

  it("are any site only alone and confirmed", () => {
    expect(sites(["*"], true).success).toBe(true);
    expect(sites(["*"]).success).toBe(false);
    expect(sites(["*", "https://a.example"], true).success).toBe(false);
    expect(sites(["https://a.example"], true).success).toBe(false);
  });

  it("belong to embeds, which need them, and not to links", () => {
    const create = (body: object) =>
      shareLinkCreateBodySchema.safeParse({ audience: "public", ...body }).success;
    const allowedOrigins = ["https://a.example"];
    expect(create({ type: "embed", allowedOrigins })).toBe(true);
    expect(create({ type: "embed" })).toBe(false);
    expect(create({ type: "link" })).toBe(true);
    expect(create({ type: "link", allowedOrigins })).toBe(false);
    expect(create({ type: "link", confirmAnyOrigin: true })).toBe(false);
  });
});

it("escapes the title in the snippet", () => {
  expect(embedSnippet("https://x.example/embed/t", `"><script> & co`)).toBe(
    '<iframe src="https://x.example/embed/t" title="&quot;&gt;&lt;script&gt; &amp; co" width="100%" height="520" style="border: 0" loading="lazy"></iframe>',
  );
});
