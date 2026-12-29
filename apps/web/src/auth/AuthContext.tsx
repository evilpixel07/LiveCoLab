import { createContext, useCallback, useContext, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Navigate } from "react-router";
import { LoadingSkeleton } from "../components/states";
import { getJson } from "../lib/api";
import type { Socket } from "socket.io-client";
import {
  connectRealtime,
  reconnectAfterShutdown,
  RealtimeContext,
  watchSession,
} from "../realtime/socket";
import {
  browserSessionStorage,
  clearPendingEdits,
  discardPendingEdits,
  sessionEndedNotice,
} from "../charts/pendingStorage";
import { ownSignOut } from "./session";

export interface User {
  id: string;
  email: string;
  displayName: string;
  /** When a demo's guest and their workspaces are deleted (ISO 8601); absent for an account. */
  guestExpiresAt?: string;
}

/** `undefined` while the first session check runs, `null` when signed out. */
export type AuthUser = User | null | undefined;

export interface AuthState {
  user: AuthUser;
  setUser: (user: User | null) => void;
  /**
   * Shown on the sign-in screen after the server ended the session (`session:revoked`, or a
   * reconnect refused as `unauthenticated`), saying how many unsaved edits were discarded.
   * Cleared when someone signs in.
   */
  sessionNotice?: string | null;
  /**
   * Signs out from this tab without reporting it as a server-ended session. True when the
   * session has ended (204, or 401 when it had already ended).
   */
  signOut: () => Promise<boolean>;
}

/**
 * Where register and sign-in land. It opens the user's first workspace, or the
 * create-workspace screen when they have none.
 */
export const WORKSPACES_PATH = "/w";

export const AuthContext = createContext<AuthState>({
  user: undefined,
  setUser: () => undefined,
  signOut: () => Promise.resolve(false),
});

export function useAuth(): AuthState {
  return useContext(AuthContext);
}

/** Reads `{user}` from a register, sign-in, or `/api/auth/me` response. */
export function parseUser(body: unknown): User | null {
  if (typeof body !== "object" || body === null || !("user" in body)) return null;
  const user: unknown = body.user;
  if (typeof user !== "object" || user === null) return null;
  const { id, email, displayName, guestExpiresAt } = user as Record<string, unknown>;
  if (typeof id !== "string" || typeof email !== "string" || typeof displayName !== "string") {
    return null;
  }
  return {
    id,
    email,
    displayName,
    ...(typeof guestExpiresAt === "string" ? { guestExpiresAt } : {}),
  };
}

/** Holds the signed-in user, starting from the server's answer to `GET /api/auth/me`. */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser>(undefined);
  useEffect(() => {
    let active = true;
    // A sign-in that finishes before this check answers wins over it.
    const settle = (next: User | null) => {
      if (active) setUser((current) => (current === undefined ? next : current));
    };
    getJson("/api/auth/me").then(
      ({ status, body }) => settle(status === 200 ? parseUser(body) : null),
      () => settle(null),
    );
    return () => {
      active = false;
    };
  }, []);
  // Mirrored pending chart edits belong to one user: all of them go on sign-out, and another
  // user's go when someone signs in. Nothing is cleared while the first session check runs, so a
  // reload keeps the user's own queue.
  const signedInId = user === undefined ? undefined : (user?.id ?? null);
  useEffect(() => {
    if (signedInId === undefined) return;
    clearPendingEdits(browserSessionStorage(), signedInId);
  }, [signedInId]);
  // One live connection per signed-in session: opened on sign-in, closed on sign-out, and
  // reopened when a different user signs in.
  const userId = user?.id;
  const [socket, setSocket] = useState<Socket | null>(null);
  // When the server ends the session (logout elsewhere, expiry, or a revocation while offline),
  // the tab's unsaved edits are discarded with a count notice and the user goes to sign-in.
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);
  // This tab's own sign-out is not reported as a server-ended session.
  const [signOutTracker] = useState(() => ownSignOut());
  const signOut = useCallback(async () => {
    const ended = await signOutTracker.run();
    if (ended) {
      setSessionNotice(null);
      setUser(null);
    }
    return ended;
  }, [signOutTracker]);
  useEffect(() => {
    if (userId === undefined) return;
    setSessionNotice(null);
    signOutTracker.reset();
    const connection = connectRealtime();
    const unwatch = watchSession(
      connection,
      signOutTracker.guard(() => {
        const discarded = discardPendingEdits(browserSessionStorage());
        setSessionNotice(sessionEndedNotice(discarded));
        setUser(null);
      }),
    );
    const unwatchShutdown = reconnectAfterShutdown(connection);
    setSocket(connection);
    return () => {
      unwatch();
      unwatchShutdown();
      connection.disconnect();
      setSocket(null);
    };
  }, [userId, signOutTracker]);
  return (
    <AuthContext.Provider value={{ user, setUser, sessionNotice, signOut }}>
      <RealtimeContext.Provider value={socket}>{children}</RealtimeContext.Provider>
    </AuthContext.Provider>
  );
}

/** App routes need a session; signed-out visitors go to the sign-in screen. */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  if (user === undefined) {
    return (
      <main className="auth-loading">
        <LoadingSkeleton shape="chart" label="Checking your session" />
      </main>
    );
  }
  if (user === null) {
    return <Navigate to="/signin" replace />;
  }
  return children;
}
