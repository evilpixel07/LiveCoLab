import type { Owner } from "../live/liveBars";
import { createCursor } from "../live/liveWall";
import { MOST_VISITS } from "./dataset";
import type { Change, Dataset } from "./dataset";
import { PEOPLE, bindPlot, find, placeAt } from "./plot";

/** How long a change takes to the other window, so that it can be seen to arrive. */
const LAG = 220;
/** Mira's pace: her pause between changes, and her way to a bar. */
const MIRA = { every: 2800, reach: 650 };
/** She leaves the visitor alone for this long after their last change. */
const POLITE = 1500;

/** Where a cursor holds a bar. */
const across = (index: number) => (index + 0.62) / 4;

function openWindow(root: HTMLElement) {
  const plot = bindPlot(root);
  const last = find(root, ".try-last");
  const cursors = new Map<Owner, HTMLElement>();
  return {
    plot,
    show({ index, by, ...row }: Change): void {
      plot.show(index, row, by);
      if (by !== null) last.textContent = `${PEOPLE[by]} set ${row.month} to ${row.visits}`;
    },
    point(who: Owner, x: number, visits: number): void {
      let cursor = cursors.get(who);
      if (cursor === undefined) {
        cursor = createCursor(who).node;
        cursors.set(who, cursor);
        plot.layer.append(cursor);
      }
      placeAt(cursor, x, visits);
    },
  };
}

/** Second chapter: the visitor's window beside Mira's, each showing what the other does. */
export function startTogether(section: HTMLElement, data: Dataset): void {
  const yours = openWindow(find(section, ".try-yours"));
  const hers = openWindow(find(section, ".try-hers"));
  const button = find<HTMLButtonElement>(section, ".live-pause");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let held: number | null = null;
  let touched = -POLITE;

  data.onChange((change) => {
    const [near, far] = change.by === "mira" ? [hers, yours] : [yours, hers];
    near.show(change);
    window.setTimeout(() => far.show(change), LAG);
    const column = yours.plot.columns[change.index];
    window.setTimeout(
      () => column?.setAttribute("aria-valuenow", String(change.visits)),
      change.by === "mira" ? LAG : 0,
    );
  });

  const pointAsYou = (x: number, visits: number) =>
    window.setTimeout(() => hers.point("you", x, visits), LAG);
  const setAsYou = (index: number, visits: number) => {
    touched = performance.now();
    data.set(index, visits, "you");
  };

  yours.plot.layer.parentElement?.addEventListener("pointermove", (event) => {
    const { left, width } = yours.plot.layer.getBoundingClientRect();
    const x = Math.min(Math.max((event.clientX - left) / width, 0), 1);
    pointAsYou(x, yours.plot.visitsAt(event.clientY));
  });

  for (const [index, column] of yours.plot.columns.entries()) {
    const visits = () => data.rows()[index]?.visits ?? 0;
    column.tabIndex = 0;
    column.setAttribute("role", "slider");
    column.setAttribute("aria-orientation", "vertical");
    column.setAttribute("aria-label", `${data.rows()[index]?.month ?? ""} visits`);
    column.setAttribute("aria-valuemin", "0");
    column.setAttribute("aria-valuemax", String(MOST_VISITS));
    column.setAttribute("aria-valuenow", String(visits()));

    // The top of a bar stays under the pointer that took hold of it.
    let offset = 0;
    column.addEventListener("pointerdown", (event) => {
      const onGrip = event.target instanceof Element && event.target.closest(".plot-grip") !== null;
      // A finger beside the grip scrolls the page.
      if (event.button !== 0 || (event.pointerType === "touch" && !onGrip)) return;
      event.preventDefault();
      column.setPointerCapture(event.pointerId);
      column.focus({ preventScroll: true });
      held = index;
      column.dataset.held = "";
      offset = onGrip ? visits() - yours.plot.visitsAt(event.clientY) : 0;
      setAsYou(index, yours.plot.visitsAt(event.clientY) + offset);
    });
    column.addEventListener("pointermove", (event) => {
      if (held === index) setAsYou(index, yours.plot.visitsAt(event.clientY) + offset);
    });
    column.addEventListener("lostpointercapture", () => {
      held = null;
      delete column.dataset.held;
    });
    column.addEventListener("keydown", (event) => {
      const next = {
        ArrowUp: visits() + 5,
        ArrowRight: visits() + 5,
        ArrowDown: visits() - 5,
        ArrowLeft: visits() - 5,
        PageUp: visits() + 25,
        PageDown: visits() - 25,
        Home: 0,
        End: MOST_VISITS,
      }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      setAsYou(index, next);
      pointAsYou(across(index), visits());
    });
  }

  // Mira
  let paused = false;
  let seen = false;
  let timer = 0;
  let at = 1;
  const pointAsMira = (index: number) => {
    const visits = data.rows()[index]?.visits ?? 0;
    hers.point("mira", across(index), visits);
    window.setTimeout(() => yours.point("mira", across(index), visits), LAG);
  };
  function turn(): void {
    timer = window.setTimeout(turn, MIRA.every);
    if (held !== null || performance.now() - touched < POLITE) return;
    at = (at + 1 + Math.floor(Math.random() * 3)) % 4;
    pointAsMira(at);
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = window.setTimeout(turn, MIRA.every);
      if (held !== null) return;
      const now = data.rows()[at]?.visits ?? 0;
      const by = 25 + Math.random() * 50;
      data.set(at, now > 110 ? now - by : now + by, "mira");
      pointAsMira(at);
    }, MIRA.reach);
  }
  /** She works only where she can be seen, and motion is welcome. */
  function run(): void {
    window.clearTimeout(timer);
    if (seen && !paused && !document.hidden && !reduced.matches) {
      timer = window.setTimeout(turn, 900);
    }
  }
  button.addEventListener("click", () => {
    paused = !paused;
    button.textContent = paused ? "Play Mira" : "Pause Mira";
    run();
  });
  document.addEventListener("visibilitychange", run);
  reduced.addEventListener("change", run);
  new IntersectionObserver(
    (entries) => {
      seen = entries.at(-1)?.isIntersecting ?? false;
      run();
    },
    { rootMargin: "-65px 0px 0px" },
  ).observe(find(section, ".try-windows"));
  pointAsMira(at);
}
