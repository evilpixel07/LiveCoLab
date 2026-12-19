import type { ApiSourceStatus } from "@livecolab/shared";
import { describe, expect, it } from "vitest";
import { CITIES, currencyLabel, formatDay, latestDateText, missingText } from "./source";

const source: ApiSourceStatus = {
  provider: "frankfurter",
  group: null,
  lastSuccessAt: "2026-12-19T10:00:00.000Z",
  lastError: null,
  latestDate: "2026-12-18",
  missing: [],
};

describe("what the app says about an API source", () => {
  it("names the latest date returned, as a period's start for weekly and monthly rates", () => {
    const day = formatDay("2026-12-18");
    expect(day).toContain("18");
    expect(latestDateText(source)).toBe(`Latest rate returned: ${day}`);
    expect(latestDateText({ ...source, group: "week" })).toBe(`Latest week returned starts ${day}`);
    expect(latestDateText({ ...source, provider: "open_meteo" })).toBe(
      `Latest day returned: ${day}`,
    );
    expect(latestDateText({ ...source, latestDate: null })).toBeNull();
  });

  it("names the currencies without rates", () => {
    expect(missingText(["XCG"])).toMatch(/^No rates were returned for XCG in these dates\./);
    expect(missingText(["XCG", "ZWG"])).toContain("for XCG and ZWG in");
    expect(missingText(["ANG", "XCG", "ZWG"])).toContain("for ANG, XCG, and ZWG in");
  });

  it("labels currencies and offers cities the server accepts", () => {
    expect(currencyLabel("EUR")).toMatch(/^EUR \(.+\)$/);
    for (const { latitude, longitude } of CITIES) {
      expect(Math.abs(latitude)).toBeLessThanOrEqual(90);
      expect(Math.abs(longitude)).toBeLessThanOrEqual(180);
    }
  });
});
