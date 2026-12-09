import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { AppRoutes } from "./routes";

function renderAt(path: string): string {
  return renderToString(
    <MemoryRouter initialEntries={[path]}>
      <AppRoutes />
    </MemoryRouter>,
  );
}

describe("AppRoutes", () => {
  it("renders the workspace placeholder for a deep link", () => {
    expect(renderAt("/w/x/charts/1")).toContain("Workspace x");
  });

  it("renders the not-found page for an unknown path", () => {
    expect(renderAt("/nope")).toContain("Page not found");
  });
});
