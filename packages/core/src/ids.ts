import { randomBytes, randomInt } from "node:crypto";
import type { Clock } from "./types.js";

const MAX_COUNTER = 0xfff;

/**
 * Creates UUIDv7 ids (RFC 9562) that sort in creation order. The 12 bits after the
 * timestamp are a counter, so ids made within the same millisecond keep their order too.
 */
export function createIdGenerator(clock: Clock = Date.now): () => string {
  let lastMs = 0;
  let counter = 0;

  return () => {
    const nowMs = clock();
    if (nowMs > lastMs) {
      lastMs = nowMs;
      counter = randomInt(MAX_COUNTER >> 2);
    } else if (counter < MAX_COUNTER) {
      counter += 1;
    } else {
      lastMs += 1;
      counter = 0;
    }

    const bytes = randomBytes(16);
    bytes.writeUIntBE(lastMs, 0, 6);
    bytes.writeUInt16BE(0x7000 | counter, 6);
    bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
    const hex = bytes.toString("hex");
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
  };
}

export const createId = createIdGenerator();
