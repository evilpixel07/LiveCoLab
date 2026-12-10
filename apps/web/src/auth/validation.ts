import { displayNameSchema, emailSchema, passwordSchema } from "@livecolab/shared";

// Client checks use the server's field schemas (PRD decisions D12, D13, and D14), so they
// accept and reject the same input with the same messages and mistakes show inline before a
// request. An empty field gets its own prompt. The server stays the authority and its
// `fields` errors are shown the same way.

type Check =
  { success: true } | { success: false; error: { issues: readonly { message: string }[] } };

function firstIssue(result: Check): string | undefined {
  return result.success ? undefined : result.error.issues[0]?.message;
}

export function checkEmail(value: string): string | undefined {
  if (value.trim() === "") return "Enter an email address.";
  return firstIssue(emailSchema.safeParse(value));
}

export function checkDisplayName(value: string): string | undefined {
  if (value.trim() === "") return "Enter a display name.";
  return firstIssue(displayNameSchema.safeParse(value));
}

export function checkPassword(value: string): string | undefined {
  if (value === "") return "Enter a password.";
  return firstIssue(passwordSchema.safeParse(value));
}
