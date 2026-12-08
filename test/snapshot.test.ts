import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TenkiSandbox } from "../src/client.js";
import { snapshotReadyPollDelayMs } from "../src/constants.js";
import {
  SnapshotFailedError,
  SnapshotNotDurableError,
  SnapshotNotFoundError,
  SnapshotWaitTimeoutError,
} from "../src/errors.js";
import {
  CreateSnapshotResponseSchema,
  GetSnapshotResponseSchema,
  ListDanglingSnapshotsResponseSchema,
  ListSessionSnapshotsResponseSchema,
  SnapshotDurabilityState,
  SnapshotSchema,
  SnapshotState,
} from "../src/internal/proto/tenki/sandbox/v1/sandbox_pb.js";

describe("Snapshot client", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("lists session snapshots", async () => {
    const client = makeClient({
      listSessionSnapshots: vi.fn(async (req: { sessionId: string; pageSize: number }) => {
        expect(req.sessionId).toBe("sess-001");
        expect(req.pageSize).toBe(100);
        return create(ListSessionSnapshotsResponseSchema, {
          snapshots: [create(SnapshotSchema, { id: "snap-001", sessionId: "sess-001" })],
        });
      }),
    });

    const snapshots = await client.listSessionSnapshots(" sess-001 ");
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.id).toBe("snap-001");
    expect(snapshots[0]?.sessionId).toBe("sess-001");
  });

  it("lists dangling snapshots", async () => {
    const listDanglingSnapshots = vi.fn(async (req: { pageSize: number }) => {
      expect(req.pageSize).toBe(100);
      return create(ListDanglingSnapshotsResponseSchema, {
        snapshots: [create(SnapshotSchema, { id: "snap-001", sessionId: "sess-001" })],
      });
    });
    const client = makeClient({ listDanglingSnapshots });

    const snapshots = await client.listDanglingSnapshots();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.id).toBe("snap-001");
    expect(listDanglingSnapshots).toHaveBeenCalledTimes(1);
  });

  it("creates a snapshot asynchronously", async () => {
    const createSnapshot = vi.fn(async (req: { sessionId: string; async: boolean }) => {
      expect(req.sessionId).toBe("sess-001");
      expect(req.async).toBe(true);
      return create(CreateSnapshotResponseSchema, {
        snapshot: create(SnapshotSchema, { id: "snap-001", sessionId: "sess-001" }),
      });
    });
    const client = makeClient({ createSnapshot });

    const snapshot = await client.createSnapshotAsync("sess-001");

    expect(snapshot.id).toBe("snap-001");
    expect(createSnapshot).toHaveBeenCalledTimes(1);
  });

  it("creates a snapshot asynchronously before waiting for ready", async () => {
    const createSnapshot = vi.fn(async (req: { sessionId: string; async: boolean }) => {
      expect(req.async).toBe(true);
      return create(CreateSnapshotResponseSchema, {
        snapshot: create(SnapshotSchema, { id: "snap-001", sessionId: req.sessionId, state: SnapshotState.CREATING }),
      });
    });
    const getSnapshot = vi.fn(async () =>
      create(GetSnapshotResponseSchema, {
        snapshot: create(SnapshotSchema, { id: "snap-001", sessionId: "sess-001", state: SnapshotState.READY }),
      }),
    );
    const client = makeClient({ createSnapshot, getSnapshot });

    const snapshot = await client.createSnapshotAndWait("sess-001", { timeoutMs: 60_000 });

    expect(snapshot.id).toBe("snap-001");
    expect(createSnapshot).toHaveBeenCalledTimes(1);
    expect(getSnapshot).toHaveBeenCalled();
  });

  it("reports the failure reason when the snapshot fails", async () => {
    const getSnapshot = vi.fn(async () =>
      create(GetSnapshotResponseSchema, {
        snapshot: create(SnapshotSchema, {
          id: "snap-001",
          state: SnapshotState.FAILED,
          failureReason: "rootfs capture failed",
        }),
      }),
    );
    const client = makeClient({ getSnapshot });

    const err = await client.waitSnapshotReady("snap-001", 60_000).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SnapshotFailedError);
    expect((err as SnapshotFailedError).failureReason).toBe("rootfs capture failed");
    expect((err as Error).message).toContain("rootfs capture failed");
  });

  it("explains how to keep waiting when the wait times out", async () => {
    const getSnapshot = vi.fn(async () =>
      create(GetSnapshotResponseSchema, {
        snapshot: create(SnapshotSchema, { id: "snap-001", state: SnapshotState.CREATING }),
      }),
    );
    const client = makeClient({ getSnapshot });

    const err = await client.waitSnapshotReady("snap-001", 10).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SnapshotWaitTimeoutError);
    expect((err as Error).message).toContain('waitSnapshotReady("snap-001")');
  });

  it("retries not found right after a create, while the read replica catches up", async () => {
    let calls = 0;
    const getSnapshot = vi.fn(async () => {
      calls++;
      if (calls <= 2) throw new ConnectError("snapshot not found", Code.NotFound);
      return create(GetSnapshotResponseSchema, {
        snapshot: create(SnapshotSchema, { id: "snap-001", state: SnapshotState.READY }),
      });
    });
    const client = makeClient({ getSnapshot });

    const snap = await client.waitSnapshotReady("snap-001", 60_000);

    expect(snap.id).toBe("snap-001");
    expect(getSnapshot).toHaveBeenCalledTimes(3);
  });

  it.each([
    [0, 100],
    [2_999, 100],
    [3_000, 250],
    [14_999, 250],
    [15_000, 1_000],
    [60_000, 1_000],
  ])("%dms into a snapshot wait, polls again after %dms", (elapsedMs, want) => {
    expect(snapshotReadyPollDelayMs(elapsedMs)).toBe(want);
  });

  it("notices a snapshot within one short poll of it becoming ready", async () => {
    vi.useFakeTimers();
    try {
      const readyAt = Date.now() + 1_300;
      const getSnapshot = vi.fn(async () =>
        create(GetSnapshotResponseSchema, {
          snapshot: create(SnapshotSchema, {
            id: "snap-001",
            state: Date.now() >= readyAt ? SnapshotState.READY : SnapshotState.CREATING,
          }),
        }),
      );
      const client = makeClient({ getSnapshot });

      const waiting = client.waitSnapshotReady("snap-001", 60_000);
      await vi.advanceTimersByTimeAsync(1_400);

      expect(await Promise.race([waiting, Promise.resolve("pending")])).not.toBe("pending");
    } finally {
      vi.useRealTimers();
    }
  });

  it("exposes the durability state and upload error of a snapshot", async () => {
    const client = makeClient({
      getSnapshot: vi.fn(async () =>
        create(GetSnapshotResponseSchema, {
          snapshot: create(SnapshotSchema, {
            id: "snap-001",
            state: SnapshotState.READY,
            durabilityState: SnapshotDurabilityState.DURABLE_CEPH,
            propagationError: "upload failed: 503",
          }),
        }),
      ),
    });

    const snap = await client.getSnapshot("snap-001");

    expect(snap.durabilityState).toBe("DURABLE_CEPH");
    expect(snap.propagationError).toBe("upload failed: 503");
  });

  it("waits through the upload until the snapshot is durable", async () => {
    vi.useFakeTimers();
    try {
      const uploads = [
        SnapshotDurabilityState.LOCAL_READY,
        SnapshotDurabilityState.DURABLE_CEPH,
        SnapshotDurabilityState.DURABLE,
      ];
      const getSnapshot = vi.fn(async () =>
        create(GetSnapshotResponseSchema, {
          snapshot: create(SnapshotSchema, {
            id: "snap-001",
            state: SnapshotState.READY,
            durabilityState: uploads.shift() ?? SnapshotDurabilityState.DURABLE,
          }),
        }),
      );
      const client = makeClient({ getSnapshot });

      const waiting = client.waitForSnapshotDurable("snap-001", 60_000);
      await vi.advanceTimersByTimeAsync(5_000);

      expect((await waiting).durabilityState).toBe("DURABLE");
      expect(getSnapshot).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [
      "the upload failed",
      { state: SnapshotState.READY, durabilityState: SnapshotDurabilityState.PROPAGATION_FAILED },
      SnapshotNotDurableError,
    ],
    [
      "the upload failed after reaching cluster storage",
      {
        state: SnapshotState.READY,
        durabilityState: SnapshotDurabilityState.DURABLE_CEPH,
        propagationError: "upload failed: 503",
      },
      SnapshotNotDurableError,
    ],
    [
      "durability was never tracked",
      { state: SnapshotState.READY, durabilityState: SnapshotDurabilityState.UNSPECIFIED },
      SnapshotNotDurableError,
    ],
    [
      "the snapshot failed",
      { state: SnapshotState.FAILED, failureReason: "rootfs capture failed" },
      SnapshotFailedError,
    ],
    [
      "the snapshot was deleted",
      { state: SnapshotState.DELETED, durabilityState: SnapshotDurabilityState.LOCAL_READY },
      SnapshotNotFoundError,
    ],
  ])("stops the durable wait at once when %s", async (_name, fields, wantError) => {
    const getSnapshot = vi.fn(async () =>
      create(GetSnapshotResponseSchema, { snapshot: create(SnapshotSchema, { id: "snap-001", ...fields }) }),
    );
    const client = makeClient({ getSnapshot });

    const err = await client.waitForSnapshotDurable("snap-001", 60_000).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(wantError);
    expect(getSnapshot).toHaveBeenCalledTimes(1);
  });

  it("times out a durable wait while the upload is still running", async () => {
    const getSnapshot = vi.fn(async () =>
      create(GetSnapshotResponseSchema, {
        snapshot: create(SnapshotSchema, {
          id: "snap-001",
          state: SnapshotState.READY,
          durabilityState: SnapshotDurabilityState.LOCAL_READY,
        }),
      }),
    );
    const client = makeClient({ getSnapshot });

    const err = await client.waitForSnapshotDurable("snap-001", 10).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SnapshotWaitTimeoutError);
    expect((err as Error).message).toContain('waitForSnapshotDurable("snap-001")');
  });

  it("fails on not found once the grace window has passed", async () => {
    vi.useFakeTimers();
    try {
      const getSnapshot = vi.fn(async () => {
        throw new ConnectError("snapshot not found", Code.NotFound);
      });
      const client = makeClient({ getSnapshot });

      const waiting = client.waitSnapshotReady("snap-missing", 60_000).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(9_000);
      expect(await Promise.race([waiting, Promise.resolve("pending")])).toBe("pending");
      await vi.advanceTimersByTimeAsync(3_000);

      expect(await waiting).toBeInstanceOf(SnapshotNotFoundError);
    } finally {
      vi.useRealTimers();
    }
  });
});

function makeClient(overrides: Record<string, unknown>): TenkiSandbox {
  const client = Object.create(TenkiSandbox.prototype) as TenkiSandbox & { rpcClient: Record<string, unknown> };
  client.rpcClient = {
    listSessionSnapshots: vi.fn(),
    listDanglingSnapshots: vi.fn(),
    ...overrides,
  };
  return client;
}
