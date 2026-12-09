import { describe, expect, it } from "vitest";

import { APP_NAME } from "./index.js";

describe("@livecolab/shared", () => {
  it("exports the product name", () => {
    expect(APP_NAME).toBe("LiveCoLab");
  });
});
