import { createCipheriv, createDecipheriv, createSecretKey, randomBytes, type KeyObject } from "node:crypto";
import { VaultConfigError, VaultDecryptionError } from "../errors.js";

const ALGORITHM = "aes-256-gcm";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,32}$/;

export interface CryptoVaultOptions {
  /** 32 bytes as 64 hex characters, as base64, or as a raw Buffer. */
  masterKey: string | Buffer;
  /** Names the active key inside every payload it produces. Defaults to `v1`. */
  keyId?: string;
  /** Other keys that may still be needed to decrypt, by key id. Never used to encrypt. */
  previousKeys?: Readonly<Record<string, string | Buffer>>;
}

/**
 * AES-256-GCM encryption for everything sensitive that reaches disk.
 *
 * The additional authenticated data (AAD) names the row a payload belongs to. Copying
 * the ciphertext of one profile onto another therefore fails to decrypt.
 *
 * Payload format: `keyId:iv:authTag:ciphertext`, with the last three in base64.
 */
export class CryptoVault {
  readonly keyId: string;
  readonly #keys: ReadonlyMap<string, KeyObject>;
  readonly #activeKey: KeyObject;

  constructor(options: CryptoVaultOptions) {
    this.keyId = assertKeyId(options.keyId ?? "v1");
    this.#activeKey = createSecretKey(parseMasterKey(options.masterKey));

    const keys = new Map<string, KeyObject>([[this.keyId, this.#activeKey]]);
    for (const [id, key] of Object.entries(options.previousKeys ?? {})) {
      assertKeyId(id);
      if (keys.has(id)) {
        throw new VaultConfigError(`Vault key id "${id}" is configured more than once`);
      }
      keys.set(id, createSecretKey(parseMasterKey(key)));
    }
    this.#keys = keys;
  }

  encrypt(plaintext: string, aad: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, this.#activeKey, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(encodeAad(aad));
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return [
      this.keyId,
      iv.toString("base64"),
      cipher.getAuthTag().toString("base64"),
      ciphertext.toString("base64"),
    ].join(":");
  }

  decrypt(payload: string, aad: string): string {
    const parts = payload.split(":");
    const [keyId, ivPart, tagPart, ciphertextPart] = parts;
    if (
      parts.length !== 4 ||
      keyId === undefined ||
      ivPart === undefined ||
      tagPart === undefined ||
      ciphertextPart === undefined
    ) {
      throw new VaultDecryptionError("Encrypted payload is malformed");
    }

    const key = this.#keys.get(keyId);
    if (key === undefined) {
      throw new VaultDecryptionError("Encrypted payload uses a key id this vault does not have");
    }

    const iv = decodeBase64(ivPart);
    const tag = decodeBase64(tagPart);
    // Node accepts GCM tags as short as 4 bytes, which would make forgery practical.
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
      throw new VaultDecryptionError("Encrypted payload is malformed");
    }

    const ciphertext = decodeBase64(ciphertextPart);
    const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(encodeAad(aad));
    decipher.setAuthTag(tag);
    try {
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    } catch (cause) {
      throw new VaultDecryptionError(
        "Encrypted payload failed authentication: it was modified, belongs to another record, or used another key",
        { cause },
      );
    }
  }

  /** True if the payload was encrypted with a key other than the active one. */
  needsRotation(payload: string): boolean {
    return !payload.startsWith(`${this.keyId}:`);
  }
}

/** Parses a 32-byte key from hex, base64 or raw bytes. Errors never include the input. */
export function parseMasterKey(input: string | Buffer): Buffer {
  const key = typeof input === "string" ? decodeKeyText(input.trim()) : Buffer.from(input);
  if (key.length !== KEY_BYTES) {
    throw new VaultConfigError(
      `Vault master key must be exactly ${KEY_BYTES} bytes (64 hex characters or base64), got ${key.length}`,
    );
  }
  return key;
}

function decodeKeyText(text: string): Buffer {
  // Checked first because 64 hex characters are also valid base64, for 48 other bytes.
  if (/^[0-9a-f]{64}$/i.test(text)) return Buffer.from(text, "hex");
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) return Buffer.from(text, "base64");
  throw new VaultConfigError("Vault master key must be 64 hex characters or base64");
}

function assertKeyId(id: string): string {
  if (!KEY_ID_PATTERN.test(id)) {
    throw new VaultConfigError("Vault key id must be 1 to 32 letters, digits, dots, dashes or underscores");
  }
  return id;
}

function encodeAad(aad: string): Buffer {
  if (aad.length === 0) {
    throw new VaultConfigError("Vault AAD must not be empty: it binds a payload to its record");
  }
  return Buffer.from(aad, "utf8");
}

/** Buffer.from ignores invalid characters, so a round trip is needed to reject altered input. */
function decodeBase64(text: string): Buffer {
  const bytes = Buffer.from(text, "base64");
  if (bytes.toString("base64") !== text) {
    throw new VaultDecryptionError("Encrypted payload is malformed");
  }
  return bytes;
}
