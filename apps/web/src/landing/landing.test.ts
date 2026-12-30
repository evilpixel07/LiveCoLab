import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createDataset, devReply, topComment } from "./dataset";
import { renderLanding } from "./render";
import { SAMPLE_ROWS } from "./sample";

describe("landing page HTML", () => {
  const html = renderLanding();

  it("has the sample values and the comment as text", () => {
    for (const [month, visits] of [
      ["January", 120],
      ["February", 145],
      ["March", 170],
      ["April", 155],
    ]) {
      expect(html).toContain(`<th scope="row">${month}</th><td>${visits}</td>`);
    }
    expect(html).toContain("March had the most visits.");
  });

  it("offers the visitor's actions until the session is known", () => {
    expect(html.match(/<a [^>]*data-for="member"[^>]*>/g)).toHaveLength(3);
    for (const link of html.match(/<a [^>]*data-for="member"[^>]*>/g) ?? []) {
      expect(link).toContain('hidden=""');
    }
    for (const link of html.match(/<a [^>]*data-for="visitor"[^>]*>/g) ?? []) {
      expect(link).not.toContain("hidden");
    }
  });

  it("holds nothing that the content security policy blocks", () => {
    expect(html).not.toMatch(/ style=|<script|<style| on[a-z]+=/);
  });
});

describe("the chapters' data", () => {
  it("has a height for every sample value before the script runs", () => {
    const css = readFileSync(new URL("./try.css", import.meta.url), "utf8");
    for (const { visits } of SAMPLE_ROWS) {
      expect(css).toContain(`.plot-column[data-visits="${visits}"] {\n  --visits: ${visits};`);
    }
  });

  it("keeps values on the chart, says who changed them, and only when they change", () => {
    const data = createDataset();
    const seen: unknown[] = [];
    data.onChange((change) => seen.push(change));
    data.set(0, 512.4, "you");
    data.set(1, -3, "mira");
    data.set(1, 0, "you");
    data.set(9, 10, "you");
    expect(seen).toEqual([
      { index: 0, month: "January", visits: 200, by: "you" },
      { index: 1, month: "February", visits: 0, by: "mira" },
    ]);
    data.reset();
    expect(data.rows()).toEqual(SAMPLE_ROWS);
    expect(seen.at(-1)).toEqual({ index: 1, month: "February", visits: 145, by: null });
  });

  it("comments on what the data says now", () => {
    const data = createDataset();
    expect(topComment(data.rows())).toBe("March had the most visits.");
    expect(devReply(data.rows(), 2)).toBe("Seen it. Nothing beats March at 170.");
    expect(devReply(data.rows(), 0)).toBe("Seen it. January is 50 behind March.");
    data.set(0, 190, "you");
    expect(topComment(data.rows())).toBe("January had the most visits.");
    expect(devReply(data.rows(), 2)).toBe("Seen it. March is 20 behind January.");
  });
});
