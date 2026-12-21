import { describe, expect, it } from "vitest";
import { createId, createIdGenerator } from "../src/index.js";

describe("createIdGenerator", () => {
  it("produces valid UUIDv7 values that carry the timestamp", () => {
    const id = createIdGenerator(() => 0x0123456789ab)();
    expect(id).toMatch(/^01234567-89ab-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("stays unique and ordered within one millisecond and when the clock steps back", () => {
    let now = 1_800_000_000_000;
    const next = createIdGenerator(() => now);
    const ids: string[] = [];
    for (let index = 0; index < 10_000; index += 1) {
      if (index === 9_000) now -= 5_000;
      ids.push(next());
    }
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("uses the real clock by default", () => {
    const timestamp = Number.parseInt(createId().replaceAll("-", "").slice(0, 12), 16);
    expect(Math.abs(Date.now() - timestamp)).toBeLessThan(1_000);
  });
});
