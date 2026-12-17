import { describe, expect, it } from "vitest";

import { setLiveSending } from "./mailbox-config.js";
import { env } from "../config.js";

describe("live sending configuration", () => {
  it("does not claim a runtime toggle is persistent or mutate .env", async () => {
    const original = env.ALLOW_LIVE_SENDING;
    const result = await setLiveSending(!original);

    expect(env.ALLOW_LIVE_SENDING).toBe(original);
    expect(result.success).toBe(false);
    expect(result.allowLiveSending).toBe(original);
  });
});
