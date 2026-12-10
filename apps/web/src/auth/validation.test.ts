import { EMAIL_FIXTURES } from "@livecolab/shared/fixtures";
import { describe, expect, it } from "vitest";
import { checkDisplayName, checkEmail, checkPassword } from "./validation";

describe("client field checks", () => {
  // The server test `validation-parity.test.ts` sends the same fixtures to the API.
  it.each(EMAIL_FIXTURES)("accepts $input only when the server does", ({ input, accepted }) => {
    expect(checkEmail(input) === undefined).toBe(accepted !== null);
  });

  it("uses the server's email messages", () => {
    expect(checkEmail("")).toBe("Enter an email address.");
    expect(checkEmail("ada.example.com")).toBe("Enter a valid email address.");
    expect(checkEmail(`${"a".repeat(250)}@x.io`)).toBe(
      "Use an email address of at most 254 characters.",
    );
  });

  it("rejects a 7-character password and accepts 8", () => {
    expect(checkPassword("")).toBe("Enter a password.");
    expect(checkPassword("1234567")).toBe("Use at least 8 characters.");
    expect(checkPassword("12345678")).toBeUndefined();
    expect(checkPassword("x".repeat(256))).toBeUndefined();
    expect(checkPassword("x".repeat(257))).toBe("Use a password of at most 256 characters.");
  });

  it("rejects a 2-character display name and accepts 3", () => {
    expect(checkDisplayName("  ")).toBe("Enter a display name.");
    expect(checkDisplayName("Al")).toBe("Use a display name of at least 3 characters.");
    expect(checkDisplayName("  Al  ")).toBe("Use a display name of at least 3 characters.");
    expect(checkDisplayName("Ada")).toBeUndefined();
    expect(checkDisplayName("x".repeat(80))).toBeUndefined();
    expect(checkDisplayName("x".repeat(81))).toBe("Use a display name of at most 80 characters.");
  });
});
