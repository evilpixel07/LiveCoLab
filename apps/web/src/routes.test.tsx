import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { AuthContext } from "./auth/AuthContext";
import type { AuthUser } from "./auth/AuthContext";
import { AppRoutes } from "./routes";

const signedIn: AuthUser = { id: "u1", email: "ada@example.test", displayName: "Ada" };

function renderAt(path: string, user: AuthUser): string {
  return renderToString(
    <AuthContext.Provider
      value={{ user, setUser: () => undefined, signOut: () => Promise.resolve(false) }}
    >
      <MemoryRouter initialEntries={[path]}>
        <AppRoutes />
      </MemoryRouter>
    </AuthContext.Provider>,
  );
}

describe("AppRoutes", () => {
  it("renders the workspace shell for a deep link while the workspace loads", () => {
    const html = renderAt("/w/x/charts/1", signedIn);
    expect(html).toContain('aria-label="Workspace"');
    expect(html).toContain("Loading the workspace");
  });

  it("loads the signed-in user's workspaces at /w", () => {
    expect(renderAt("/w", signedIn)).toContain("Loading your workspaces");
    expect(renderAt("/w", undefined)).toContain("Checking your session");
  });

  it("renders the rail and the inspector tabs in the workspace shell", () => {
    const html = renderAt("/w/x", signedIn);
    for (const label of ["Charts", "Datasets", "Settings", "Configure", "Comments", "History"]) {
      expect(html).toContain(label);
    }
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('href="/w/x/datasets"');
  });

  it("titles the header after the current workspace section", () => {
    expect(renderAt("/w/x/datasets", signedIn)).toMatch(/<h1[^>]*>Datasets<\/h1>/);
  });

  it("renders the chart route in the workspace shell while the workspace loads", () => {
    const html = renderAt("/w/x/c/chart-1", signedIn);
    expect(html).toMatch(/<h1[^>]*>Chart<\/h1>/);
    expect(html).toContain("Loading the workspace");
  });

  it("puts the account menu in the workspace header", () => {
    expect(renderAt("/w/x", signedIn)).toContain('aria-label="Account menu"');
  });

  it("shows the workspace shell only to signed-in users", () => {
    expect(renderAt("/w/x", undefined)).toContain("Checking your session");
    expect(renderAt("/w/x", null)).not.toContain("Loading the workspace");
    expect(renderAt("/w", null)).not.toContain("Loading your workspaces");
  });

  it("renders the sign-in and registration forms with labeled fields", () => {
    const signIn = renderAt("/signin", null);
    expect(signIn).toMatch(/<h1[^>]*>Sign in<\/h1>/);
    expect(signIn).toContain('<label class="field-label" for="email">Email</label>');
    expect(signIn).toContain('<label class="field-label" for="password">Password</label>');

    const register = renderAt("/register", null);
    expect(register).toMatch(/<h1[^>]*>Create your account<\/h1>/);
    expect(register).toContain('<label class="field-label" for="displayName">Display name</label>');
    expect(register).toContain("new-password");
  });

  it("keeps a sign-in return path only when it is an invite or a shared chart on this site", () => {
    const kept = renderAt("/signin?next=%2Finvite%2Fabc_DEF-123", null);
    expect(kept).toContain('href="/register?next=%2Finvite%2Fabc_DEF-123"');
    expect(renderAt("/signin?next=%2Fs%2Fabc_DEF-123", null)).toContain(
      'href="/register?next=%2Fs%2Fabc_DEF-123"',
    );
    for (const next of ["https://evil.example/invite/abc", "//evil.example/invite/abc", "/w/x"]) {
      const html = renderAt(`/signin?next=${encodeURIComponent(next)}`, null);
      expect(html, next).toContain('href="/register"');
      expect(html, next).not.toContain("next=");
    }
  });

  it("opens an embed as a bare frame", () => {
    const html = renderAt("/embed/abc", null);
    expect(html).toContain("Loading the chart");
    expect(html).not.toContain("<a ");
  });

  it("opens a shared chart without an account, outside the workspace shell", () => {
    const html = renderAt("/s/abc", null);
    expect(html).toContain("Loading the chart");
    expect(html).not.toContain('aria-label="Workspace"');
  });

  it("renders the not-found page for an unknown path", () => {
    expect(renderAt("/nope", signedIn)).toContain("Page not found");
  });
});
