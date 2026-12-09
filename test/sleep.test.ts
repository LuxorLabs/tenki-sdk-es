import { getEventListeners } from "node:events";
import { describe, expect, it } from "vitest";

import { sleep } from "../src/sleep.js";

describe("sleep", () => {
  it("leaves no abort listener on the caller's signal once it resolves", async () => {
    const controller = new AbortController();

    for (let i = 0; i < 3; i++) await sleep(1, controller.signal);

    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });
});
