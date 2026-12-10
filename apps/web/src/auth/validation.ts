// Client checks with the server's limits and messages (PRD decisions D12 and D13), so most
// mistakes show inline before a request. The server stays the authority and its `fields`
// errors are shown the same way.

export function checkEmail(value: string): string | undefined {
  const email = value.trim();
  if (email === "") return "Enter an email address.";
  if (email.length > 254) return "Use an email address of at most 254 characters.";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return "Enter a valid email address.";
  return undefined;
}

export function checkDisplayName(value: string): string | undefined {
  const name = value.trim();
  if (name === "") return "Enter a display name.";
  if (name.length < 3) return "Use a display name of at least 3 characters.";
  if (name.length > 80) return "Use a display name of at most 80 characters.";
  return undefined;
}

export function checkPassword(value: string): string | undefined {
  if (value === "") return "Enter a password.";
  if (value.length < 8) return "Use at least 8 characters.";
  if (value.length > 256) return "Use a password of at most 256 characters.";
  return undefined;
}
