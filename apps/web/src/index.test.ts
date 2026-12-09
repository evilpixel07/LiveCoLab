import { describe, expect, it } from "vitest";

import { WEB_APP_NAME } from "./index.js";

describe("@livecolab/web", () => {
  it("exports the web app name", () => {
    expect(WEB_APP_NAME).toBe("livecolab-web");
  });
});
