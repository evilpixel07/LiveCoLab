import { z } from "zod";
import { isSavable, UNSAVABLE_TEXT } from "./text.js";

// Registration and sign-in field rules (PRD decisions D12 and D13). The server's request
// schemas and the web app's inline checks both use these, so they accept and reject the same
// input with the same messages.

/** Trimmed and lowercased, at most 254 characters, and a valid address. */
export const emailSchema = z
  .string({ error: "Enter an email address." })
  .trim()
  .toLowerCase()
  .max(254, { error: "Use an email address of at most 254 characters." })
  .pipe(z.email({ error: "Enter a valid email address." }));

/** Trimmed, 3 to 80 characters. */
export const displayNameSchema = z
  .string({ error: "Enter a display name." })
  .trim()
  .min(3, { error: "Use a display name of at least 3 characters." })
  .max(80, { error: "Use a display name of at most 80 characters." })
  .refine(isSavable, UNSAVABLE_TEXT);

/** 8 to 256 characters, not trimmed. */
export const passwordSchema = z
  .string({ error: "Enter a password." })
  .min(8, { error: "Use at least 8 characters." })
  .max(256, { error: "Use a password of at most 256 characters." });
