import { APP_NAME } from "@livecolab/shared";
import { useRef } from "react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { AccountMenu } from "../shell/AccountMenu";
import { LiveStage } from "./LiveStage";

/**
 * The screens outside a workspace (sign-in, registration, creating a workspace, invites, and a
 * demo that did not open): what to do on a sheet, in front of the live wall of bars.
 */
export function LiveLayout({
  labelledBy,
  headline,
  line,
  name = "",
  keys = 0,
  busy = false,
  refusals = 0,
  account = false,
  children,
}: {
  /** The id of the sheet's heading. */
  labelledBy: string;
  headline: string;
  line: string;
  /** On the visitor's cursor. */
  name?: string;
  /** See LiveStage. */
  keys?: number;
  busy?: boolean;
  refusals?: number;
  /** Shows the account menu, for people who are signed in. */
  account?: boolean;
  children: ReactNode;
}) {
  const sheet = useRef<HTMLElement>(null);
  return (
    <main className="auth-live">
      <section ref={sheet} className="auth-sheet" aria-labelledby={labelledBy}>
        <div className="auth-top">
          <Link to="/" reloadDocument className="auth-wordmark">
            {APP_NAME}
          </Link>
          {account ? <AccountMenu /> : null}
        </div>
        {children}
      </section>
      <LiveStage
        headline={headline}
        line={line}
        name={name}
        keys={keys}
        busy={busy}
        refusals={refusals}
        coverRef={sheet}
      />
    </main>
  );
}
