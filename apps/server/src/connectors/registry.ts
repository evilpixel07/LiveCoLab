import { frankfurterProvider } from "./frankfurter.js";
import { openMeteoProvider } from "./openMeteo.js";
import type { ProviderRegistry } from "./providers.js";

/** The providers the server calls, each on its fixed origins (SEC-10). */
export const PROVIDERS: ProviderRegistry = {
  open_meteo: openMeteoProvider(),
  frankfurter: frankfurterProvider(),
};
