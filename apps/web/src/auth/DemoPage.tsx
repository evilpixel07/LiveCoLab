import { APP_NAME } from "@livecolab/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, Navigate } from "react-router";
import { AlertIcon } from "../components/icons";
import { LoadingSkeleton } from "../components/states";
import { WORKSPACES_PATH, useAuth } from "./AuthContext";
import { startDemo } from "./session";

const FAILURES: Record<number, string> = {
  429: "Too many demos were opened from your network. Try again in an hour, or create an account.",
  503: "Every demo is in use right now. Try again later, or create an account.",
};
const FAILED = "Could not open the demo. Check your connection and try again.";

/**
 * `/demo` ("Try the demo"): signs the visitor in as a guest with a demo workspace of their own and
 * opens its first chart. Someone already signed in goes to their own workspace.
 */
export function DemoPage() {
  const { user, setUser } = useAuth();
  const [opened, setOpened] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  const open = useCallback(async () => {
    setError(null);
    try {
      const demo = await startDemo();
      if (demo.user === null) {
        setError(FAILURES[demo.status] ?? FAILED);
        return;
      }
      setOpened(demo.path);
      setUser(demo.user);
    } catch {
      setError(FAILED);
    }
  }, [setUser]);

  useEffect(() => {
    // Once, also when React runs effects twice in development: each call makes a workspace.
    if (user !== null || started.current) return;
    started.current = true;
    void open();
  }, [user, open]);

  if (user) return <Navigate to={opened ?? WORKSPACES_PATH} replace />;
  if (error === null) {
    return (
      <main className="auth-loading">
        <LoadingSkeleton shape="chart" label="Opening your demo workspace" />
      </main>
    );
  }
  return (
    <main className="auth-page">
      <Link to="/" reloadDocument className="auth-wordmark">
        {APP_NAME}
      </Link>
      <section className="auth-card" aria-labelledby="demo-title">
        <h1 id="demo-title" className="page-title">
          The demo did not open
        </h1>
        <div className="form-error" role="alert">
          <AlertIcon />
          <p>{error}</p>
        </div>
        <button
          type="button"
          className="button button-primary auth-submit"
          onClick={() => void open()}
        >
          Try again
        </button>
        <p className="auth-switch">
          <Link to="/register">Create an account</Link>
        </p>
      </section>
    </main>
  );
}
