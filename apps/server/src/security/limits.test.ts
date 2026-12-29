import {
  API_SOURCE_CREATE_RATE_LIMIT,
  CHAT_RATE_LIMIT,
  CURSOR_RATE_LIMIT,
  OP_RATE_LIMIT,
  UPLOAD_RATE_LIMIT,
} from "@livecolab/shared";
import { expect, it } from "vitest";
import { AUTH_RATE_LIMITS } from "../auth/routes.js";
import { DEMO_MAX_GUESTS } from "../demo/model.js";
import { DEMO_RATE_LIMIT } from "../demo/routes.js";
import { SHARED_VIEW_RATE_LIMIT } from "../share/publicRoutes.js";

// The limits of ARCHITECTURE.md section 7 as the server runs with them (V-SEC-07-1). That each is
// enforced at its edge is tested where it lives: auth/ratelimit, ops/pipeline, socket/presence,
// chat/chat, import/csv, connectors/refresh and framework, invites, share/links and public.
it("the limits the server runs with are the documented ones", () => {
  const minute = 60_000;
  expect(AUTH_RATE_LIMITS).toEqual({
    loginFailuresPerIpAndEmail: { max: 5, timeWindowMs: minute },
    loginPerIp: { max: 20, timeWindowMs: minute },
    registerPerIp: { max: 5, timeWindowMs: 60 * minute },
  });
  expect(DEMO_RATE_LIMIT).toEqual({ max: 10, timeWindowMs: 60 * minute });
  expect(DEMO_MAX_GUESTS).toBe(200);
  expect(OP_RATE_LIMIT).toEqual({ burst: 30, perSecond: 10 });
  expect(CURSOR_RATE_LIMIT.perSecond).toBe(20);
  expect(CHAT_RATE_LIMIT).toEqual({ max: 5, windowMs: 10_000 });
  expect(UPLOAD_RATE_LIMIT).toEqual({ burst: 10, perSecond: 10 / 3600 });
  expect(API_SOURCE_CREATE_RATE_LIMIT.burst).toBe(20);
  expect(SHARED_VIEW_RATE_LIMIT).toEqual({ max: 60, timeWindowMs: minute });
});
