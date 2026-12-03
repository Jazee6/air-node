import * as v from "valibot";
import { describe, expect, it } from "vitest";
import { Envelope } from "./index.ts";

describe("Envelope", () => {
  it("accepts a message with type and id and keeps extra fields", () => {
    const msg = v.parse(Envelope, { type: "hello", id: "1", revision: 3 });
    expect(msg).toEqual({ type: "hello", id: "1", revision: 3 });
  });

  it("rejects a message without type", () => {
    expect(v.safeParse(Envelope, { id: "1" }).success).toBe(false);
  });
});
