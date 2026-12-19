import { frankfurterProvider } from "./frankfurter.js";
import { openMeteoProvider } from "./openMeteo.js";
import type { ProviderRegistry } from "./providers.js";

/** The providers the server calls, each on its fixed origins (SEC-10). */
export const PROVIDERS: ProviderRegistry = {
  open_meteo: openMeteoProvider(),
  frankfurter: frankfurterProvider(),
};

/** Every provider on one origin, for the end-to-end suite's mock (`Config.testApiOrigin`). */
export function providersAt(origin: string): ProviderRegistry {
  return {
    open_meteo: openMeteoProvider({ forecastOrigin: origin, archiveOrigin: origin }),
    frankfurter: frankfurterProvider({ origin }),
  };
}
