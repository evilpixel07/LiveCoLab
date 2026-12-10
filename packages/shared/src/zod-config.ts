import { z } from "zod";

// Zod compiles object schemas with `new Function` when it can, and probes for that ability as
// each object schema is built. The app's CSP has no 'unsafe-eval', so in the browser the probe
// is reported as a `script-src` violation even though Zod catches the error. Jitless mode skips
// the probe. It applies to the server too, which only loses Zod's compiled fast path for objects.
// Imported first by the package entry, so it runs before any schema is built.
z.config({ jitless: true });
