import { describe, expect, it } from "vitest";
import { redactUrl } from "./logging.js";

describe("redactUrl", () => {
  it("removes invite tokens from logged URLs and keeps other paths", () => {
    const token = "6vBjIBmb5q2TohO5sKhqNtwWKxPFm9k0rQl5_pvKhjw";
    expect(redactUrl(`/invite/${token}`)).toBe("/invite/[redacted]");
    expect(redactUrl(`/api/invites/${token}`)).toBe("/api/invites/[redacted]");
    expect(redactUrl(`/api/invites/${token}/accept`)).toBe("/api/invites/[redacted]/accept");
    expect(redactUrl(`/signin?next=%2Finvite%2F${token}`)).toBe(
      "/signin?next=%2Finvite%2F[redacted]",
    );
    expect(redactUrl("/api/invites/0b1f2c3d-0000-4000-8000-000000000000")).toBe(
      "/api/invites/0b1f2c3d-0000-4000-8000-000000000000",
    );
    expect(redactUrl("/api/workspaces")).toBe("/api/workspaces");
  });
});
