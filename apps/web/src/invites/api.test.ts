import { describe, expect, it } from "vitest";
import { inviteLink, inviteReturnPath, withNext } from "./api";

describe("inviteReturnPath", () => {
  it("accepts only invite pages on this site", () => {
    expect(inviteReturnPath("/invite/abc_DEF-123")).toBe("/invite/abc_DEF-123");
    for (const next of [
      null,
      "",
      "/w",
      "https://evil.example/invite/abc",
      "//evil.example/invite/abc",
      "/invite/",
      "/invite/abc/accept",
      "/invite/abc?x=1",
    ]) {
      expect(inviteReturnPath(next), String(next)).toBeNull();
    }
  });
});

describe("invite links", () => {
  it("builds the copied link and the sign-in return path", () => {
    expect(inviteLink("tok", "https://app.example")).toBe("https://app.example/invite/tok");
    expect(withNext("/signin", "/invite/tok")).toBe("/signin?next=%2Finvite%2Ftok");
    expect(withNext("/signin", null)).toBe("/signin");
  });
});
