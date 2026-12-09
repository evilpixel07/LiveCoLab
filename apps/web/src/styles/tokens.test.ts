import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const srcDir = fileURLToPath(new URL("..", import.meta.url));
const tokensFile = join(srcDir, "styles", "tokens.css");

// Every color token from the app design brief, with its value.
const designColors: Record<string, string> = {
  canvas: "#f7f8fc",
  surface: "#ffffff",
  "surface-subtle": "#f1f3f9",
  "surface-selected": "#eceaff",
  border: "#dfe3ed",
  "control-border": "#7c8497",
  text: "#20243a",
  "text-muted": "#555d74",
  primary: "#4f46c8",
  "primary-hover": "#423aad",
  "on-primary": "#ffffff",
  success: "#166534",
  "success-bg": "#ecfdf3",
  warning: "#854d0e",
  "warning-bg": "#fff6da",
  danger: "#a61b39",
  "danger-bg": "#fff1f4",
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(css|tsx?)$/.test(entry.name) && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

describe("design tokens", () => {
  const tokens = readFileSync(tokensFile, "utf8");

  it.each(Object.entries(designColors))("defines --color-%s as %s", (name, value) => {
    expect(tokens).toContain(`--color-${name}: ${value};`);
  });

  it("defines the spacing scale and radii", () => {
    for (const [name, value] of [
      ["--space-1", "4px"],
      ["--space-2", "8px"],
      ["--space-3", "12px"],
      ["--space-4", "16px"],
      ["--space-6", "24px"],
      ["--space-8", "32px"],
      ["--radius-control", "8px"],
      ["--radius-card", "12px"],
    ]) {
      expect(tokens).toContain(`${name}: ${value};`);
    }
  });

  it("keeps literal colors out of every file except the token file", () => {
    const literalColor = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(/i;
    const offenders = sourceFiles(srcDir)
      .filter((file) => file !== tokensFile)
      .filter((file) => literalColor.test(readFileSync(file, "utf8")))
      .map((file) => relative(srcDir, file));
    expect(offenders).toEqual([]);
  });
});
