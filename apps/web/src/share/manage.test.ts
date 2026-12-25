import type { ChartAccessResponse, Member, ShareLinkSummary } from "@livecolab/shared";
import { describe, expect, it } from "vitest";
import { accessSummary, endText, parseSites, restrictionWarning, sitesText } from "./manage";

type Access = ChartAccessResponse["access"];

const access = (restricted: boolean, userIds: string[] = []): Access => ({
  chartId: "c",
  restricted,
  dataset: { id: "d", name: "Visits" },
  overrides: userIds.map((userId) => ({ userId, displayName: userId, level: "view" })),
});
const members = [
  { userId: "a", role: "admin" },
  { userId: "b", role: "editor" },
  { userId: "c", role: "viewer" },
] as Member[];
const link = (change: Partial<ShareLinkSummary> = {}): ShareLinkSummary => ({
  id: "l",
  type: "link",
  audience: "public",
  name: null,
  status: "active",
  createdAt: "2026-12-01T00:00:00.000Z",
  createdBy: null,
  expiresAt: null,
  revokedAt: null,
  allowedOrigins: [],
  ...change,
});
const embed = link({ type: "embed" });

describe("accessSummary", () => {
  it("says who inside the workspace sees the chart", () => {
    expect(accessSummary(access(false), members, [])).toBe(
      "Every workspace member can see this chart. It has no public links or embeds.",
    );
    // An admin's own override adds nobody.
    expect(accessSummary(access(true, ["a"]), members, [])).toMatch(/^Only admins can see/);
    expect(accessSummary(access(true, ["a", "b"]), members, [])).toMatch(
      /^Only admins and 1 chosen member can see/,
    );
  });

  it("counts only working links that are open to anyone", () => {
    const links = [
      link(),
      embed,
      embed,
      link({ audience: "members" }),
      link({ status: "revoked" }),
      link({ status: "expired" }),
    ];
    expect(accessSummary(access(false), members, links)).toContain(
      "1 public link and 2 embeds show it to people outside.",
    );
    expect(accessSummary(access(false), members, [link()])).toContain("1 public link shows it");
  });
});

it("warns about a restriction only when something public still works", () => {
  expect(restrictionWarning([link({ audience: "members" }), link({ status: "revoked" })])).toBe(
    null,
  );
  expect(restrictionWarning([embed])).toContain("1 embed still works. Revoke it");
  expect(restrictionWarning([embed, link()])).toContain(
    "1 public link and 1 embed still work. Revoke them",
  );
});

it("says when a link ends or ended", () => {
  const at = "2026-12-09T12:00:00.000Z";
  expect(endText(link())).toBe("Never expires");
  expect(endText(link({ expiresAt: at }))).toMatch(/^Expires .*2026/);
  expect(endText(link({ expiresAt: at, status: "expired" }))).toMatch(/^Expired /);
  expect(endText(link({ revokedAt: at, status: "revoked" }))).toMatch(/^Revoked /);
});

it("names an embed's sites", () => {
  expect(sitesText(["*"])).toBe("Any website");
  expect(sitesText(["https://a.example", "https://b.example"])).toBe(
    "https://a.example, https://b.example",
  );
  expect(sitesText([])).toMatch(/^No sites yet/);
});

describe("parseSites", () => {
  it("reads one site per line, or separated by commas, once each", () => {
    expect(
      parseSites(" https://A.example/\nhttps://b.example:8443, https://a.example\n\n"),
    ).toEqual({ sites: ["https://a.example", "https://b.example:8443"] });
  });

  it("names the entry that is not a site, and never lets a wildcard through", () => {
    for (const bad of ["example.com", "https://*.example.com", "*", "https://a.example/page"]) {
      expect(parseSites(`https://ok.example\n${bad}`)).toEqual({
        error: expect.stringContaining(`“${bad}”`) as string,
      });
    }
  });

  it("needs at least one site and at most twenty", () => {
    expect(parseSites(" \n ")).toEqual({ error: "Add at least one site." });
    const many = Array.from({ length: 21 }, (_, n) => `https://s${n}.example`).join("\n");
    expect(parseSites(many)).toEqual({ error: "Use at most 20 sites." });
  });
});
