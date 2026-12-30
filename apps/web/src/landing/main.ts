import { getJson } from "../lib/api";
import { startLiveWall } from "../live/liveWall";
import { createDataset } from "./dataset";
import { find } from "./plot";
import { startComments } from "./tryComments";
import { startImport } from "./tryImport";
import { startTogether } from "./tryTogether";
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
  const button = find<HTMLButtonElement>(document, ".landing-scripted .live-pause");
  const wall = startLiveWall(find(document, ".landing-wall"), openingWorld());
  let paused = false;
  button.addEventListener("click", () => {
    paused = !paused;
    button.textContent = paused ? "Play" : "Pause";
    wall.pause(paused);
  });
  button.hidden = false;
}

showWall();
const data = createDataset();
startImport(find(document, "#import"), data);
startTogether(find(document, "#collaborate"), data);
startComments(find(document, "#annotate"), data);
// Shows what only works from here on.
document.body.classList.add("landing-ready");
