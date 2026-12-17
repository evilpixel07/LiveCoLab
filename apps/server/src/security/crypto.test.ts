import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import { inspect } from "node:util";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { DecryptionError, EncryptionKey, decryptSecret, encryptSecret } from "./crypto.js";

// AES-256-GCM for stored API credentials (V-SEC-06-1): values round-trip, any change to a stored
// value or another key fails, and the key never shows in logs, JSON, or error messages. Keys are
// random per run; none is written into the tests.

const keyText = randomBytes(32).toString("base64");
const key = EncryptionKey.fromBase64(keyText);
const keyHex = Buffer.from(keyText, "base64").toString("hex");

describe("encryptSecret and decryptSecret", () => {
  it("round-trips, with a fresh nonce for every value", () => {
    for (const secret of ["", "api-key-123", "ünïcødé 🔑", "x".repeat(10_000)]) {
      const stored = encryptSecret(secret, key);
      expect(decryptSecret(stored, key)).toBe(secret);
      expect(stored.includes(Buffer.from(secret, "utf8")) && secret !== "").toBe(false);
    }
    const a = encryptSecret("same", key);
    const b = encryptSecret("same", key);
    expect(a.equals(b)).toBe(false);
    expect(a.subarray(1, 13).equals(b.subarray(1, 13))).toBe(false);
  });

  it("fails on any changed byte, a truncated value, or another key", () => {
    const stored = encryptSecret("a credential", key);
    for (let index = 0; index < stored.length; index += 1) {
      const tampered = Buffer.from(stored);
      tampered[index] = (tampered[index] ?? 0) ^ 0x01;
      expect(() => decryptSecret(tampered, key), `byte ${index}`).toThrow(DecryptionError);
    }
    expect(() => decryptSecret(stored.subarray(0, stored.length - 1), key)).toThrow(
      DecryptionError,
    );
    expect(() => decryptSecret(stored.subarray(0, 20), key)).toThrow(DecryptionError);
    const other = EncryptionKey.fromBase64(randomBytes(32).toString("base64"));
    expect(() => decryptSecret(stored, other)).toThrow(DecryptionError);
    expect(() => decryptSecret(stored, other)).toThrow(
      "The stored credential could not be decrypted.",
    );
  });
});

describe("the key", () => {
  it("never appears in logs, JSON, inspection, or errors", async () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString("utf8"));
        done();
      },
    });
    // The server's own logger (Fastify's pino), writing to a capture.
    const app = Fastify({ logger: { stream: sink } });
    app.log.info({ key, config: { dataEncryptionKey: key } }, "config loaded");
    await app.close();
    let error = "";
    try {
      decryptSecret(Buffer.alloc(40), key);
    } catch (err) {
      error = `${String(err)} ${inspect(err)}`;
    }
    const outputs = [lines.join(""), JSON.stringify({ key }), inspect(key), String(key), error];
    expect(lines.join("")).toContain("[redacted]");
    for (const output of outputs) {
      expect(output).not.toContain(keyText);
      expect(output).not.toContain(keyHex);
    }
  });
});
