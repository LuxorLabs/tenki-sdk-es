import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { describe, expect, it, vi } from "vitest";

import { SessionNotFoundError, SnapshotFailedError, SnapshotWaitTimeoutError } from "../src/errors.js";
import {
  CreateSnapshotResponseSchema,
  GetSnapshotResponseSchema,
  SandboxSessionSchema,
  SessionState,
  SnapshotSchema,
  SnapshotState,
} from "../src/internal/proto/tenki/sandbox/v1/sandbox_pb.js";
import { Session } from "../src/session.js";

function makeSession(rpc: Record<string, unknown>): Session {
  return new Session(
    rpc as never,
    create(SandboxSessionSchema, {
      id: "sess-001",
      state: SessionState.RUNNING,
      ownerType: "SERVICE",
      ownerId: "self",
    }),
    "tk_test",
    "wss://gateway.tenki.test",
  );
}

function snapshotResponse(state: SnapshotState, failureReason = "") {
  return create(SnapshotSchema, { id: "snap-001", sessionId: "sess-001", state, failureReason });
}

describe("Session.snapshot", () => {
  it("submits asynchronously for its own session and resolves once the snapshot is ready", async () => {
    const createSnapshot = vi.fn(async () =>
      create(CreateSnapshotResponseSchema, { snapshot: snapshotResponse(SnapshotState.CREATING) }),
    );
    const getSnapshot = vi.fn(async () =>
      create(GetSnapshotResponseSchema, { snapshot: snapshotResponse(SnapshotState.READY) }),
    );

    const snapshot = await makeSession({ createSnapshot, getSnapshot }).snapshot({ name: " before-migration " });

    expect(createSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "sess-001", name: "before-migration", async: true }),
      expect.anything(),
    );
    expect(getSnapshot).toHaveBeenCalledWith(expect.objectContaining({ snapshotId: "snap-001" }), expect.anything());
    expect(snapshot.id).toBe("snap-001");
    expect(snapshot.state).toBe("READY");
  });

  it("returns the created snapshot without polling when wait is false", async () => {
    const createSnapshot = vi.fn(async () =>
      create(CreateSnapshotResponseSchema, { snapshot: snapshotResponse(SnapshotState.CREATING) }),
    );
    const getSnapshot = vi.fn();

    const snapshot = await makeSession({ createSnapshot, getSnapshot }).snapshot({ wait: false });

    expect(createSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "sess-001", async: true }),
      expect.anything(),
    );
    expect(createSnapshot.mock.calls[0]?.[0]).not.toHaveProperty("name", expect.any(String));
    expect(getSnapshot).not.toHaveBeenCalled();
    expect(snapshot.state).toBe("CREATING");
  });

  it("reports the failure reason when the snapshot fails while waiting", async () => {
    const createSnapshot = vi.fn(async () =>
      create(CreateSnapshotResponseSchema, { snapshot: snapshotResponse(SnapshotState.CREATING) }),
    );
    const getSnapshot = vi.fn(async () =>
      create(GetSnapshotResponseSchema, { snapshot: snapshotResponse(SnapshotState.FAILED, "disk full") }),
    );

    const pending = makeSession({ createSnapshot, getSnapshot }).snapshot();

    await expect(pending).rejects.toBeInstanceOf(SnapshotFailedError);
    await expect(pending).rejects.toThrow("disk full");
  });

  it("stops waiting when the wait timeout passes", async () => {
    const createSnapshot = vi.fn(async () =>
      create(CreateSnapshotResponseSchema, { snapshot: snapshotResponse(SnapshotState.CREATING) }),
    );
    const getSnapshot = vi.fn(async () =>
      create(GetSnapshotResponseSchema, { snapshot: snapshotResponse(SnapshotState.CREATING) }),
    );

    const pending = makeSession({ createSnapshot, getSnapshot }).snapshot({ waitTimeoutMs: 1 });

    await expect(pending).rejects.toBeInstanceOf(SnapshotWaitTimeoutError);
  });

  it("does not create a snapshot when the signal has already aborted", async () => {
    const createSnapshot = vi.fn();
    const aborted = AbortSignal.abort(new Error("stop waiting"));

    await expect(makeSession({ createSnapshot }).snapshot({ signal: aborted })).rejects.toThrow("stop waiting");
    expect(createSnapshot).not.toHaveBeenCalled();
  });

  it.each(["createSnapshot", "getSnapshot"])("cancels an in-flight %s call when the signal aborts", async (method) => {
    const inFlight = vi.fn(
      (_req: unknown, options?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new ConnectError("canceled", Code.Canceled)));
        }),
    );
    const rpc = {
      createSnapshot: vi.fn(async () =>
        create(CreateSnapshotResponseSchema, { snapshot: snapshotResponse(SnapshotState.CREATING) }),
      ),
      getSnapshot: vi.fn(async () =>
        create(GetSnapshotResponseSchema, { snapshot: snapshotResponse(SnapshotState.CREATING) }),
      ),
      [method]: inFlight,
    };
    const controller = new AbortController();

    const pending = makeSession(rpc).snapshot({ signal: controller.signal });
    await vi.waitFor(() => expect(inFlight).toHaveBeenCalled());
    controller.abort(new Error("stop waiting"));

    await expect(pending).rejects.toThrow("stop waiting");
  });

  it("maps a create error to the SDK error type", async () => {
    const createSnapshot = vi.fn(async () => {
      throw new ConnectError("session not found", Code.NotFound);
    });

    await expect(makeSession({ createSnapshot }).snapshot()).rejects.toBeInstanceOf(SessionNotFoundError);
  });
});
