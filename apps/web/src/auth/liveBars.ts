// The moving part of the sign-in and registration screens: a wall of bars that scripted people and
// the visitor push up and down. Heights and positions are fractions of the wall (0 to 1, up from
// its foot), so nothing here depends on the size of the screen.

export type Owner = "mira" | "dev" | "ada" | "you";

export interface Bar {
  height: number;
  speed: number;
  target: number;
  /** Who moved it last; it wears their color. */
  owner: Owner | null;
}

export interface Person {
  name: Exclude<Owner, "you">;
  x: number;
  y: number;
  bar: number;
  step: "walk" | "drag" | "rest";
  from: { x: number; y: number };
  to: { x: number; y: number };
  startedAt: number;
  lasts: number;
}

export interface World {
  bars: Bar[];
  people: Person[];
  you: { x: number; y: number; bar: number };
  /** The visitor's bars, oldest first. */
  yours: number[];
  /** The visitor's pointer on the wall, or null while it is elsewhere. */
  pointer: { x: number; y: number } | null;
  /** A form is being sent. */
  busy: boolean;
  slumpUntil: number;
}

export const MAX_BARS = 24;
const LOWEST = 0.1;
const STIFFNESS = 170;
const DAMPING = 15;
/** How long the bars stay down after a refused form. */
const SLUMP_MS = 450;
/** How many bars stay the visitor's, so that the others' colors are not lost. */
const YOURS_AT_MOST = 8;

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const between = (random: () => number, low: number, high: number) => low + (high - low) * random();
const ease = (t: number) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);

/** Which bars are in play: how many are shown, and the first one the form does not cover. */
export interface View {
  count: number;
  first: number;
}

/** Where a cursor holds a bar: near its right edge, clear of the value in its middle. */
const grip = (bar: number, { count }: View) => (bar + 0.84) / count;

export function createWorld(): World {
  const bars = Array.from({ length: MAX_BARS }, (_, index): Bar => {
    const height = 0.38 + 0.16 * Math.sin(index * 0.9) + 0.12 * Math.sin(index * 2.3);
    return { height, speed: 0, target: height, owner: null };
  });
  const people = (["mira", "dev", "ada"] as const).map((name, index): Person => {
    const bar = [13, 18, 22][index] ?? 13;
    const at = { x: grip(bar, { count: MAX_BARS, first: 0 }), y: bars[bar]?.height ?? 0 };
    return { name, ...at, bar, step: "rest", from: at, to: at, startedAt: 0, lasts: 300 * index };
  });
  return {
    bars,
    people,
    you: { x: 0.65, y: 0.5, bar: 15 },
    yours: [],
    pointer: null,
    busy: false,
    slumpUntil: 0,
  };
}

function push(world: World, bar: number, target: number, owner: Owner): void {
  const pushed = world.bars[bar];
  if (pushed === undefined) return;
  pushed.target = clamp(target, LOWEST, 1);
  pushed.owner = owner;
  if (owner !== "you" || world.yours.at(-1) === bar) return;
  world.yours = [...world.yours.filter((mine) => mine !== bar), bar];
  if (world.yours.length <= YOURS_AT_MOST) return;
  const oldest = world.bars[world.yours.shift() ?? bar];
  if (oldest?.owner === "you") oldest.owner = null;
}

/** Every key the visitor types moves them one bar on, and that bar becomes theirs. */
export function typed(world: World, view: View, random: () => number = Math.random): void {
  const next = world.you.bar + 1;
  world.you.bar = next >= view.count || next < view.first ? view.first : next;
  push(world, world.you.bar, between(random, 0.35, 0.95), "you");
}

/** Drops every bar for a moment, after a refused form. */
export function slump(world: World, now: number): void {
  world.slumpUntil = now + SLUMP_MS;
}

/** Puts everyone on a bar of their own without moving anything, for reduced motion. */
export function settle(world: World, view: View): void {
  const shown = view.count - view.first;
  world.people.forEach((person, index) => {
    person.bar = view.first + Math.floor((shown * (2 * index + 1)) / 7);
    push(world, person.bar, 0.6 + 0.12 * index, person.name);
  });
  world.you.bar = view.first + Math.floor((shown * 6) / 7);
  push(world, world.you.bar, 0.55, "you");
  for (const bar of world.bars) bar.height = bar.target;
  for (const at of [...world.people, world.you]) {
    at.x = grip(at.bar, view);
    at.y = world.bars[at.bar]?.height ?? 0;
  }
}

function act(world: World, person: Person, view: View, now: number, random: () => number): void {
  const t = clamp((now - person.startedAt) / person.lasts, 0, 1);
  person.x = person.from.x + (person.to.x - person.from.x) * ease(t);
  person.y = person.from.y + (person.to.y - person.from.y) * ease(t);
  if (person.step === "drag") push(world, person.bar, person.y, person.name);
  if (t < 1) return;

  person.from = { x: person.x, y: person.y };
  person.startedAt = now;
  if (person.step === "rest") {
    const taken = new Set([world.you.bar, ...world.people.map(({ bar }) => bar)]);
    let bar = view.first + Math.floor(random() * (view.count - view.first));
    while (taken.has(bar)) bar = bar + 1 >= view.count ? view.first : bar + 1;
    person.bar = bar;
    person.to = { x: grip(bar, view), y: world.bars[bar]?.height ?? 0 };
    person.step = "walk";
    person.lasts = between(random, 450, 900);
  } else if (person.step === "walk") {
    person.to = { x: person.x, y: between(random, 0.2, 1) };
    person.step = "drag";
    person.lasts = between(random, 350, 700);
  } else {
    person.to = person.from;
    person.step = "rest";
    person.lasts = between(random, 200, 1100);
  }
}

/** Moves the wall on by `seconds`. While `paused` only what the visitor does moves it. */
export function advance(
  world: World,
  view: View,
  now: number,
  seconds: number,
  paused: boolean,
  random: () => number = Math.random,
): void {
  if (!paused) for (const person of world.people) act(world, person, view, now, random);

  const { you, pointer } = world;
  if (pointer !== null) {
    you.bar = clamp(Math.floor(pointer.x * view.count), 0, view.count - 1);
    push(world, you.bar, pointer.y, "you");
    you.x = pointer.x;
    you.y = pointer.y;
  } else {
    const pull = 1 - Math.exp(-12 * seconds);
    you.x += (grip(you.bar, view) - you.x) * pull;
    you.y += ((world.bars[you.bar]?.height ?? 0) - you.y) * pull;
  }

  // Short steps keep the springs stable when a frame comes late.
  const steps = Math.max(1, Math.ceil(seconds / 0.016));
  const step = seconds / steps;
  world.bars.forEach((bar, index) => {
    let target = bar.target;
    if (now < world.slumpUntil) target = LOWEST / 2;
    else if (world.busy && !paused) {
      target = 0.5 + 0.35 * Math.sin(now / 160 - index * 0.55);
    }
    for (let i = 0; i < steps; i += 1) {
      bar.speed += ((target - bar.height) * STIFFNESS - bar.speed * DAMPING) * step;
      bar.height += bar.speed * step;
    }
  });
}
