// Test fixtures shared by the server and web tests. Not part of the app bundles.

export interface EmailFixture {
  input: string;
  /** The stored address when accepted, or null when rejected. */
  accepted: string | null;
}

/** An address of exactly `length` characters: a 64-character local part and long labels. */
export function emailOfLength(length: number): string {
  const last = length - 64 - 1 - 63 - 1 - 63 - 1 - ".test".length;
  return `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(last)}.test`;
}

const email254 = emailOfLength(254);

/** Emails that the server and the client must both accept or both reject. */
export const EMAIL_FIXTURES: readonly EmailFixture[] = [
  { input: "ada@example.com", accepted: "ada@example.com" },
  { input: "  ada@example.com  ", accepted: "ada@example.com" },
  { input: "Ada.Lovelace@Example.COM", accepted: "ada.lovelace@example.com" },
  { input: email254, accepted: email254 },
  { input: `  ${email254.toUpperCase()}  `, accepted: email254 },
  { input: emailOfLength(255), accepted: null },
  { input: "ada.example.com", accepted: null },
  { input: "ada@", accepted: null },
  { input: "@example.com", accepted: null },
  { input: "ada@@example.com", accepted: null },
  { input: "ada lovelace@example.com", accepted: null },
  { input: "ada@example.c", accepted: null },
  { input: "ada..lovelace@example.com", accepted: null },
  { input: "   ", accepted: null },
  { input: "", accepted: null },
];
