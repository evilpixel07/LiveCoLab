import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

// AES-256-GCM for credentials a future API provider may need (SEC-06, ARCHITECTURE.md section 7).
// Open-Meteo and Frankfurter need no key, so nothing is encrypted yet. A stored value is
// `version (1 byte) | nonce (12 bytes) | tag (16 bytes) | ciphertext`, with a new random nonce
// for every value. Keys, plaintexts, and stored values are never logged or sent to clients, and
// error messages never include them.

const VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const HEADER_BYTES = 1 + NONCE_BYTES + TAG_BYTES;

/** A 32-byte AES-256 key. Its value is not enumerable, so logging the object shows nothing. */
export class EncryptionKey {
  readonly #key: Buffer;

  private constructor(key: Buffer) {
    this.#key = key;
  }

  /**
   * Reads `DATA_ENCRYPTION_KEY`: base64 (standard or URL-safe) of exactly 32 bytes, such as
   * Render's `generateValue`. The error never repeats the value.
   */
  static fromBase64(text: string): EncryptionKey {
    const trimmed = text.trim();
    const valid = /^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed);
    const key = valid
      ? Buffer.from(
          trimmed,
          trimmed.includes("-") || trimmed.includes("_") ? "base64url" : "base64",
        )
      : null;
    if (key === null || key.length !== KEY_BYTES) {
      throw new Error("DATA_ENCRYPTION_KEY must be 32 random bytes, base64 encoded.");
    }
    return new EncryptionKey(key);
  }

  /** @internal The raw key, for this module's cipher calls only. */
  bytes(): Buffer {
    return this.#key;
  }

  toJSON(): string {
    return "[redacted]";
  }
}

/** Encrypts `plaintext` with a fresh random nonce. */
export function encryptSecret(plaintext: string, key: EncryptionKey): Buffer {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key.bytes(), nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.of(VERSION), nonce, cipher.getAuthTag(), ciphertext]);
}

/** Thrown when a stored value was changed, is malformed, or was encrypted with another key. */
export class DecryptionError extends Error {
  constructor() {
    super("The stored credential could not be decrypted.");
    this.name = "DecryptionError";
  }
}

/** Decrypts a value from `encryptSecret`; any change to it, or another key, fails. */
export function decryptSecret(stored: Uint8Array, key: EncryptionKey): string {
  const value = Buffer.from(stored);
  if (value.length < HEADER_BYTES || value[0] !== VERSION) throw new DecryptionError();
  const nonce = value.subarray(1, 1 + NONCE_BYTES);
  const tag = value.subarray(1 + NONCE_BYTES, HEADER_BYTES);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key.bytes(), nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(value.subarray(HEADER_BYTES)),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new DecryptionError();
  }
}
