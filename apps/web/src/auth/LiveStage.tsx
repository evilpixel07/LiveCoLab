import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { createWorld, slump, typed } from "../live/liveBars";
import { startLiveWall } from "../live/liveWall";
import type { LiveWall } from "../live/liveWall";

// Kept outside the component, so moving between sign-in and registration does not start it over.
const world = createWorld();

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
  const area = useRef<HTMLDivElement>(null);
  const wall = useRef<LiveWall | null>(null);
  const lastKeys = useRef(keys);
  const lastRefusals = useRef(refusals);

  // First, so that the effects below find the wall.
  useEffect(() => {
    if (area.current === null) return;
    const started = startLiveWall(area.current, world, () => coverRef.current);
    wall.current = started;
    return () => {
      started.stop();
      wall.current = null;
    };
  }, [coverRef]);

  useEffect(() => {
    wall.current?.rename(name);
  }, [name]);

  useEffect(() => {
    wall.current?.pause(paused);
  }, [paused]);

  useEffect(() => {
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (keys !== lastKeys.current && wall.current !== null && !still) {
      typed(world, wall.current.view());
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
      <div ref={area} className="live-wall" aria-hidden="true" />
    </div>
  );
}
