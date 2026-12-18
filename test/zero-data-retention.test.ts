import { createRouterTransport } from "@connectrpc/connect";
import { describe, expect, it } from "vitest";

import { TenkiSandbox } from "../src/client.js";
import { SandboxService, SessionState } from "../src/internal/proto/tenki/sandbox/v1/sandbox_pb.js";

describe("zero data retention", () => {
  it.each([undefined, false, true])("maps capability %s and refreshes it", async (zeroDataRetention) => {
    let enabled = zeroDataRetention;
    const client = new TenkiSandbox({
      authToken: "tk_SYNTHETIC_CANARY_NOT_A_CREDENTIAL",
      transport: createRouterTransport((router) =>
        router.service(SandboxService, {
          getSession: () => ({ session: { id: "session", state: SessionState.RUNNING, zeroDataRetention: enabled } }),
        }),
      ),
    });
    const session = await client.get("session");
    expect(session.zeroDataRetention).toBe(zeroDataRetention ?? false);
    expect(session.toJSON().zeroDataRetention).toBe(zeroDataRetention ?? false);
    enabled = !zeroDataRetention;
    await session.refresh();
    expect(session.zeroDataRetention).toBe(enabled);
  });
});
