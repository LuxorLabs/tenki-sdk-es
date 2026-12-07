import { create } from "@bufbuild/protobuf";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TenkiSandbox } from "../src/client.js";
import {
  GetWorkspaceSandboxUsageResponseSchema,
  SandboxUsageUnit,
  WorkspaceSandboxUsageLimitSchema,
} from "../src/internal/proto/tenki/sandbox/v1/sandbox_pb.js";

describe("getUsage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("infers the workspace and maps each usage limit (int64 -> number, enum -> string)", async () => {
    const getWorkspaceSandboxUsage = vi.fn(async (req: { workspaceId: string }) => {
      expect(req.workspaceId).toBe("");
      return create(GetWorkspaceSandboxUsageResponseSchema, {
        limits: [
          create(WorkspaceSandboxUsageLimitSchema, {
            key: "max_concurrent_jobs",
            label: "Active sessions",
            unit: SandboxUsageUnit.COUNT,
            current: 5n,
            max: 5n,
            helpText: "Paused sessions are excluded.",
          }),
        ],
      });
    });
    const client = makeClient({ getWorkspaceSandboxUsage });

    const usage = await client.getUsage();

    expect(getWorkspaceSandboxUsage).toHaveBeenCalledTimes(1);
    expect(usage).toEqual([
      {
        key: "max_concurrent_jobs",
        label: "Active sessions",
        unit: "count",
        current: 5,
        max: 5,
        helpText: "Paused sessions are excluded.",
      },
    ]);
  });

  it("passes concurrent vCPU and memory entries through with their units", async () => {
    const client = makeClient({
      getWorkspaceSandboxUsage: vi.fn(async () =>
        create(GetWorkspaceSandboxUsageResponseSchema, {
          limits: [
            create(WorkspaceSandboxUsageLimitSchema, {
              key: "max_concurrent_vcpus",
              label: "Concurrent vCPUs",
              unit: SandboxUsageUnit.COUNT,
              current: 12n,
              max: 250n,
            }),
            create(WorkspaceSandboxUsageLimitSchema, {
              key: "max_concurrent_memory",
              label: "Concurrent memory",
              unit: SandboxUsageUnit.BYTES,
              current: 24n * 1024n ** 3n,
              max: 500n * 1024n ** 3n,
            }),
          ],
        }),
      ),
    });

    const usage = await client.getUsage();

    expect(usage.map(({ key, unit, current, max }) => ({ key, unit, current, max }))).toEqual([
      { key: "max_concurrent_vcpus", unit: "count", current: 12, max: 250 },
      { key: "max_concurrent_memory", unit: "bytes", current: 24 * 1024 ** 3, max: 500 * 1024 ** 3 },
    ]);
  });

  it("leaves max undefined when the limit is unset (unlimited)", async () => {
    const client = makeClient({
      getWorkspaceSandboxUsage: vi.fn(async () =>
        create(GetWorkspaceSandboxUsageResponseSchema, {
          limits: [
            create(WorkspaceSandboxUsageLimitSchema, {
              key: "snapshots",
              label: "Snapshots",
              unit: SandboxUsageUnit.COUNT,
              current: 2n,
              helpText: "",
            }),
          ],
        }),
      ),
    });

    const usage = await client.getUsage();

    expect(usage[0]?.current).toBe(2);
    expect(usage[0]?.max).toBeUndefined();
  });
});

function makeClient(overrides: Record<string, unknown>): TenkiSandbox {
  const client = Object.create(TenkiSandbox.prototype) as TenkiSandbox & {
    rpcClient: Record<string, unknown>;
  };
  client.rpcClient = {
    getWorkspaceSandboxUsage: vi.fn(),
    ...overrides,
  };
  return client;
}
