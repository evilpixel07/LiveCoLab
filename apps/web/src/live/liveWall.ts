import { advance, settle } from "./liveBars";
import type { Owner, View, World } from "./liveBars";

// Draws the wall of bars into an element, without React, because the landing page runs none.
// Its look is in styles/live.css.

const NAMES: Record<Owner, string> = { mira: "Mira", dev: "Dev", ada: "Ada", you: "You" };
const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";
/** The value on a bar as tall as the wall. */
const FULL_VALUE = 200;
/** About how wide a name is, to put it on the left of a cursor that is near the right edge. */
const nameRoom = (name: string) => Math.min(60 + 11 * name.length, 190);

export interface LiveWall {
  /** The bars in play, for what the visitor types. */
  view: () => View;
  /** The name on the visitor's cursor; "You" when empty. */
  rename: (name: string) => void;
  /** Stops the scripted people; the visitor can still move the bars. */
  pause: (paused: boolean) => void;
  /** Takes the wall away again. */
  stop: () => void;
}

function div(className: string, owner?: Owner): HTMLDivElement {
  const node = document.createElement("div");
  node.className = className;
  if (owner !== undefined) node.dataset.owner = owner;
  return node;
}

export function createCursor(owner: Owner): { node: HTMLElement; label: HTMLElement } {
  const node = div("live-cursor", owner);
  const svgNamespace = "http://www.w3.org/2000/svg";
  const arrow = document.createElementNS(svgNamespace, "svg");
  arrow.setAttribute("viewBox", "0 0 24 28");
  arrow.setAttribute("width", "24");
  arrow.setAttribute("height", "28");
  const path = document.createElementNS(svgNamespace, "path");
  path.setAttribute("d", "M2 2v21l6-5 4 9 5-2-4-9 8-1z");
  arrow.append(path);
  const label = document.createElement("span");
  label.className = "live-name";
  label.textContent = NAMES[owner];
  node.append(arrow, label);
  return { node, label };
}

/**
 * Fills `area` with the bars of `world` and everyone's cursors, and keeps them moving while they
 * can be seen. With reduced motion nothing moves by itself. `cover` is what stands in front of the
 * wall: the bars behind it are left alone.
 */
export function startLiveWall(
  area: HTMLElement,
  world: World,
  cover: () => Element | null = () => null,
): LiveWall {
  const row = div("live-bars");
  const bars = world.bars.map(() => div("live-bar"));
  row.append(...bars);
  const cursors = {
    mira: createCursor("mira"),
    dev: createCursor("dev"),
    ada: createCursor("ada"),
    you: createCursor("you"),
  };
  const added = [row, ...Object.values(cursors).map(({ node }) => node)];
  area.append(...added);

  const reduced = matchMedia(REDUCED_MOTION);
  let view: View = { count: bars.length, first: 0 };
  let size = { width: 0, height: 0 };
  let paused = false;
  let seen = true;
  let frame = 0;
  let last = 0;

  function draw(): void {
    world.bars.forEach((bar, index) => {
      const node = bars[index];
      if (node === undefined) return;
      node.style.transform = `translateY(${((1 - bar.height) * size.height).toFixed(1)}px)`;
      if (node.dataset.owner !== (bar.owner ?? "")) node.dataset.owner = bar.owner ?? "";
      const value = bar.owner === null ? "" : String(Math.round(bar.target * FULL_VALUE));
      if (node.textContent !== value) node.textContent = value;
    });
    for (const at of [...world.people, { ...world.you, name: "you" as const }]) {
      const { node, label } = cursors[at.name];
      const x = at.x * size.width;
      node.style.transform = `translate(${x.toFixed(1)}px, ${((1 - at.y) * size.height).toFixed(1)}px)`;
      node.dataset.side = x > size.width - nameRoom(label.textContent) ? "left" : "right";
    }
  }

  function measure(): void {
    const box = area.getBoundingClientRect();
    size = { width: box.width, height: box.height };
    const count = bars.filter((node) => node.offsetWidth > 0).length;
    const front = cover()?.getBoundingClientRect();
    // On narrow screens the form is under the wall, not in front of it.
    const covers = front !== undefined && front.top < box.bottom && front.right < box.right - 1;
    const first = covers ? Math.ceil(((front.right - box.left) / box.width) * count) : 0;
    view = { count, first: Math.max(0, Math.min(first, count - 6)) };
    if (world.you.bar < view.first || world.you.bar >= count) world.you.bar = view.first + 2;
    if (reduced.matches) settle(world, view);
    draw();
  }

  function tick(now: number): void {
    // After a rest it goes on from where it was.
    const seconds = Math.min((now - (last || now)) / 1000, 0.1);
    last = now;
    advance(world, view, now, seconds, paused);
    draw();
    frame = requestAnimationFrame(tick);
  }

  /** Runs only where it can be seen and motion is welcome. */
  function run(): void {
    cancelAnimationFrame(frame);
    last = 0;
    if (seen && !document.hidden && !reduced.matches) frame = requestAnimationFrame(tick);
  }

  const listening = new AbortController();
  const { signal } = listening;
  area.addEventListener(
    "pointermove",
    (event) => {
      const box = area.getBoundingClientRect();
      world.pointer = {
        x: (event.clientX - box.left) / box.width,
        y: 1 - (event.clientY - box.top) / box.height,
      };
      if (!reduced.matches) return;
      // No frames run, so the pointer redraws the wall itself.
      advance(world, view, performance.now(), 0, true);
      for (const bar of world.bars) bar.height = bar.target;
      draw();
    },
    { signal },
  );
  const leave = () => {
    world.pointer = null;
  };
  area.addEventListener("pointerleave", leave, { signal });
  area.addEventListener("pointercancel", leave, { signal });
  document.addEventListener("visibilitychange", run, { signal });
  reduced.addEventListener(
    "change",
    () => {
      measure();
      run();
    },
    { signal },
  );
  const resized = new ResizeObserver(measure);
  resized.observe(area);
  // The landing page's header, 64 px high, stays in front of what scrolls by.
  const inView = new IntersectionObserver(
    (entries) => {
      seen = entries.at(-1)?.isIntersecting ?? true;
      run();
    },
    { rootMargin: "-65px 0px 0px" },
  );
  inView.observe(area);
  measure();
  run();

  return {
    view: () => view,
    rename: (name) => {
      cursors.you.label.textContent = name.trim() || NAMES.you;
      draw();
    },
    pause: (next) => {
      paused = next;
    },
    stop: () => {
      listening.abort();
      cancelAnimationFrame(frame);
      resized.disconnect();
      inView.disconnect();
      leave();
      for (const node of added) node.remove();
    },
  };
}
