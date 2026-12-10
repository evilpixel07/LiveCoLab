import { describe, expect, it } from "vitest";
import { displayNameSchema, emailSchema, passwordSchema } from "./auth.js";
import { EMAIL_FIXTURES, emailOfLength } from "./fixtures.js";

describe("emailSchema", () => {
  it("builds fixtures of the requested length", () => {
    expect(emailOfLength(254)).toHaveLength(254);
    expect(emailOfLength(255)).toHaveLength(255);
  });

  it.each(EMAIL_FIXTURES)("treats $input as $accepted", ({ input, accepted }) => {
    const result = emailSchema.safeParse(input);
    expect(result.success ? result.data : null).toBe(accepted);
  });
});

describe("displayNameSchema and passwordSchema", () => {
  it("accept 3 to 80 trimmed display-name characters", () => {
    expect(displayNameSchema.safeParse("Ada").success).toBe(true);
    expect(displayNameSchema.safeParse("  Al  ").success).toBe(false);
    expect(displayNameSchema.safeParse("x".repeat(81)).success).toBe(false);
  });

  it("accept 8 to 256 password characters", () => {
    expect(passwordSchema.safeParse("x".repeat(8)).success).toBe(true);
    expect(passwordSchema.safeParse("x".repeat(7)).success).toBe(false);
    expect(passwordSchema.safeParse("x".repeat(257)).success).toBe(false);
  });
});
