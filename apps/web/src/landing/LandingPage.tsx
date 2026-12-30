import { APP_NAME } from "@livecolab/shared";
import type { ReactNode } from "react";
import { topComment } from "./dataset";
import { HeroPoster } from "./posters";
import { SAMPLE_FILE, SAMPLE_ROWS } from "./sample";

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

/** A chart of the sample data; plot.ts moves it. `children` go over its bars. */
function Plot({ children }: { children?: ReactNode }) {
  return (
    <div className="plot">
      {SAMPLE_ROWS.map(({ month, visits }) => (
        <div key={month} className="plot-column" data-visits={visits}>
          <div className="plot-bar">
            <span className="plot-value">{visits}</span>
            <span className="plot-grip" />
          </div>
          <span className="plot-month">{month.slice(0, 3)}</span>
        </div>
      ))}
      <div className="plot-layer">{children}</div>
    </div>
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
          <section
            id="import"
            className="landing-chapter landing-import"
            aria-labelledby="import-title"
          >
            <div className="landing-columns">
              <div className="landing-copy">
                <h2 id="import-title">Turn a dataset into a chart.</h2>
                <p>
                  Import a CSV, JSON, or Excel (.xlsx) file. Each row becomes a mark on the chart.
                </p>
                <p className="try-hint try-needs-script" aria-live="polite" />
              </div>
              <div className="landing-panel">
                <p className="try-file">{SAMPLE_FILE}</p>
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
              <div
                className="try-window"
                role="group"
                aria-label="Chart of the sample data"
                tabIndex={-1}
              >
                <p className="try-title">
                  Visits by month
                  <button type="button" className="try-again" hidden>
                    Start over
                  </button>
                </p>
                <Plot />
                <div className="try-drop">
                  <p>Drop the file here</p>
                  <button type="button" className="button button-primary try-import">
                    Import {SAMPLE_FILE}
                  </button>
                </div>
              </div>
            </div>
          </section>

          <section
            id="collaborate"
            className="landing-chapter landing-collaborate"
            aria-labelledby="collaborate-title"
          >
            <div className="landing-columns">
              <div className="landing-copy">
                <h2 id="collaborate-title">See changes as they happen.</h2>
                <p>Everyone on a chart sees the same data, and who else is there.</p>
              </div>
              <div className="try-windows">
                <div className="try-window try-yours" role="group" aria-label="Your window">
                  <p className="try-title">You</p>
                  <Plot />
                  <p className="try-last">
                    <span className="try-needs-script">
                      Drag a bar and watch Mira&apos;s window
                    </span>
                  </p>
                </div>
                <div
                  className="try-window try-hers"
                  role="img"
                  aria-label="Mira's window, which shows the same chart"
                >
                  <p className="try-title">Mira</p>
                  <Plot />
                  <p className="try-last">The same chart, on another screen</p>
                </div>
              </div>
              <p className="try-note">
                Mira is scripted, and both windows are in this page. Nothing you do here is sent.
                <button type="button" className="live-pause try-needs-script">
                  Pause Mira
                </button>
              </p>
            </div>
          </section>

          <section
            id="annotate"
            className="landing-chapter landing-annotate"
            aria-labelledby="annotate-title"
          >
            <div className="landing-columns">
              <div className="landing-copy">
                <h2 id="annotate-title">Keep the discussion on the chart.</h2>
                <p>Leave a comment on a point, and your team can open it right where it belongs.</p>
                <p className="try-hint try-needs-script">
                  Pick a bar and say something. Dev, who is scripted, answers.
                </p>
              </div>
              <div className="try-window" role="group" aria-label="Chart with comments">
                <p className="try-title">Visits by month</p>
                <Plot>
                  <span className="plot-pin" aria-hidden="true">
                    1
                  </span>
                </Plot>
              </div>
              <div className="landing-panel">
                <ul className="try-comments" aria-live="polite">
                  <li className="try-comment">
                    <span className="landing-pin" aria-hidden="true">
                      1
                    </span>
                    <div>
                      <h3>Mira on March</h3>
                      <p>{topComment(SAMPLE_ROWS)}</p>
                    </div>
                  </li>
                </ul>
                <form className="try-form try-needs-script">
                  <label htmlFor="try-text">Comment on April</label>
                  <input id="try-text" maxLength={120} autoComplete="off" />
                  <button type="submit" className="button button-primary">
                    Post comment
                  </button>
                </form>
              </div>
            </div>
          </section>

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
