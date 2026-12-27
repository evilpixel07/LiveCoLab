import { getJson } from "../lib/api";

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
