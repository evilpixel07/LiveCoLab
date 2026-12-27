import { renderToStaticMarkup } from "react-dom/server";
import { LandingPage } from "./LandingPage";

/** The landing page's HTML, written into landing.html when the web app is built. */
export function renderLanding(): string {
  return renderToStaticMarkup(<LandingPage />);
}
