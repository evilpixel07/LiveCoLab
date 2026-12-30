import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { MAX_BARS, advance, createWorld, settle, slump, typed } from "./liveBars";
import type { Owner, View } from "./liveBars";

// Kept outside the component, so moving between sign-in and registration does not start it over.
const world = createWorld();

const PEOPLE: readonly Owner[] = ["mira", "dev", "ada", "you"];
const NAMES: Record<Exclude<Owner, "you">, string> = { mira: "Mira", dev: "Dev", ada: "Ada" };
const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";
/** The value on a bar as tall as the wall. */
const FULL_VALUE = 200;
/** About how wide a name is, to put it on the left of a cursor that is near the right edge. */
const nameRoom = (name: string) => Math.min(60 + 9 * name.length, 190);

/**
 * The page behind the form as a live session: scripted people push bars around, and the visitor is
 * one of them. Their pointer moves the bars, each key they type (`keys`) paints another one, and
 * their cursor carries `name`. The picture is decorative; the form works without it.
 */
export function LiveStage({
  headline,
  line,
  name,
  keys,
  busy,
  refusals,
  coverRef,
}: {
  headline: string;
  line: string;
  name: string;
  keys: number;
  /** The form is on its way: a wave runs through the bars. */
  busy: boolean;
  /** How often the form was refused: each time the bars slump. */
  refusals: number;
  /** The form, which covers some of the bars on wide screens. */
  coverRef: RefObject<HTMLElement | null>;
}) {
  const [paused, setPaused] = useState(false);
  const wall = useRef<HTMLDivElement>(null);
  const bars = useRef<(HTMLDivElement | null)[]>([]);
  const cursors = useRef(new Map<Owner, HTMLDivElement>());
  const view = useRef<View>({ count: MAX_BARS, first: 0 });
  const pausedNow = useRef(paused);
  /** Without motion no frames run, so the pointer redraws the wall itself. */
  const redraw = useRef<() => void>(() => undefined);
  const lastKeys = useRef(keys);
  const lastRefusals = useRef(refusals);

  useEffect(() => {
    pausedNow.current = paused;
  }, [paused]);

  useEffect(() => {
    if (keys !== lastKeys.current && !window.matchMedia(REDUCED_MOTION).matches) {
      typed(world, view.current);
    }
    lastKeys.current = keys;
  }, [keys]);

  useEffect(() => {
    world.busy = busy;
  }, [busy]);

  useEffect(() => {
    if (refusals !== lastRefusals.current) slump(world, performance.now());
    lastRefusals.current = refusals;
  }, [refusals]);

  useEffect(() => {
    const element = wall.current;
    if (element === null) return;
    const area = element;
    let size = { width: 0, height: 0 };

    function draw() {
      world.bars.forEach((bar, index) => {
        const node = bars.current[index];
        if (!node) return;
        node.style.transform = `translateY(${((1 - bar.height) * size.height).toFixed(1)}px)`;
        if (node.dataset.owner !== (bar.owner ?? "")) node.dataset.owner = bar.owner ?? "";
        const value = bar.owner === null ? "" : String(Math.round(bar.target * FULL_VALUE));
        if (node.textContent !== value) node.textContent = value;
      });
      for (const at of [...world.people, { ...world.you, name: "you" as const }]) {
        const node = cursors.current.get(at.name);
        if (node === undefined) continue;
        const x = at.x * size.width;
        node.style.transform = `translate(${x.toFixed(1)}px, ${((1 - at.y) * size.height).toFixed(1)}px)`;
        node.dataset.side = x > size.width - nameRoom(node.textContent) ? "left" : "right";
      }
    }

    function measure() {
      const box = area.getBoundingClientRect();
      size = { width: box.width, height: box.height };
      const count = bars.current.filter((node) => node && node.offsetWidth > 0).length;
      const cover = coverRef.current?.getBoundingClientRect();
      // On narrow screens the form is under the wall, not in front of it.
      const covers = cover !== undefined && cover.top < box.bottom && cover.right < box.right - 1;
      const first = covers ? Math.ceil(((cover.right - box.left) / box.width) * count) : 0;
      view.current = { count, first: Math.min(first, count - 6) };
      if (world.you.bar < view.current.first || world.you.bar >= count) {
        world.you.bar = view.current.first + 2;
      }
      if (reduced.matches) settle(world, view.current);
      draw();
    }

    const reduced = window.matchMedia(REDUCED_MOTION);
    let frame = 0;
    let last = 0;
    function tick(now: number) {
      // A tab that was hidden goes on from where it was.
      const seconds = Math.min((now - (last || now)) / 1000, 0.1);
      last = now;
      advance(world, view.current, now, seconds, pausedNow.current);
      draw();
      frame = requestAnimationFrame(tick);
    }
    function start() {
      cancelAnimationFrame(frame);
      last = 0;
      measure();
      if (!reduced.matches) frame = requestAnimationFrame(tick);
    }
    redraw.current = () => {
      if (!reduced.matches) return;
      advance(world, view.current, performance.now(), 0, true);
      for (const bar of world.bars) bar.height = bar.target;
      draw();
    };
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    reduced.addEventListener("change", start);
    start();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      reduced.removeEventListener("change", start);
      world.pointer = null;
    };
  }, [coverRef]);

  return (
    <div className="live-stage">
      <div className="live-words">
        <p className="live-headline">{headline}</p>
        <p className="live-line">{line}</p>
        <p className="live-controls">
          <span className="live-note">Mira, Dev, and Ada are scripted.</span>
          <button type="button" className="live-pause" onClick={() => setPaused((now) => !now)}>
            {paused ? "Play" : "Pause"}
            <span className="visually-hidden"> the picture</span>
          </button>
        </p>
      </div>
      <div
        ref={wall}
        className="live-wall"
        aria-hidden="true"
        onPointerMove={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          world.pointer = {
            x: (event.clientX - box.left) / box.width,
            y: 1 - (event.clientY - box.top) / box.height,
          };
          redraw.current();
        }}
        onPointerLeave={() => {
          world.pointer = null;
        }}
        onPointerCancel={() => {
          world.pointer = null;
        }}
      >
        <div className="live-bars">
          {world.bars.map((_bar, index) => (
            <div
              key={index}
              className="live-bar"
              ref={(node) => {
                bars.current[index] = node;
              }}
            />
          ))}
        </div>
        {PEOPLE.map((person) => (
          <div
            key={person}
            className="live-cursor"
            data-owner={person}
            ref={(node) => {
              if (node === null) cursors.current.delete(person);
              else cursors.current.set(person, node);
            }}
          >
            <svg viewBox="0 0 24 28" width="24" height="28" focusable="false">
              <path d="M2 2v21l6-5 4 9 5-2-4-9 8-1z" />
            </svg>
            <span className="live-name">
              {person === "you" ? name.trim() || "You" : NAMES[person]}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
