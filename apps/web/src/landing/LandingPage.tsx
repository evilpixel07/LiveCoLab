import { APP_NAME } from "@livecolab/shared";
import type { ReactNode } from "react";
import {
  AnnotatePoster,
  ClosingPoster,
  CollaboratePoster,
  HeroPoster,
  ImportPoster,
} from "./posters";
import { MARCH, SAMPLE_COMMENT, SAMPLE_FILE, SAMPLE_ROWS } from "./sample";

// Rendered to HTML when the web app is built (render.tsx); React does not run in the browser here.
// Links to the app are plain ones, because the app is another document.

/** One way in for visitors, another for those already signed in; main.ts shows the right one. */
function PrimaryAction() {
  return (
    <>
      <a className="button button-primary" href="/register" data-for="visitor">
        Create a workspace
      </a>
      <a className="button button-primary" href="/w" data-for="member" hidden>
        Open your workspace
      </a>
    </>
  );
}

/** A demo workspace without signing up (PRD D74). */
function DemoAction() {
  return (
    <a className="button" href="/demo" rel="nofollow" data-for="visitor">
      Try the demo
    </a>
  );
}

function Chapter({
  id,
  title,
  picture,
  children,
}: {
  id: string;
  title: string;
  picture: ReactNode;
  children: ReactNode;
}) {
  return (
    <section id={id} className={`landing-chapter landing-${id}`} aria-labelledby={`${id}-title`}>
      <div className="landing-columns">
        <div className="landing-copy">
          <h2 id={`${id}-title`}>{title}</h2>
          {children}
        </div>
        <div className="landing-scene landing-scene-framed">{picture}</div>
      </div>
    </section>
  );
}

export function LandingPage() {
  return (
    <>
      <a className="landing-skip" href="#main">
        Skip to content
      </a>
      <header className="landing-header">
        <div className="landing-header-row">
          <a className="landing-wordmark" href="/">
            {APP_NAME}
          </a>
          <nav aria-label="Main">
            <a className="landing-link landing-how" href="#import">
              How it works
            </a>
            <a className="landing-link" href="/signin" data-for="visitor">
              Sign in
            </a>
            <PrimaryAction />
          </nav>
        </div>
      </header>
      <main id="main" tabIndex={-1}>
        <section className="landing-hero" aria-labelledby="hero-title">
          <div className="landing-opening">
            <h1 id="hero-title">Build charts together, in real time.</h1>
            <div className="landing-pitch">
              <p>Import a dataset, explore it with your team, and see changes as they happen.</p>
              <div className="landing-actions">
                <PrimaryAction />
                <DemoAction />
                <a className="button" href="#import">
                  See how it works
                </a>
              </div>
            </div>
            {/* main.ts shows the button once the wall moves. */}
            <p className="landing-scripted">
              <span>Mira, Dev, and Ada are scripted. The yellow cursor is you.</span>
              <button type="button" className="live-pause" hidden>
                Pause
              </button>
            </p>
          </div>
          <div className="landing-wall live-wall" aria-hidden="true">
            <HeroPoster />
          </div>
        </section>

        <div className="landing-story">
          <Chapter id="import" title="Turn a dataset into a chart." picture={<ImportPoster />}>
            <p>Import a CSV, JSON, or Excel (.xlsx) file. Each row becomes a mark on the chart.</p>
            <div className="landing-panel">
              <p className="landing-file">{SAMPLE_FILE}</p>
              <table className="landing-table">
                <caption>Sample data</caption>
                <thead>
                  <tr>
                    <th scope="col">Month</th>
                    <th scope="col">Visits</th>
                  </tr>
                </thead>
                <tbody>
                  {SAMPLE_ROWS.map(({ month, visits }) => (
                    <tr key={month}>
                      <th scope="row">{month}</th>
                      <td>{visits}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Chapter>

          <Chapter
            id="collaborate"
            title="See changes as they happen."
            picture={<CollaboratePoster />}
          >
            <p>Everyone on a chart sees the same data, and who else is there.</p>
            <div className="landing-panel">
              <h3>Collaboration demo</h3>
              <ol className="landing-steps">
                <li>
                  <strong className="landing-mira">Mira</strong> switches the chart from bars to a
                  line.
                </li>
                <li>
                  <strong className="landing-dev">Dev</strong> selects {MARCH.month} and opens its
                  value: {MARCH.visits} visits.
                </li>
              </ol>
            </div>
          </Chapter>

          <Chapter
            id="annotate"
            title="Keep the discussion on the chart."
            picture={<AnnotatePoster />}
          >
            <p>Leave a comment on a point, and your team can open it right where it belongs.</p>
            <div className="landing-panel landing-comment">
              <span className="landing-pin" aria-hidden="true">
                1
              </span>
              <div>
                <h3>Comment 1 on {MARCH.month}</h3>
                <p>{SAMPLE_COMMENT}</p>
              </div>
            </div>
          </Chapter>

          <section className="landing-closing" aria-labelledby="start-title">
            <div className="landing-columns">
              <div className="landing-copy">
                <h2 id="start-title">Start your first workspace.</h2>
                <div className="landing-actions">
                  <PrimaryAction />
                  <DemoAction />
                  <a className="button" href="/signin" data-for="visitor">
                    Sign in
                  </a>
                </div>
              </div>
              <div className="landing-scene">
                <ClosingPoster />
              </div>
            </div>
          </section>
        </div>
      </main>
      <footer className="landing-footer">
        <p>{APP_NAME}</p>
        <p>The sample data and the people in the demo are fictional.</p>
      </footer>
    </>
  );
}
