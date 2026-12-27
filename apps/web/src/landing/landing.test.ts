import { describe, expect, it } from "vitest";
import { barFaces, CHART, FRAME, heightOf, monthX, project } from "./perspective";
import type { Camera } from "./perspective";
import { renderLanding } from "./render";
import { SAMPLE_ROWS } from "./sample";

describe("landing page HTML", () => {
  const html = renderLanding();

  it("has the sample values, the collaboration steps, and the comment as text", () => {
    for (const [month, visits] of [
      ["January", 120],
      ["February", 145],
      ["March", 170],
      ["April", 155],
    ]) {
      expect(html).toContain(`<th scope="row">${month}</th><td>${visits}</td>`);
    }
    expect(html).toContain("Dev</strong> selects March and opens its value: 170 visits.");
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

describe("chapter pictures", () => {
  const front: Camera = { yaw: 0, pitch: 0, distance: 8 };
  const turned: Camera = { yaw: 0.42, pitch: 0.3, distance: 8.6 };

  it("draws the bars in proportion to their values", () => {
    const heights = SAMPLE_ROWS.map(({ visits }, index) => {
      const [, base] = project(front, [monthX(index), 0, 0]);
      const [, top] = project(front, [monthX(index), heightOf(visits), 0]);
      return (base - top) / visits;
    });
    for (const height of heights) expect(height).toBeCloseTo(heights[0] ?? 0, 1);
  });

  it("puts a value at its place on the grid from every angle", () => {
    for (const camera of [front, turned]) {
      const at = (visits: number) => project(camera, [monthX(2), heightOf(visits), CHART.back])[1];
      expect(at(170)).toBeLessThan(at(150));
      expect(at(170)).toBeGreaterThan(at(200));
      // The back top edge of March's bar is on the same place.
      const top = barFaces(camera, 2, 170).find(({ side }) => side === "top");
      if (camera === turned) {
        const back = top?.points.slice(1, 3).map(([, y]) => y) ?? [];
        expect((Math.min(...back) + Math.max(...back)) / 2).toBeCloseTo(at(170), 0);
      }
    }
  });

  it("shows only the faces turned to the camera, inside the picture", () => {
    expect(barFaces(turned, 0, 120).map(({ side }) => side)).toEqual(["front", "side", "top"]);
    for (const [index, { visits }] of SAMPLE_ROWS.entries()) {
      for (const [x, y] of barFaces(turned, index, visits).flatMap(({ points }) => points)) {
        expect(x).toBeGreaterThan(0);
        expect(x).toBeLessThan(FRAME.width);
        expect(y).toBeGreaterThan(0);
        expect(y).toBeLessThan(FRAME.height);
      }
    }
  });
});
