import { describe, expect, it } from "vitest";

import { SERVICE_NAME } from "./index.js";

describe("@livecolab/server", () => {
  it("exports the service name", () => {
    expect(SERVICE_NAME).toBe("livecolab-server");
  });
});
