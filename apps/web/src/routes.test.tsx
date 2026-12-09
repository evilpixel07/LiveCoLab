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
  it("renders the workspace shell for a deep link", () => {
    expect(renderAt("/w/x/charts/1")).toContain("Workspace x");
  });

  it("renders the rail and the inspector tabs in the workspace shell", () => {
    const html = renderAt("/w/x");
    for (const label of ["Charts", "Datasets", "Settings", "Configure", "Comments", "History"]) {
      expect(html).toContain(label);
    }
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('href="/w/x/datasets"');
  });

  it("titles the header after the current workspace section", () => {
    expect(renderAt("/w/x/datasets")).toMatch(/<h1[^>]*>Datasets<\/h1>/);
  });

  it("marks shared charts as view only", () => {
    expect(renderAt("/s/abc")).toContain("View only");
  });

  it("renders the not-found page for an unknown path", () => {
    expect(renderAt("/nope")).toContain("Page not found");
  });
});
