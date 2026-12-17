import { openMeteoProvider } from "./openMeteo.js";
import type { ProviderRegistry } from "./providers.js";

/**
 * The providers the server calls, each on its fixed origins (SEC-10). Frankfurter (T039) adds its
 * entry here; until then a source for it is refused as not available yet.
 */
export const PROVIDERS: ProviderRegistry = {
  open_meteo: openMeteoProvider(),
};
