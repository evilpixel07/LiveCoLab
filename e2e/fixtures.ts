import { test as base } from "@playwright/test";
import type { BrowserContext, Page } from "@playwright/test";

export interface Participant {
  context: BrowserContext;
  page: Page;
}

export interface TwoContexts {
  a: Participant;
  b: Participant;
}

/**
 * Adds `twoContexts`: two isolated browser contexts (separate cookies and storage),
 * each with one page, like two people on two machines. Both close after the test.
 */
export const test = base.extend<{ twoContexts: TwoContexts }>({
  twoContexts: async ({ browser }, use) => {
    const [contextA, contextB] = await Promise.all([browser.newContext(), browser.newContext()]);
    try {
      const [pageA, pageB] = await Promise.all([contextA.newPage(), contextB.newPage()]);
      await use({
        a: { context: contextA, page: pageA },
        b: { context: contextB, page: pageB },
      });
    } finally {
      await Promise.all([contextA.close(), contextB.close()]);
    }
  },
});

export { expect } from "@playwright/test";
