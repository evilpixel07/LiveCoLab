import { getJson } from "../lib/api";
import { startLiveWall } from "../live/liveWall";
import { openingWorld } from "./wall";

/** Someone already signed in gets the way to their workspace instead of the account buttons. */
async function showAccountActions(): Promise<void> {
  const { status } = await getJson("/api/auth/me");
  if (status !== 200) return;
  for (const link of document.querySelectorAll<HTMLElement>("[data-for]")) {
    link.hidden = link.dataset.for !== "member";
  }
}

// Without an answer the page stays as it is: Sign in also leads a signed-in visitor onward.
showAccountActions().catch(() => undefined);

/** Brings the hero's wall to life; for people who ask for less motion only they move it. */
function showWall(): void {
  const area = document.querySelector<HTMLElement>(".landing-wall");
  const button = document.querySelector<HTMLButtonElement>(".landing-scripted .live-pause");
  if (area === null || button === null) return;
  const wall = startLiveWall(area, openingWorld());
  let paused = false;
  button.addEventListener("click", () => {
    paused = !paused;
    button.textContent = paused ? "Play" : "Pause";
    wall.pause(paused);
  });
  button.hidden = false;
}

showWall();

/**
 * Loads the 3D scene once the page is up. The still pictures stay where it cannot run or does not
 * load, and for people who ask for less motion: they are the scene's settled frames.
 */
function showScene(): void {
  const lessMotion = matchMedia("(prefers-reduced-motion: reduce)");
  let stop: (() => void) | undefined;
  let loading = false;
  const update = async () => {
    if (lessMotion.matches) {
      stop?.();
      stop = undefined;
      return;
    }
    if (loading || stop !== undefined) return;
    loading = true;
    try {
      const { startScene } = await import("./scene");
      // The setting may have changed while the scene was loading.
      if (!lessMotion.matches) stop = startScene();
    } finally {
      loading = false;
    }
  };
  const start = () => void update().catch(() => undefined);
  lessMotion.addEventListener("change", start);
  start();
}

const hasWebGl = document.createElement("canvas").getContext("webgl2") !== null;
if (hasWebGl) {
  if (document.readyState === "complete") showScene();
  else window.addEventListener("load", showScene, { once: true });
}
