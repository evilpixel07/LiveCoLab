import { describe, expect, it } from "vitest";
import { returnPath, withNext } from "./api";

describe("returnPath", () => {
  it("accepts only invite pages on this site", () => {
    expect(returnPath("/invite/abc_DEF-123")).toBe("/invite/abc_DEF-123");
    expect(returnPath("/s/abc_DEF-123")).toBe("/s/abc_DEF-123");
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
      expect(returnPath(next), String(next)).toBeNull();
    }
  });
});

describe("invite links", () => {
  it("builds the sign-in return path", () => {
    expect(withNext("/signin", "/invite/tok")).toBe("/signin?next=%2Finvite%2Ftok");
    expect(withNext("/signin", null)).toBe("/signin");
  });
});
