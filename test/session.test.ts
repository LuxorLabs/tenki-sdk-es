import { getEventListeners } from "node:events";
import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError, createRouterTransport } from "@connectrpc/connect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TenkiSandbox } from "../src/client.js";
import * as transport from "../src/data-plane.js";
import {
  CapabilityUnavailableError,
  DataPlaneNotReadyError,
  FileNotFoundError,
  InvalidStateError,
  PauseFailedError,
  SessionNotFoundError,
  SessionTerminatedError,
  UnauthorizedError,
  UnavailableError,
  VolumeDetachWaitTimeoutError,
} from "../src/errors.js";
import {
  CreateSessionCredentialResponseSchema,
  DataPlaneRouteStatus,
  ExposePortResponseSchema,
  GetSessionResponseSchema,
  ListExposedPortsResponseSchema,
  PauseSessionResponseSchema,
  WildcardStatus as ProtoWildcardStatus,
  ResumeSessionResponseSchema,
  RunResponseSchema,
  RunSignal_Sig,
  SandboxService,
  SandboxSessionSchema,
  SandboxWarningCode,
  SandboxWarningSchema,
  SessionCredentialSchema,
  SessionNetworkMode,
  SessionNetworkRestrictionReason,
  SessionState,
  UpdateSessionResponseSchema,
  WaitSessionResponseSchema,
  type RunStart,
} from "../src/internal/proto/tenki/sandbox/v1/sandbox_pb.js";
import { PreviewUrlClient } from "../src/preview-url.js";
import { isRetryableWaitPollError, isRetryableWaitStreamError } from "../src/refused-stream.js";
import { Session } from "../src/session.js";
import { sleep } from "../src/sleep.js";
import { SandboxWarningCodes } from "../src/warning.js";

describe("Session streaming", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("streams output incrementally from data-plane Run", async () => {
    const dataPlane = makeDataPlaneRunClient();
    const session = makeSession(makeRpcClient(), dataPlane);
    const stream = await session.stream("whoami");

    const first = await stream.next();
    expect(first && Array.from(first.data)).toEqual([97]);
    expect(first?.isStderr).toBe(false);

    const second = await stream.next();
    expect(second && Array.from(second.data)).toEqual([98]);
    expect(second?.isStderr).toBe(true);

    await expect(stream.next()).resolves.toBeNull();
    const result = await stream.wait();
    expect(result.status).toBe("SUCCEEDED");
    expect(result.exitCode).toBe(0);
    expect(result.durationMs).toBe(12);
    expect(dataPlane.run).toHaveBeenCalledTimes(1);
  });

  it("exec aggregates data-plane Run output and keeps onOutput behavior", async () => {
    const onOutput = vi.fn();
    const dataPlane = makeDataPlaneRunClient();
    const result = await makeSession(makeRpcClient(), dataPlane).exec("whoami", { onOutput });

    expect(Array.from(result.stdout)).toEqual([97]);
    expect(Array.from(result.stderr)).toEqual([98]);
    expect(result.outputs).toHaveLength(2);
    expect(onOutput).toHaveBeenCalledTimes(2);
    expect(dataPlane.run).toHaveBeenCalledTimes(1);
  });

  it("exec passes relative cwd to data-plane Run", async () => {
    const dataPlane = makeDataPlaneRunClient();
    await makeSession(makeRpcClient(), dataPlane).exec("pwd", { cwd: "app" });

    expect(dataPlane.starts[0]?.cwd).toBe("app");
  });

  it("stream passes absolute cwd to data-plane Run", async () => {
    const dataPlane = makeDataPlaneRunClient();
    const stream = await makeSession(makeRpcClient(), dataPlane).stream("pwd", { cwd: "/home/tenki/app" });
    await stream.wait();

    expect(dataPlane.starts[0]?.cwd).toBe("/home/tenki/app");
  });

  it("exec maps missing cwd failures after passing cwd unchanged", async () => {
    const dataPlane = makeDataPlaneRunClient({
      runErrorByCwd: {
        missing: new ConnectError("cwd /home/tenki/missing: no such file or directory", Code.NotFound),
      },
    });

    await expect(makeSession(makeRpcClient(), dataPlane).exec("pwd", { cwd: "missing" })).rejects.toBeInstanceOf(
      FileNotFoundError,
    );
    expect(dataPlane.starts[0]?.cwd).toBe("missing");
  });

  it("exec surfaces traversal-like cwd failures after passing cwd unchanged", async () => {
    const dataPlane = makeDataPlaneRunClient({
      runErrorByCwd: {
        "../outside": new ConnectError("cwd ../outside: invalid argument", Code.InvalidArgument),
      },
    });

    await expect(makeSession(makeRpcClient(), dataPlane).exec("pwd", { cwd: "../outside" })).rejects.toEqual(
      expect.objectContaining({
        name: "InvalidArgumentError",
        message: expect.stringContaining("invalid argument"),
      }),
    );
    expect(dataPlane.starts[0]?.cwd).toBe("../outside");
  });

  it("exec closes stdin for commands without stdin input", async () => {
    const dataPlane = makeDataPlaneRunClient({ requireStdinClose: true });
    const result = await makeSession(makeRpcClient(), dataPlane).exec("cat");

    expect(result.exitCode).toBe(0);
    expect(dataPlane.followups).toEqual(["stdinClose"]);
  });

  it("stream rejects onOutput", async () => {
    const session = makeSession(makeRpcClient(), makeDataPlaneRunClient());
    await expect(session.stream("whoami", { onOutput: vi.fn() })).rejects.toThrow("does not support onOutput");
  });

  it("stream closes stdin because the stream wrapper only exposes output", async () => {
    const dataPlane = makeDataPlaneRunClient({ requireStdinClose: true });
    const stream = await makeSession(makeRpcClient(), dataPlane).stream("cat");

    await expect(stream.wait()).resolves.toMatchObject({ exitCode: 0 });
    expect(dataPlane.followups).toEqual(["stdinClose"]);
  });

  it("run keeps request stream open for signal after stdin close", async () => {
    const dataPlane = makeDataPlaneRunClient({ requireSignalAfterStdinClose: true });
    const proc = makeSession(makeRpcClient(), dataPlane).run(["cat"]);

    await expect(proc.pid).resolves.toBe(42);
    await proc.stdin.close();
    await dataPlane.readyForSignal;
    await proc.signal("TERM");

    await expect(proc).resolves.toMatchObject({ exitCode: 0 });
    expect(dataPlane.requestClosedBeforeSignal).toBe(false);
    expect(dataPlane.followups).toEqual(["stdinClose", "signal"]);
    expect(dataPlane.signals).toEqual([RunSignal_Sig.TERM]);
  });

  it("probes data-plane readiness inside the guest workdir", async () => {
    const dataPlane = makeDataPlaneRunClient();
    const session = makeSession(makeRpcClient(), dataPlane);

    await session.ensureDataPlane();

    expect(dataPlane.stat).toHaveBeenCalledTimes(1);
    expect(dataPlane.stat.mock.calls[0]?.[0].request?.path).toBe("/home/tenki");
  });

  it("uses a NOT_READY endpoint without retrying the credential call", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.createSessionCredential = vi
      .fn()
      .mockResolvedValue(makeCredentialResponse(DataPlaneRouteStatus.NOT_READY));
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    (session as any).dataPlaneClient = undefined;

    await expect((session as any).renewDataPlaneCredential()).resolves.toBe(true);
    expect(rpcClient.createSessionCredential).toHaveBeenCalledTimes(1);
    expect((session as any).dataPlaneEndpoint).toBe("http://data-plane.test");
  });

  it("refreshes a mismatched optimistic endpoint hint", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.createSessionCredential = vi
      .fn()
      .mockResolvedValue(makeCredentialResponse(DataPlaneRouteStatus.NOT_READY, "http://second.test"));
    const preissued = create(SessionCredentialSchema, { credential: "preissued" });
    const session = new Session(
      rpcClient as never,
      create(SandboxSessionSchema, {
        id: "session-1",
        state: SessionState.CREATING,
        ownerType: "SERVICE",
        ownerId: "self",
      }),
      "tk_test",
      "wss://gateway.tenki.test",
      undefined,
      1_000,
      { credential: preissued, routeStatus: DataPlaneRouteStatus.NOT_READY },
    );
    (session as any).dataPlaneEndpointHints.remember("http://first.test");

    await session.ensureDataPlane(false);

    expect(rpcClient.createSessionCredential).not.toHaveBeenCalled();
    expect((session as any).dataPlaneEndpoint).toBe("http://first.test");
    expect((session as any).dataPlaneCredential.current()).toBe("preissued");

    await session.refreshHintedDataPlane((session as any).dataPlaneClient);

    expect(rpcClient.createSessionCredential).toHaveBeenCalledOnce();
    expect((session as any).dataPlaneEndpoint).toBe("http://second.test");
    expect((session as any).dataPlaneCredential.current()).toBe("ready");
    (session as any).resetDataPlane();
  });

  it("keeps a hinted endpoint retryable when refresh fails", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.createSessionCredential = vi.fn().mockResolvedValue(makeCredentialResponse(DataPlaneRouteStatus.FAILED));
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    const hintedClient = (session as any).dataPlaneClient;
    (session as any).dataPlaneEndpointFromHint = true;

    await expect(session.refreshHintedDataPlane(hintedClient)).rejects.toBeInstanceOf(DataPlaneNotReadyError);

    expect((session as any).dataPlaneEndpointFromHint).toBe(true);
    (session as any).resetDataPlane();
  });

  it("waits for the current volume attachment past historical detached rows", () => {
    const session = makeSession(makeRpcClient(), makeDataPlaneRunClient());
    session.volumeMounts = [
      { volumeId: "vol-1", mountPath: "/data", state: "DETACHED" },
      { volumeId: "vol-1", mountPath: "/data", state: "SYNC_PENDING" },
    ];

    expect((session as any).isVolumeDetached("vol-1")).toBe(false);
    session.volumeMounts[1]!.state = "DETACHED";
    expect((session as any).isVolumeDetached("vol-1")).toBe(true);
  });

  describe("detachVolume", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    function makeDetachSession(state: () => string) {
      const rpcClient = {
        ...makeRpcClient(),
        detachVolume: vi.fn(async () => ({})),
        getSession: vi.fn(async () =>
          create(GetSessionResponseSchema, {
            session: create(SandboxSessionSchema, {
              id: "session-1",
              state: SessionState.RUNNING,
              volumeAttachments: [{ volumeId: "vol-1", mountPath: "/data", state: state() }],
            }),
          }),
        ),
      };
      const session = makeSession(rpcClient, makeDataPlaneRunClient());
      session.volumeMounts = [{ volumeId: "vol-1", mountPath: "/data", state: "ATTACHED" }];
      return { rpcClient, session };
    }

    it("rejects at the deadline and keeps the mount when the detach does not finish in time", async () => {
      vi.useFakeTimers();
      const start = Date.now();
      const { session } = makeDetachSession(() => "SYNC_PENDING");

      const rejected = expect(session.detachVolume("vol-1", { waitTimeoutMs: 3_000 })).rejects.toThrow(
        "timeout waiting for volume vol-1 to detach from session session-1",
      );
      const typed = expect(session.detachVolume("vol-1", { waitTimeoutMs: 3_000 })).rejects.toBeInstanceOf(
        VolumeDetachWaitTimeoutError,
      );
      await vi.advanceTimersByTimeAsync(3_000);
      await rejected;
      await typed;

      expect(Date.now() - start).toBe(3_000);
      expect(session.volumeMounts).toMatchObject([{ volumeId: "vol-1", state: "SYNC_PENDING" }]);
    });

    it("accepts a detach that finishes during the last sleep", async () => {
      vi.useFakeTimers();
      const start = Date.now();
      const { session } = makeDetachSession(() => (Date.now() - start >= 3_000 ? "DETACHED" : "SYNC_PENDING"));

      const detached = session.detachVolume("vol-1", { waitTimeoutMs: 3_000 });
      await vi.advanceTimersByTimeAsync(3_000);
      await detached;

      expect(Date.now() - start).toBe(3_000);
      expect(session.volumeMounts).toEqual([]);
    });

    it("rejects with the abort reason when the caller aborts during a poll", async () => {
      const controller = new AbortController();
      const { session } = makeDetachSession(() => {
        controller.abort(new Error("caller gave up"));
        return "DETACHED";
      });

      await expect(session.detachVolume("vol-1", { waitTimeoutMs: 3_000, signal: controller.signal })).rejects.toThrow(
        "caller gave up",
      );

      expect(session.volumeMounts).toMatchObject([{ volumeId: "vol-1", state: "DETACHED" }]);
    });

    it("does not wait when waitTimeoutMs is 0", async () => {
      const { rpcClient, session } = makeDetachSession(() => "SYNC_PENDING");

      await session.detachVolume("vol-1", { waitTimeoutMs: 0 });

      expect(rpcClient.getSession).not.toHaveBeenCalled();
      expect(session.volumeMounts).toEqual([]);
    });
  });

  it("sends Run without a separate readiness Stat", async () => {
    const dataPlane = makeDataPlaneRunClient();
    const session = makeSession(makeRpcClient(), dataPlane);

    await expect(session.exec("true")).resolves.toMatchObject({ exitCode: 0 });
    expect(dataPlane.stat).not.toHaveBeenCalled();
    expect(dataPlane.run).toHaveBeenCalledTimes(1);
  });

  it("surfaces terminal route_status FAILED", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.createSessionCredential = vi.fn().mockResolvedValue(makeCredentialResponse(DataPlaneRouteStatus.FAILED));
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    (session as any).dataPlaneClient = undefined;

    await expect(session.ensureDataPlane()).rejects.toMatchObject({
      name: "DataPlaneNotReadyError",
      terminal: true,
      retryable: false,
    });
    await expect(session.ensureDataPlane()).rejects.toBeInstanceOf(DataPlaneNotReadyError);
  });

  it("waitReady uses WaitSession stream instead of GetSession polling", async () => {
    const rpcClient = makeRpcClient();
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    (session as any).state = "CREATING";

    await session.waitReady(1_000);

    expect(session.state).toBe("RUNNING");
    expect(rpcClient.waitSession).toHaveBeenCalledTimes(1);
    expect(rpcClient.getSession).not.toHaveBeenCalled();
    expect((session as any).dataPlaneEndpoint).toBe("http://data-plane.test");
    expect((session as any).dataPlaneCredential.current()).toBe("wait-session-credential");
    expect((session as any).dataPlaneVerifiedClient).toBe((session as any).dataPlaneClient);
  });

  it("waitReady consumes the stream through EOF after the ready update", async () => {
    const rpcClient = makeRpcClient();
    const streamFinished = vi.fn();
    const originalWait = rpcClient.waitSession;
    rpcClient.waitSession = vi.fn(() =>
      (async function* () {
        yield* originalWait();
        streamFinished();
      })(),
    );
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    await session.waitReady(1_000);
    expect(streamFinished).toHaveBeenCalledOnce();
  });

  it("discards stale WaitSession metadata and credentials after a pause", async () => {
    const rpc = makeRpcClient();
    const session = makeSession(rpc, makeDataPlaneRunClient());
    rpc.getSession = getSessionStates([SessionState.PAUSED, SessionState.TERMINATED], "host lost");
    const waitSession = rpc.waitSession;
    rpc.waitSession = vi.fn(() =>
      (async function* () {
        await session.refresh();
        yield* waitSession();
      })(),
    );
    const connect = vi.spyOn(transport, "createDataPlaneClient");

    await expect(session.waitReady(1_000)).rejects.toThrow("host lost");
    expect(session.state).toBe("TERMINATED");
    expect(connect).not.toHaveBeenCalled();
    expect(session.dataPlaneRPC()).toBeUndefined();
  });

  it("skips the retired endpoint on a paused frame and polls for readiness", async () => {
    const rpc = makeRpcClient();
    const session = makeSession(rpc, makeDataPlaneRunClient());
    rpc.waitSession = vi.fn(() =>
      (async function* () {
        yield create(WaitSessionResponseSchema, {
          session: sessionProtoInState(SessionState.PAUSED),
          dataPlaneEndpoint: "http://retired.test",
          credential: create(SessionCredentialSchema, { credential: "retired" }),
        });
        throw new Error("continued reading a stale stream");
      })(),
    );
    const connect = vi.spyOn(transport, "createDataPlaneClient");
    await session.waitReady(1_000);
    expect(rpc.getSession).toHaveBeenCalledOnce();
    expect(session.state).toBe("RUNNING");
    expect(connect).not.toHaveBeenCalled();
    expect(session.dataPlaneRPC()).toBeUndefined();
  });

  it("waitReady includes terminalError", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.waitSession = vi.fn(() =>
      (async function* () {
        yield create(WaitSessionResponseSchema, {
          session: create(SandboxSessionSchema, {
            id: "session-1",
            state: SessionState.TERMINATED,
            ownerType: "SERVICE",
            ownerId: "self",
            terminalError: "sandbox provisioned but readiness check failed",
          }),
        });
      })(),
    );
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    (session as any).state = "CREATING";

    await expect(session.waitReady(1_000)).rejects.toThrow(
      "session entered terminal state: TERMINATED: sandbox provisioned but readiness check failed",
    );
  });

  it("waitReady falls back to GetSession polling when WaitSession is unimplemented", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.waitSession = vi.fn(() => {
      throw new ConnectError("unimplemented", Code.Unimplemented);
    });
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    (session as any).state = "CREATING";

    await session.waitReady(1_000);

    expect(session.state).toBe("RUNNING");
    expect(rpcClient.getSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    [Code.Unimplemented, "not implemented", true],
    [Code.Unavailable, "service unavailable", true],
    [Code.DeadlineExceeded, "upstream deadline", true],
    [Code.Internal, "REFUSED_STREAM", true],
    [Code.Internal, "GOAWAY", true],
    [Code.Internal, "stream reset", true],
    [Code.Internal, "stream error", true],
    [Code.Internal, "NGHTTP2_INTERNAL_ERROR", true],
    [Code.Internal, "ECONNRESET", true],
    [Code.Internal, "connection reset by peer", true],
    [Code.Internal, "socket hang up", true],
    [Code.Internal, "unexpected EOF", true],
    [Code.Internal, "stream closed before headers", true],
    [Code.Internal, "server closed", true],
    [Code.Internal, "transport closing", true],
    [Code.Internal, "upstream request timeout", true],
    [Code.Aborted, "REFUSED_STREAM", true],
    [Code.Aborted, "GOAWAY", true],
    [Code.Aborted, "stream reset", true],
    [Code.Aborted, "stream error", true],
    [Code.Aborted, "NGHTTP2_INTERNAL_ERROR", true],
    [Code.Aborted, "ECONNRESET", true],
    [Code.Aborted, "connection reset by peer", true],
    [Code.Aborted, "socket hang up", true],
    [Code.Aborted, "unexpected EOF", true],
    [Code.Aborted, "stream closed before headers", true],
    [Code.Aborted, "server closed", true],
    [Code.Aborted, "transport closing", true],
    [Code.Aborted, "upstream request timeout", true],
    [Code.Unknown, "REFUSED_STREAM", true],
    [Code.Unknown, "GOAWAY", true],
    [Code.Unknown, "stream reset", true],
    [Code.Unknown, "stream error", true],
    [Code.Unknown, "NGHTTP2_INTERNAL_ERROR", true],
    [Code.Unknown, "ECONNRESET", true],
    [Code.Unknown, "connection reset by peer", true],
    [Code.Unknown, "socket hang up", true],
    [Code.Unknown, "unexpected EOF", true],
    [Code.Unknown, "stream closed before headers", true],
    [Code.Unknown, "server closed", true],
    [Code.Unknown, "transport closing", true],
    [Code.Unknown, "upstream request timeout", true],
    [Code.PermissionDenied, "NGHTTP2_INTERNAL_ERROR", false],
    [Code.Unauthenticated, "NGHTTP2_INTERNAL_ERROR", false],
    [Code.Canceled, "NGHTTP2_INTERNAL_ERROR", true],
    [Code.InvalidArgument, "NGHTTP2_INTERNAL_ERROR", false],
    [Code.Internal, "Received RST_STREAM with error code 2", true],
    [Code.Unknown, "Stream removed", true],
    [Code.Unknown, "Socket closed", true],
    [Code.Internal, "protocol error: missing status", true],
    [Code.Unknown, "protocol error: no Grpc-Status trailer: unexpected EOF", true],
    [Code.Internal, "http2: client connection lost", true],
    [Code.Unknown, "read enveloped message: read tcp 10.0.0.1:443: i/o timeout", true],
    [Code.Internal, "http2: timeout awaiting response headers", true],
    [Code.Canceled, "http/2 stream closed with error code CANCEL (0x8)", true],
    [
      Code.InvalidArgument,
      "protocol error: incomplete envelope: http2: server sent GOAWAY and closed the connection",
      true,
    ],
    [Code.InvalidArgument, "invalid session id", false],
    [Code.Canceled, "application failure", false],
    [
      Code.ResourceExhausted,
      "http/2 connection closed with error code ENHANCE_YOUR_CALM (0xb), too_many_pings, doubled the interval",
      true,
    ],
    [Code.ResourceExhausted, "REFUSED_STREAM", true],
    [Code.PermissionDenied, "GOAWAY", true],
    [Code.ResourceExhausted, "rate limit exceeded", false],
    [Code.Internal, "http2: client conn is closed", true],
    [Code.ResourceExhausted, "NGHTTP2_INTERNAL_ERROR", false],
    [Code.NotFound, "NGHTTP2_INTERNAL_ERROR", false],
    [Code.Internal, "application failure", false],
    [Code.Aborted, "application failure", false],
    [Code.Unknown, "application failure", false],
  ] as const)("waitReady recovery for code %s: %s", async (code, message, recover) => {
    const rpcClient = makeRpcClient();
    rpcClient.waitSession = vi.fn(() => {
      throw new ConnectError(message, code);
    });
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    (session as any).state = "CREATING";
    if (recover) {
      await session.waitReady(1_000);
      expect(session.state).toBe("RUNNING");
      expect(rpcClient.getSession).toHaveBeenCalledTimes(1);
    } else {
      await expect(session.waitReady(1_000)).rejects.toThrow();
      expect(rpcClient.getSession).not.toHaveBeenCalled();
    }
    expect(rpcClient.waitSession).toHaveBeenCalledTimes(1);
  });

  it("does not poll after the readiness deadline expires", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.waitSession = vi.fn(() => {
      throw new ConnectError("upstream deadline", Code.DeadlineExceeded);
    });
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    await expect(session.waitReady(0)).rejects.toThrow();
    expect(rpcClient.getSession).not.toHaveBeenCalled();
  });

  it("uses only the remaining readiness budget after a stream failure", async () => {
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const rpcClient = makeRpcClient();
    rpcClient.waitSession = vi.fn(() => {
      now = 750;
      throw new ConnectError("unavailable", Code.Unavailable);
    });
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    const poll = vi.spyOn(session as any, "waitReadyPoll").mockResolvedValue(undefined);
    await session.waitReady(1_000);
    expect(poll).toHaveBeenCalledWith(250, undefined);
  });

  it("preserves caller cancellation when the stream reports a transport error", async () => {
    const controller = new AbortController();
    const rpcClient = makeRpcClient();
    rpcClient.waitSession = vi.fn(() => {
      controller.abort();
      throw new ConnectError("unavailable", Code.Unavailable);
    });
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    await expect(session.waitReady(1_000, controller.signal)).rejects.toThrow();
    expect(rpcClient.getSession).not.toHaveBeenCalled();
  });

  it.each([Code.PermissionDenied, Code.Unauthenticated, Code.Canceled, Code.ResourceExhausted])(
    "does not hide non-transient poll code %s",
    async (code) => {
      const rpcClient = makeRpcClient();
      rpcClient.waitSession = vi.fn(() => {
        throw new ConnectError("unavailable", Code.Unavailable);
      });
      rpcClient.getSession = vi.fn(() => {
        throw new ConnectError("denied", code);
      });
      const session = makeSession(rpcClient, makeDataPlaneRunClient());
      await expect(session.waitReady(1_000)).rejects.toMatchObject({ cause: { code } });
      expect(rpcClient.getSession).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps polling through a transport reset on GetSession", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.waitSession = vi.fn(() => {
      throw new ConnectError("unavailable", Code.Unavailable);
    });
    const getSession = rpcClient.getSession;
    let calls = 0;
    rpcClient.getSession = vi.fn((...args: unknown[]) => {
      if (calls++ === 0) throw new ConnectError("Stream closed with error code NGHTTP2_INTERNAL_ERROR", Code.Internal);
      return getSession(...args);
    });
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    (session as any).state = "CREATING";
    await session.waitReady(2_000);
    expect(session.state).toBe("RUNNING");
    expect(rpcClient.getSession).toHaveBeenCalledTimes(2);
  });

  it("bounds each poll by the remaining budget and the caller signal", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.waitSession = vi.fn(() => {
      throw new ConnectError("unavailable", Code.Unavailable);
    });
    const controller = new AbortController();
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    (session as any).state = "CREATING";
    await session.waitReady(60_000, controller.signal);
    const [, options] = rpcClient.getSession.mock.calls[0] as [unknown, { timeoutMs: number; signal: AbortSignal }];
    expect(options.timeoutMs).toBeGreaterThan(0);
    expect(options.timeoutMs).toBeLessThanOrEqual(10_000);
    expect(options.signal).toBe(controller.signal);
  });

  it("maps a caller abort during the poll backoff", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.waitSession = vi.fn(() => {
      throw new ConnectError("unavailable", Code.Unavailable);
    });
    const controller = new AbortController();
    rpcClient.getSession = vi.fn(() => {
      setTimeout(() => controller.abort(), 10);
      throw new ConnectError("session not found", Code.NotFound);
    });
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    (session as any).state = "CREATING";
    await expect(session.waitReady(5_000, controller.signal)).rejects.toMatchObject({ name: "SandboxError" });
  });

  it("never retries a locally built terminal-state error", () => {
    const terminal = new Error("session entered terminal state: TERMINATED: guest agent: connection reset by peer");
    expect(isRetryableWaitStreamError(terminal)).toBe(false);
    expect(isRetryableWaitPollError(terminal)).toBe(false);
  });

  it("keeps the caller's abort reason when the stream fails after an abort", async () => {
    const rpcClient = makeRpcClient();
    const controller = new AbortController();
    rpcClient.waitSession = vi.fn(() => {
      controller.abort(new Error("caller gave up"));
      throw new ConnectError("stream closed with error code CANCEL", Code.Canceled);
    });
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    (session as any).state = "CREATING";
    await expect(session.waitReady(5_000, controller.signal)).rejects.toThrow(/caller gave up/);
    expect(rpcClient.getSession).not.toHaveBeenCalled();
  });

  it("maps an abort observed before the next poll", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.waitSession = vi.fn(() => {
      throw new ConnectError("unavailable", Code.Unavailable);
    });
    const controller = new AbortController();
    rpcClient.getSession = vi.fn(async () => {
      controller.abort();
      return { session: undefined };
    });
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    (session as any).state = "CREATING";
    await expect(session.waitReady(5_000, controller.signal)).rejects.toMatchObject({ name: "SandboxError" });
  });

  it("reports the last poll error when the budget runs out", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.waitSession = vi.fn(() => {
      throw new ConnectError("unavailable", Code.Unavailable);
    });
    rpcClient.getSession = vi.fn(() => {
      throw new ConnectError("edge unreachable", Code.Unavailable);
    });
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    (session as any).state = "CREATING";
    await expect(session.waitReady(300)).rejects.toThrow(/edge unreachable/);
  });

  it.each([{ states: [] }, { states: [SessionState.CREATING] }])(
    "polls when the readiness stream ends early: %j",
    async ({ states }) => {
      const rpcClient = makeRpcClient();
      rpcClient.waitSession = vi.fn(() =>
        (async function* () {
          for (const state of states)
            yield create(WaitSessionResponseSchema, {
              session: create(SandboxSessionSchema, { id: "session-1", state }),
            });
        })(),
      );
      const session = makeSession(rpcClient, makeDataPlaneRunClient());
      (session as any).state = "CREATING";
      await session.waitReady(1_000);
      expect(session.state).toBe("RUNNING");
      expect(rpcClient.getSession).toHaveBeenCalledTimes(1);
    },
  );

  it.each([Code.NotFound, Code.Unavailable, Code.DeadlineExceeded])("retries transient poll code %s", async (code) => {
    const rpcClient = makeRpcClient();
    rpcClient.waitSession = vi.fn(() => {
      throw new ConnectError("unavailable", Code.Unavailable);
    });
    rpcClient.getSession.mockRejectedValueOnce(new ConnectError("temporary", code));
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    (session as any).state = "CREATING";
    await session.waitReady(2_000);
    expect(session.state).toBe("RUNNING");
    expect(rpcClient.getSession).toHaveBeenCalledTimes(2);
  });

  it.each([
    [Code.Internal, Object.assign(new Error("transport failed"), { code: "ERR_HTTP2_GOAWAY_SESSION" }), true],
    [
      Code.Unknown,
      new Error("wrapper", { cause: Object.assign(new Error("transport failed"), { code: "NGHTTP2_REFUSED_STREAM" }) }),
      true,
    ],
    [Code.Aborted, new ConnectError("upstream deadline", Code.DeadlineExceeded), true],
    [Code.PermissionDenied, new ConnectError("upstream deadline", Code.DeadlineExceeded), false],
    [Code.Canceled, Object.assign(new Error("transport failed"), { code: "ERR_HTTP2_GOAWAY_SESSION" }), true],
    [Code.Canceled, new Error("application failure"), false],
    [Code.Internal, new Error("application timeout"), false],
  ] as const)("classifies wrapped wait errors under code %s", async (code, cause, recover) => {
    const rpcClient = makeRpcClient();
    rpcClient.waitSession = vi.fn(() => {
      throw new ConnectError("wait failed", code, undefined, undefined, cause);
    });
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    (session as any).state = "CREATING";
    if (recover) {
      await session.waitReady(1_000);
      expect(rpcClient.getSession).toHaveBeenCalledTimes(1);
    } else {
      await expect(session.waitReady(1_000)).rejects.toThrow();
      expect(rpcClient.getSession).not.toHaveBeenCalled();
    }
  });

  it("pause and resume refresh local state", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.getSession = vi.fn(async () =>
      create(GetSessionResponseSchema, {
        session: create(SandboxSessionSchema, {
          id: "session-1",
          state: SessionState.PAUSED,
          ownerType: "SERVICE",
          ownerId: "self",
        }),
      }),
    );
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    const pausedCredential = { stop: vi.fn() };
    (session as any).dataPlaneEndpoint = "http://old-data-plane.test";
    (session as any).dataPlaneCredential = pausedCredential;
    (session as any).dataPlaneVerifiedClient = (session as any).dataPlaneClient;

    await session.pause();
    expect(session.state).toBe("PAUSED");
    expect(rpcClient.pauseSession).toHaveBeenLastCalledWith(expect.objectContaining({ async: true }));
    expect(rpcClient.getSession).toHaveBeenCalledTimes(1);
    expect(pausedCredential.stop).toHaveBeenCalledTimes(1);
    expect((session as any).dataPlaneEndpoint).toBe("");
    expect((session as any).dataPlaneCredential).toBeUndefined();
    expect((session as any).dataPlaneClient).toBeUndefined();
    expect((session as any).dataPlaneVerifiedClient).toBeUndefined();

    const resumedCredential = { stop: vi.fn() };
    (session as any).dataPlaneEndpoint = "http://old-data-plane.test";
    (session as any).dataPlaneCredential = resumedCredential;
    (session as any).dataPlaneClient = makeDataPlaneRunClient();
    (session as any).dataPlaneVerifiedClient = (session as any).dataPlaneClient;

    await session.resume();
    expect(session.state).toBe("RUNNING");
    expect(rpcClient.resumeSession).toHaveBeenLastCalledWith(expect.objectContaining({ async: false }));
    expect(resumedCredential.stop).toHaveBeenCalledTimes(1);
    expect((session as any).dataPlaneEndpoint).toBe("");
    expect((session as any).dataPlaneCredential).toBeUndefined();
    expect((session as any).dataPlaneClient).toBeUndefined();
    expect((session as any).dataPlaneVerifiedClient).toBeUndefined();

    await session.pauseAsync();
    expect(session.state).toBe("PAUSING");
    expect(rpcClient.pauseSession).toHaveBeenLastCalledWith(expect.objectContaining({ async: true }));
    expect(rpcClient.getSession).toHaveBeenCalledTimes(1);

    await session.resumeAsync();
    expect(session.state).toBe("RESUMING");
    expect(rpcClient.resumeSession).toHaveBeenLastCalledWith(expect.objectContaining({ async: true }));
  });

  it("resume throws ResumeFailedError when the resume does not reach RUNNING", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.resumeSession = vi.fn(async () => {
      throw new ConnectError("resume failed, session is PAUSED: restore timed out", Code.Aborted);
    });
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await expect(session.resume()).rejects.toEqual(
      expect.objectContaining({
        name: "ResumeFailedError",
        message: expect.stringContaining("restore timed out"),
      }),
    );
  });

  it("resume throws ResumeWaitTimeoutError when the deadline passes before RUNNING", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.resumeSession = vi.fn(async () => {
      throw new ConnectError("context deadline exceeded", Code.DeadlineExceeded);
    });
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await expect(session.resume()).rejects.toEqual(expect.objectContaining({ name: "ResumeWaitTimeoutError" }));
    await expect(session.resumeAsync()).rejects.toEqual(expect.objectContaining({ name: "CommandTimeoutError" }));
  });

  it("maps pauseExpiresAt for paused sessions and leaves it unset otherwise", () => {
    const expiry = new Date("2026-07-11T12:00:00Z");
    const paused = new Session(
      makeRpcClient() as never,
      create(SandboxSessionSchema, {
        id: "session-1",
        state: SessionState.PAUSED,
        ownerType: "SERVICE",
        ownerId: "self",
        pauseExpiresAt: timestampFromDate(expiry),
      }),
      "tk_test",
      "wss://gateway.tenki.test",
    );
    expect(paused.pauseExpiresAt).toEqual(expiry);

    const running = new Session(makeRpcClient() as never, makeSessionProto(), "tk_test", "wss://gateway.tenki.test");
    expect(running.pauseExpiresAt).toBeUndefined();
  });
});

describe("Session network mode", () => {
  const futureEnumValue = 99;

  it.each([
    { name: "older server", fields: {}, mode: "UNSPECIFIED", reason: "UNSPECIFIED" },
    { name: "full", fields: { networkMode: SessionNetworkMode.FULL }, mode: "FULL", reason: "UNSPECIFIED" },
    {
      name: "restricted",
      fields: {
        networkMode: SessionNetworkMode.RESTRICTED,
        networkRestrictionReason: SessionNetworkRestrictionReason.NEVER_PURCHASED,
      },
      mode: "RESTRICTED",
      reason: "NEVER_PURCHASED",
    },
    {
      name: "newer server",
      fields: { networkMode: futureEnumValue, networkRestrictionReason: futureEnumValue },
      mode: "UNSPECIFIED",
      reason: "UNSPECIFIED",
    },
  ])("reads $name", ({ fields, mode, reason }) => {
    const proto = create(SandboxSessionSchema, { id: "session-1", state: SessionState.RUNNING, ...fields });
    const session = new Session(makeRpcClient() as never, proto, "tk_test", "wss://gateway.tenki.test");

    expect(session.networkMode).toBe(mode);
    expect(session.networkRestrictionReason).toBe(reason);
    expect(session.toJSON()).toMatchObject({ networkMode: mode, networkRestrictionReason: reason });
  });

  it("names the restricted network warning", () => {
    expect(SandboxWarningCodes.RESTRICTED_NETWORK).toBe("RESTRICTED_NETWORK");
  });
});

describe("Session update", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("serializes duration, retains warnings, and survives a warning handler failure", async () => {
    const updateSession = vi.fn(async () =>
      create(UpdateSessionResponseSchema, {
        session: makeSessionProto(),
        warnings: [
          create(SandboxWarningSchema, {
            code: SandboxWarningCode.MAX_DURATION_CAPPED,
            message: "max_duration was capped",
          }),
        ],
      }),
    );
    const warningHandlerError = new Error("handler failed");
    const warningHandler = vi.fn(() => {
      throw warningHandlerError;
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const session = new Session(
      { updateSession } as never,
      makeSessionProto(),
      "tk_test",
      "wss://gateway.tenki.test",
      undefined,
      undefined,
      undefined,
      [],
      warningHandler,
    );

    await expect(session.update({ sticky: false, maxDurationMs: 60_000 })).resolves.toBeUndefined();

    expect(updateSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sticky: false,
        maxDuration: expect.objectContaining({ seconds: 60n, nanos: 0 }),
      }),
    );
    expect(session.warnings).toEqual([
      { code: SandboxWarningCodes.MAX_DURATION_CAPPED, message: "max_duration was capped" },
    ]);
    expect(error).toHaveBeenCalledWith("luxor sandbox warning handler failed", warningHandlerError);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid maxDurationMs %p before RPC",
    async (maxDurationMs) => {
      const updateSession = vi.fn();
      const session = new Session(
        { updateSession } as never,
        makeSessionProto(),
        "tk_test",
        "wss://gateway.tenki.test",
      );

      await expect(session.update({ maxDurationMs })).rejects.toThrow(RangeError);

      expect(updateSession).not.toHaveBeenCalled();
    },
  );

  it("requires sticky with maxDurationMs before RPC", async () => {
    const updateSession = vi.fn();
    const session = new Session({ updateSession } as never, makeSessionProto(), "tk_test", "wss://gateway.tenki.test");

    await expect(session.update({ maxDurationMs: 60_000 })).rejects.toThrow(
      "sticky must be set when maxDurationMs is provided",
    );

    expect(updateSession).not.toHaveBeenCalled();
  });
});

describe("Session.exec status mapping", () => {
  function sessionWith(client: unknown): Session {
    const session = new Session(
      makeRpcClient() as never,
      makeSessionProto(),
      "tk_test",
      "wss://gateway.tenki.test",
      "tenki_session",
    );
    (session as any).dataPlaneClient = client;
    return session;
  }

  it("reports TIMED_OUT when the guest spent the budget, even on exit code 0", async () => {
    // A timed-out run can arrive as exit 0.
    const result = await sessionWith(makeExitFrameClient({ exitCode: 0, timedOut: true, reason: "timeout" })).exec(
      "start-server",
    );

    expect(result.status).toBe("TIMED_OUT");
    expect(result.exitCode).toBe(0);
    expect(result.reason).toBe("timeout");
  });

  it("keeps grace_timeout distinguishable from a clean budget kill", async () => {
    const result = await sessionWith(
      makeExitFrameClient({ exitCode: -1, timedOut: true, reason: "grace_timeout" }),
    ).exec("start-server");

    expect(result.status).toBe("TIMED_OUT");
    expect(result.reason).toBe("grace_timeout");
  });

  it("still reports SUCCEEDED for a clean exit", async () => {
    const result = await sessionWith(makeExitFrameClient({ exitCode: 0, reason: "exit" })).exec("true");

    expect(result.status).toBe("SUCCEEDED");
    expect(result.reason).toBe("exit");
  });

  it("still reports FAILED for a non-zero exit", async () => {
    const result = await sessionWith(makeExitFrameClient({ exitCode: 3, reason: "exit" })).exec("false");

    expect(result.status).toBe("FAILED");
  });
});

describe("Session.exec timeout", () => {
  it("forwards the budget to the guest instead of enforcing it locally", async () => {
    const dataPlane = makeDataPlaneRunClient();
    await makeSession(makeRpcClient(), dataPlane).exec("sleep", { timeoutMs: 12_345 });

    expect(dataPlane.starts[0]?.timeoutMs).toBe(12_345);
  });

  it("leaves the run unbounded when no budget is supplied", async () => {
    const dataPlane = makeDataPlaneRunClient();
    await makeSession(makeRpcClient(), dataPlane).exec("sleep");

    expect(dataPlane.starts[0]?.timeoutMs).toBe(0);
  });

  it("stays pending when the guest ignores the budget", async () => {
    // exec deliberately does not compensate for a guest that ignores the budget.
    const session = new Session(
      makeRpcClient() as never,
      makeSessionProto(),
      "tk_test",
      "wss://gateway.tenki.test",
      "tenki_session",
    );
    (session as any).dataPlaneClient = makeStalledRunClient("starting server\n");

    const settled = await Promise.race([
      session.exec("start-server", { timeoutMs: 50 }).then(
        () => "settled",
        () => "settled",
      ),
      new Promise((resolve) => setTimeout(() => resolve("pending"), 150)),
    ]);
    expect(settled).toBe("pending");
  });

  it("aborts through the caller's AbortSignal", async () => {
    const session = new Session(
      makeRpcClient() as never,
      makeSessionProto(),
      "tk_test",
      "wss://gateway.tenki.test",
      "tenki_session",
    );
    (session as any).dataPlaneClient = makeStalledRunClient("working\n");
    const controller = new AbortController();
    const pending = session.exec("start-server", { signal: controller.signal });
    const reason = new Error("caller gave up");
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
  });
});

describe("Session exposePort wildcard", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("surfaces workspace wildcard readiness from the expose response", async () => {
    const rpcClient = makeRpcClient();
    (rpcClient as any).exposePort = vi.fn(async () =>
      create(ExposePortResponseSchema, {
        port: 3000,
        previewUrl: "https://demo.tenki.us.sb.luxor.sh",
        wildcard: true,
        wildcardStatus: ProtoWildcardStatus.PENDING,
      }),
    );

    const exposed = await makeSession(rpcClient, makeDataPlaneRunClient()).exposePort(3000);

    expect(exposed.wildcard).toBe(true);
    expect(exposed.wildcardStatus).toBe("PENDING");
  });

  it("reports flat previews the same way Go and Python do", async () => {
    const rpcClient = makeRpcClient();
    (rpcClient as any).exposePort = vi.fn(async () =>
      create(ExposePortResponseSchema, { port: 3000, previewUrl: "https://demo.us.sb.luxor.sh" }),
    );

    const exposed = await makeSession(rpcClient, makeDataPlaneRunClient()).exposePort(3000);

    expect(exposed.wildcard).toBe(false);
    expect(exposed.wildcardStatus).toBe("UNSPECIFIED");
    expect(exposed.wildcardStatusReason).toBe("");
  });

  it("surfaces wildcard status on listExposedPorts", async () => {
    const rpcClient = makeRpcClient();
    (rpcClient as any).listExposedPorts = vi.fn(async () =>
      create(ListExposedPortsResponseSchema, {
        ports: [
          {
            port: 3000,
            previewUrl: "https://demo.us.sb.luxor.sh",
            wildcard: true,
            wildcardStatus: ProtoWildcardStatus.FAILED,
            wildcardStatusReason: "certificate issuance failed",
          },
        ],
      }),
    );

    const ports = await makeSession(rpcClient, makeDataPlaneRunClient()).listExposedPorts();

    expect(ports).toHaveLength(1);
    expect(ports[0].wildcard).toBe(true);
    expect(ports[0].wildcardStatus).toBe("FAILED");
    expect(ports[0].wildcardStatusReason).toBe("certificate issuance failed");
  });
});

function makeSession(
  rpcClient: ReturnType<typeof makeRpcClient>,
  dataPlane: ReturnType<typeof makeDataPlaneRunClient>,
): Session {
  const session = new Session(rpcClient as never, makeSessionProto(), "tk_test", "wss://gateway.tenki.test");
  (session as any).dataPlaneClient = dataPlane;
  return session;
}

function makeSessionProto() {
  return create(SandboxSessionSchema, {
    id: "session-1",
    state: SessionState.RUNNING,
    ownerType: "SERVICE",
    ownerId: "self",
  });
}

function makeDataPlaneRunClient(options?: {
  requireStdinClose?: boolean;
  requireSignalAfterStdinClose?: boolean;
  runErrorByCwd?: Record<string, ConnectError>;
}) {
  const followups: string[] = [];
  const signals: RunSignal_Sig[] = [];
  const starts: RunStart[] = [];
  let requestClosedBeforeSignal = false;
  let resolveReadyForSignal: () => void = () => {};
  const readyForSignal = new Promise<void>((resolve) => {
    resolveReadyForSignal = resolve;
  });
  return {
    followups,
    signals,
    starts,
    readyForSignal,
    get requestClosedBeforeSignal() {
      return requestClosedBeforeSignal;
    },
    stat: vi.fn(async () => ({ response: { exists: true, isDir: true } })),
    run: vi.fn((req: AsyncIterable<any>) =>
      (async function* () {
        const iter = req[Symbol.asyncIterator]();
        const first = await iter.next();
        expect(first.value.frame.payload.case).toBe("start");
        starts.push(first.value.frame.payload.value);
        const runError = options?.runErrorByCwd?.[first.value.frame.payload.value.cwd];
        if (runError) throw runError;
        yield { frame: create(RunResponseSchema, { payload: { case: "started", value: { pid: 42n } } }) };
        if (options?.requireStdinClose || options?.requireSignalAfterStdinClose) {
          const next = await iter.next();
          followups.push(next.value.frame.payload.case);
        }
        if (options?.requireSignalAfterStdinClose) {
          const pendingSignal = iter.next();
          const signalReadiness = await Promise.race([
            pendingSignal.then((next) => ({ kind: "next" as const, next })),
            new Promise<{ kind: "pending" }>((resolve) => setTimeout(() => resolve({ kind: "pending" }), 0)),
          ]);
          if (signalReadiness.kind === "next") {
            requestClosedBeforeSignal = signalReadiness.next.done === true;
            if (!signalReadiness.next.done) {
              followups.push(signalReadiness.next.value.frame.payload.case);
              signals.push(signalReadiness.next.value.frame.payload.value.signal);
            }
            resolveReadyForSignal();
          } else {
            resolveReadyForSignal();
            const signalReq = await pendingSignal;
            requestClosedBeforeSignal = signalReq.done === true;
            if (!signalReq.done) {
              followups.push(signalReq.value.frame.payload.case);
              signals.push(signalReq.value.frame.payload.value.signal);
            }
          }
        }
        yield { frame: create(RunResponseSchema, { payload: { case: "stdout", value: new Uint8Array([97]) } }) };
        yield { frame: create(RunResponseSchema, { payload: { case: "stderr", value: new Uint8Array([98]) } }) };
        yield {
          frame: create(RunResponseSchema, {
            payload: {
              case: "exit",
              value: { exitCode: 0, signal: "", timedOut: false, durationMs: 12n, reason: "exit", errno: 0 },
            },
          }),
        };
      })(),
    ),
  };
}

/**
 * Emits output and then stalls without an exit frame - what the guest does while
 * a backgrounded grandchild keeps stdout/stderr open.
 */
function makeStalledRunClient(stdout: string) {
  return {
    stat: vi.fn(async () => ({ response: { exists: true, isDir: true } })),
    run: vi.fn(() =>
      (async function* () {
        yield { frame: create(RunResponseSchema, { payload: { case: "started", value: { pid: 42n } } }) };
        yield {
          frame: create(RunResponseSchema, {
            payload: { case: "stdout", value: new TextEncoder().encode(stdout) },
          }),
        };
        await new Promise(() => {});
      })(),
    ),
  };
}

/**
 * Emits a single exit frame. Lets tests pin how an exit frame's fields map onto
 * ExecResult.status.
 */
function makeExitFrameClient(exit: { exitCode: number; signal?: string; timedOut?: boolean; reason?: string }) {
  return {
    stat: vi.fn(async () => ({ response: { exists: true, isDir: true } })),
    run: vi.fn(() =>
      (async function* () {
        yield { frame: create(RunResponseSchema, { payload: { case: "started", value: { pid: 42n } } }) };
        yield {
          frame: create(RunResponseSchema, {
            payload: {
              case: "exit",
              value: {
                exitCode: exit.exitCode,
                signal: exit.signal ?? "",
                timedOut: exit.timedOut ?? false,
                durationMs: 10n,
                reason: exit.reason ?? "exit",
                errno: 0,
              },
            },
          }),
        };
      })(),
    ),
  };
}

function makeCredentialResponse(routeStatus: DataPlaneRouteStatus, dataPlaneEndpoint = "http://data-plane.test") {
  return create(CreateSessionCredentialResponseSchema, {
    credential: create(SessionCredentialSchema, { credential: "ready" }),
    dataPlaneEndpoint,
    routeStatus,
  });
}

function makeRpcClient() {
  return {
    getSession: vi.fn(async () =>
      create(GetSessionResponseSchema, {
        session: create(SandboxSessionSchema, {
          id: "session-1",
          state: SessionState.RUNNING,
          ownerType: "SERVICE",
          ownerId: "self",
        }),
      }),
    ),
    waitSession: vi.fn(() =>
      (async function* () {
        yield create(WaitSessionResponseSchema, {
          session: create(SandboxSessionSchema, {
            id: "session-1",
            state: SessionState.CREATING,
            ownerType: "SERVICE",
            ownerId: "self",
          }),
        });
        yield create(WaitSessionResponseSchema, {
          session: create(SandboxSessionSchema, {
            id: "session-1",
            state: SessionState.RUNNING,
            ownerType: "SERVICE",
            ownerId: "self",
          }),
          dataPlaneEndpoint: "http://data-plane.test",
          credential: create(SessionCredentialSchema, { credential: "wait-session-credential" }),
          routeStatus: DataPlaneRouteStatus.VERIFIED,
        });
      })(),
    ),
    pauseSession: vi.fn(async (req: { async: boolean }) =>
      create(PauseSessionResponseSchema, {
        session: create(SandboxSessionSchema, {
          id: "session-1",
          state: req.async ? SessionState.PAUSING : SessionState.PAUSED,
          ownerType: "SERVICE",
          ownerId: "self",
        }),
      }),
    ),
    resumeSession: vi.fn(async (req: { async: boolean }) =>
      create(ResumeSessionResponseSchema, {
        session: create(SandboxSessionSchema, {
          id: "session-1",
          state: req.async ? SessionState.RESUMING : SessionState.RUNNING,
          ownerType: "SERVICE",
          ownerId: "self",
        }),
      }),
    ),
    createSessionCredential: vi.fn(async () => makeCredentialResponse(DataPlaneRouteStatus.UNSPECIFIED)),
  };
}

describe("Session waitResumed", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const pausedAt = new Date("2026-11-06T09:00:00Z");
  const repausedAt = new Date("2026-11-06T10:00:00Z");

  function getSessionSequence(
    states: SessionState[],
    lastResumeError?: string,
    pausedAts: Date[] = [],
    pauseSnapshotIds: string[] = [],
  ) {
    let call = 0;
    return vi.fn(async () => {
      const index = Math.min(call++, states.length - 1);
      const state = states[index]!;
      const stopped = state === SessionState.PAUSED || state === SessionState.USER_SHUTDOWN;
      return create(GetSessionResponseSchema, {
        session: create(SandboxSessionSchema, {
          id: "session-1",
          state,
          ownerType: "SERVICE",
          ownerId: "self",
          lastResumeError: stopped ? (lastResumeError ?? "") : "",
          pausedAt: pausedAts[index] ? timestampFromDate(pausedAts[index]) : undefined,
          pauseSnapshotId: pauseSnapshotIds[index],
        }),
      });
    });
  }

  it("resolves once the session reaches RUNNING", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.getSession = getSessionSequence([SessionState.RESUMING, SessionState.RUNNING]);
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await session.waitResumed(10_000);
    expect(session.state).toBe("RUNNING");
  });

  it.each([0, -1])("fails fast for timeout %i", async (timeout) => {
    const rpcClient = makeRpcClient();
    rpcClient.getSession = getSessionSequence([SessionState.RESUMING, SessionState.RUNNING]);
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await expect(session.waitResumed(timeout)).rejects.toEqual(
      expect.objectContaining({
        name: "ResumeWaitTimeoutError",
        message: expect.stringContaining("timeout waiting for session"),
      }),
    );
    expect(rpcClient.getSession).not.toHaveBeenCalled();
  });

  it("resolves when a concurrent pause follows the landed resume", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.getSession = getSessionSequence([SessionState.RESUMING, SessionState.PAUSING, SessionState.PAUSED]);
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await session.waitResumed(10_000);
    expect(session.state).toBe("PAUSING");
  });

  it("keeps polling through a stale PAUSING read before RESUMING is observed", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.getSession = getSessionSequence(
      [SessionState.PAUSING, SessionState.RESUMING, SessionState.PAUSED],
      "restore failed",
      [pausedAt, pausedAt, pausedAt],
    );
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await expect(session.waitResumed(10_000)).rejects.toEqual(expect.objectContaining({ name: "ResumeFailedError" }));
  });

  it("resolves when a pause completes between polls after the resume landed", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.getSession = getSessionSequence([SessionState.RESUMING, SessionState.PAUSED], undefined, [
      pausedAt,
      repausedAt,
    ]);
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await session.waitResumed(10_000);
    expect(session.state).toBe("PAUSED");
  });

  it("throws ResumeFailedError when a snapshot migration swaps the snapshot of a reverted resume", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.getSession = getSessionSequence(
      [SessionState.RESUMING, SessionState.PAUSED],
      undefined,
      [pausedAt, pausedAt],
      ["restored-snapshot", "migrated-snapshot"],
    );
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await expect(session.waitResumed(10_000)).rejects.toEqual(expect.objectContaining({ name: "ResumeFailedError" }));
  });

  it("throws ResumeFailedError with lastResumeError when the session reverts to PAUSED", async () => {
    const restoreErr =
      "snapshot restore failed: reidentify guest network failed after 3 attempts: " +
      "sh: 57: cannot create /etc/netplan/50-cloud-init.yaml: Structure needs cleaning";
    const rpcClient = makeRpcClient();
    rpcClient.getSession = getSessionSequence([SessionState.RESUMING, SessionState.PAUSED], restoreErr, [
      pausedAt,
      pausedAt,
    ]);
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await expect(session.waitResumed(10_000)).rejects.toEqual(
      expect.objectContaining({
        name: "ResumeFailedError",
        message: expect.stringContaining(restoreErr),
      }),
    );
  });

  it("keeps polling through a stale PAUSED read before RESUMING is observed", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.getSession = getSessionSequence(
      [SessionState.PAUSED, SessionState.RESUMING, SessionState.RUNNING],
      "error from a previous, unrelated resume attempt",
    );
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await session.waitResumed(10_000);
    expect(session.state).toBe("RUNNING");
  });

  it("surfaces terminal states", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.getSession = getSessionSequence([SessionState.TERMINATED]);
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await expect(session.waitResumed(10_000)).rejects.toThrow(/terminal state/);
  });
});

describe("Session waitPaused", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function getSessionSequence(states: SessionState[]) {
    let call = 0;
    return vi.fn(async () => {
      const state = states[Math.min(call++, states.length - 1)]!;
      return create(GetSessionResponseSchema, {
        session: create(SandboxSessionSchema, {
          id: "session-1",
          state,
          ownerType: "SERVICE",
          ownerId: "self",
        }),
      });
    });
  }

  it("resolves once the session reaches PAUSED", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.getSession = getSessionSequence([SessionState.PAUSING, SessionState.PAUSED]);
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await session.waitPaused(10_000);
    expect(session.state).toBe("PAUSED");
  });

  it("notices a pause within one short poll, also after temporary errors", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const sequence = getSessionSequence([...Array<SessionState>(12).fill(SessionState.PAUSING), SessionState.PAUSED]);
    const rpcClient = makeRpcClient();
    rpcClient.getSession = vi
      .fn(sequence)
      .mockRejectedValueOnce(new ConnectError("session not found", Code.NotFound))
      .mockRejectedValueOnce(new ConnectError("gateway unavailable", Code.Unavailable));
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    const waiting = session.waitPaused(60_000).then(() => Date.now() - start);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(await waiting).toBe(1_400);
    expect(rpcClient.getSession).toHaveBeenCalledTimes(15);
  });

  it("bounds the polls over a long pause", async () => {
    vi.useFakeTimers();
    const rpcClient = makeRpcClient();
    rpcClient.getSession = getSessionSequence([SessionState.PAUSING]);
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    const assertion = expect(session.waitPaused()).rejects.toThrow(/timeout waiting for session/);
    await vi.advanceTimersByTimeAsync(181_000);
    await assertion;

    // 30 polls in the first 3s, 48 more up to 15s, then one per second through the deadline.
    expect(rpcClient.getSession).toHaveBeenCalledTimes(244);
  });

  it("sees a pause that lands just before the deadline", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    // The 79th poll is at 15s; the pause lands before the next one, which the deadline pulls in to 15.75s.
    const rpcClient = makeRpcClient();
    rpcClient.getSession = getSessionSequence([
      ...Array<SessionState>(79).fill(SessionState.PAUSING),
      SessionState.PAUSED,
    ]);
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    const waiting = session.waitPaused(15_750).then(() => Date.now() - start);
    await vi.advanceTimersByTimeAsync(20_000);

    expect(await waiting).toBe(15_750);
  });

  it("keeps its poll schedule when the wall clock steps back", async () => {
    vi.useFakeTimers();
    const rpcClient = makeRpcClient();
    rpcClient.getSession = getSessionSequence([SessionState.PAUSING]);
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    const assertion = expect(session.waitPaused(20_000)).rejects.toThrow(/timeout waiting for session/);
    await vi.advanceTimersByTimeAsync(10_000);
    vi.setSystemTime(Date.now() - 3_600_000);
    await vi.advanceTimersByTimeAsync(11_000);
    await assertion;

    // 30 polls in the first 3s, 48 more up to 15s, then one per second through the 20s deadline.
    expect(rpcClient.getSession).toHaveBeenCalledTimes(84);
  });

  it.each([0, -1])("treats timeout %i as unbounded", async (timeout) => {
    const rpcClient = makeRpcClient();
    rpcClient.getSession = getSessionSequence([SessionState.PAUSING, SessionState.PAUSED]);
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await session.waitPaused(timeout);
    expect(session.state).toBe("PAUSED");
  });

  it("allows an unbounded wait to be aborted", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.getSession = getSessionSequence([SessionState.PAUSING]);
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    const controller = new AbortController();

    const waiting = session.waitPaused(0, controller.signal);
    controller.abort(new Error("stop waiting"));

    await expect(waiting).rejects.toThrow("stop waiting");
  });

  it("retries a temporary not-found response", async () => {
    const rpcClient = makeRpcClient();
    let calls = 0;
    rpcClient.getSession = vi.fn(async () => {
      calls++;
      if (calls === 1) throw new ConnectError("session not found", Code.NotFound);
      return create(GetSessionResponseSchema, {
        session: create(SandboxSessionSchema, {
          id: "session-1",
          state: SessionState.PAUSED,
          ownerType: "SERVICE",
          ownerId: "self",
        }),
      });
    });
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await session.waitPaused(10_000);

    expect(session.state).toBe("PAUSED");
    expect(calls).toBe(2);
  });

  it("rethrows mapped non-not-found errors", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.getSession = vi.fn(async () => {
      throw new ConnectError("bad token", Code.Unauthenticated);
    });
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await expect(session.waitPaused(10)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it("throws PauseFailedError when the pause rolls back", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.getSession = getSessionSequence([SessionState.PAUSING, SessionState.RUNNING]);
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await expect(session.waitPaused(10_000)).rejects.toBeInstanceOf(PauseFailedError);
  });
});

function sessionProtoInState(state: SessionState, terminalError = "") {
  return create(SandboxSessionSchema, {
    id: "session-1",
    state,
    ownerType: "SERVICE",
    ownerId: "self",
    terminalError,
  });
}

function getSessionStates(states: SessionState[], terminalError = "") {
  let call = 0;
  return vi.fn(async () =>
    create(GetSessionResponseSchema, {
      session: sessionProtoInState(states[Math.min(call++, states.length - 1)]!, terminalError),
    }),
  );
}

describe("Session terminal-state waits", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("waitPaused throws SessionTerminatedError with the terminal reason", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.getSession = getSessionStates([SessionState.TERMINATED], "host lost");
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    const err = await session.waitPaused(10_000).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionTerminatedError);
    expect((err as Error).message).toBe("session entered terminal state: TERMINATED: host lost");
  });

  it("waitResumed throws SessionTerminatedError without a reason suffix when none is set", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.getSession = getSessionStates([SessionState.TERMINATING]);
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    const err = await session.waitResumed(10_000).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionTerminatedError);
    expect((err as Error).message).toBe("session entered terminal state: TERMINATING");
  });

  it("waitReady keeps the message unwrapped on the stream path", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.waitSession = vi.fn(() =>
      (async function* () {
        yield create(WaitSessionResponseSchema, { session: sessionProtoInState(SessionState.TERMINATED, "boom") });
      })(),
    );
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    (session as any).state = "CREATING";

    const err = await session.waitReady(1_000).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionTerminatedError);
    expect((err as Error).message).toBe("session entered terminal state: TERMINATED: boom");
  });

  it("waitReady throws SessionTerminatedError on the polling path", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.waitSession = vi.fn(() => {
      throw new ConnectError("unimplemented", Code.Unimplemented);
    });
    rpcClient.getSession = getSessionStates([SessionState.TERMINATED], "boom");
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    (session as any).state = "CREATING";

    await expect(session.waitReady(1_000)).rejects.toBeInstanceOf(SessionTerminatedError);
  });

  it("never retries a SessionTerminatedError from a wait", () => {
    const terminal = new SessionTerminatedError("session entered terminal state: TERMINATED: connection reset by peer");
    expect(isRetryableWaitStreamError(terminal)).toBe(false);
    expect(isRetryableWaitPollError(terminal)).toBe(false);
  });
});

describe("Session pause", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("submits an async pause and polls until PAUSED", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.getSession = getSessionStates([SessionState.PAUSING, SessionState.PAUSED]);
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await session.pause();

    expect(rpcClient.pauseSession).toHaveBeenCalledTimes(1);
    expect(rpcClient.pauseSession).toHaveBeenCalledWith(expect.objectContaining({ async: true }));
    expect(rpcClient.getSession).toHaveBeenCalledTimes(2);
    expect(session.state).toBe("PAUSED");
  });

  it("returns without polling when the host paused synchronously", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.pauseSession = vi.fn(async () =>
      create(PauseSessionResponseSchema, { session: sessionProtoInState(SessionState.PAUSED) }),
    );
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await session.pause();

    expect(rpcClient.getSession).not.toHaveBeenCalled();
    expect(session.state).toBe("PAUSED");
  });

  it("surfaces a rolled-back pause as PauseFailedError", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.getSession = getSessionStates([SessionState.PAUSING, SessionState.RUNNING]);
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await expect(session.pause()).rejects.toBeInstanceOf(PauseFailedError);
  });

  it("surfaces a session that terminates while pausing as SessionTerminatedError", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.getSession = getSessionStates([SessionState.TERMINATED]);
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await expect(session.pause()).rejects.toBeInstanceOf(SessionTerminatedError);
  });

  it("raises a rejected PauseSession without polling", async () => {
    const rpcClient = makeRpcClient();
    rpcClient.pauseSession = vi.fn(async () => {
      throw new ConnectError("cannot pause session in current state", Code.FailedPrecondition);
    });
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await expect(session.pause()).rejects.toBeInstanceOf(InvalidStateError);
    expect(rpcClient.getSession).not.toHaveBeenCalled();
  });

  it("keeps polling through a transient Unavailable poll", async () => {
    const rpcClient = makeRpcClient();
    let polls = 0;
    rpcClient.getSession = vi.fn(async () => {
      if (++polls === 1) throw new ConnectError("HTTP status 503 Service Unavailable", Code.Unavailable);
      return create(GetSessionResponseSchema, { session: sessionProtoInState(SessionState.PAUSED) });
    });
    const session = makeSession(rpcClient, makeDataPlaneRunClient());

    await session.pause();

    expect(rpcClient.getSession).toHaveBeenCalledTimes(2);
    expect(session.state).toBe("PAUSED");
  });
});

describe("automatic resume", () => {
  const paused = new ConnectError("session not RUNNING (state=PAUSED)", Code.FailedPrecondition);

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("shares a wake and a fresh credential across file calls and commands after a pause", async () => {
    const rpc = makeRpcClient();
    rpc.getSession = getSessionStates([SessionState.PAUSED]);
    const old = makeDataPlaneRunClient();
    const session = makeSession(rpc, old);
    await session.refresh();
    const resumed = makeDataPlaneRunClient();
    vi.spyOn(transport, "createDataPlaneClient").mockReturnValue(resumed as never);
    rpc.createSessionCredential.mockImplementation(async () => {
      if (session.state === "PAUSED") throw paused;
      return create(CreateSessionCredentialResponseSchema, {
        credential: { credential: "fresh", fileUserSupported: true },
        dataPlaneEndpoint: "http://new-node.test",
        routeStatus: DataPlaneRouteStatus.VERIFIED,
      });
    });

    const [file, command] = await Promise.all([session.fs.stat("result", { user: "root" }), session.exec("id")]);

    expect(file.path).toBe("result");
    expect(command.exitCode).toBe(0);
    expect(session.state).toBe("RUNNING");
    expect(rpc.createSessionCredential).toHaveBeenCalledTimes(2);
    expect(rpc.resumeSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionId: session.id, async: false }),
    );
    expect(old.stat).not.toHaveBeenCalled();
    expect(old.run).not.toHaveBeenCalled();
    expect(resumed.stat).toHaveBeenCalledOnce();
    expect(resumed.run).toHaveBeenCalledOnce();
    expect(transport.createDataPlaneClient).toHaveBeenCalledOnce();
    session.release();
  });

  it("shares a new lookup when refresh observes PAUSED during credential acquisition", async () => {
    const rpc = makeRpcClient();
    rpc.getSession = getSessionStates([SessionState.PAUSED]);
    const session = new Session(rpc as never, sessionProtoInState(SessionState.PAUSED), "lx_test", "");
    const resumed = makeDataPlaneRunClient();
    vi.spyOn(transport, "createDataPlaneClient").mockReturnValue(resumed as never);
    const pending = Promise.withResolvers<never>();
    rpc.createSessionCredential
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(paused)
      .mockResolvedValue(makeCredentialResponse(DataPlaneRouteStatus.VERIFIED));

    const first = session.fs.stat("first");
    await session.refresh();
    const second = session.fs.stat("second");
    pending.reject(paused);

    await expect(Promise.all([first, second])).resolves.toMatchObject([{ path: "first" }, { path: "second" }]);
    expect(rpc.resumeSession).toHaveBeenCalledOnce();
    expect(rpc.createSessionCredential).toHaveBeenCalledTimes(3);
    expect(resumed.stat).toHaveBeenCalledTimes(2);
    session.release();
  });

  it("discards a stale grant when background renewal observes PAUSED and never wakes twice", async () => {
    const rpc = makeRpcClient();
    const old = makeDataPlaneRunClient();
    const session = makeSession(rpc, old);
    const pending = Promise.withResolvers<ReturnType<typeof makeCredentialResponse>>();
    rpc.createSessionCredential.mockReturnValueOnce(pending.promise).mockRejectedValue(paused);

    const file = session.fs.stat("result", { user: "root" });
    const command = session.exec("pwd");
    await expect(session.renewDataPlaneCredential()).rejects.toBeInstanceOf(InvalidStateError);
    expect(rpc.resumeSession).not.toHaveBeenCalled();
    pending.resolve(makeCredentialResponse(DataPlaneRouteStatus.VERIFIED));

    await expect(file).rejects.toBeInstanceOf(InvalidStateError);
    await expect(command).rejects.toBeInstanceOf(InvalidStateError);
    expect(rpc.resumeSession).toHaveBeenCalledOnce();
    expect(rpc.createSessionCredential).toHaveBeenCalledTimes(4);
    expect(old.stat).not.toHaveBeenCalled();
    expect(old.run).not.toHaveBeenCalled();
    session.release();
  });

  it("shares one capability refresh when named callers join a plain bootstrap", async () => {
    const rpc = makeRpcClient();
    const session = new Session(rpc as never, makeSessionProto(), "lx_test", "");
    const dataPlane = makeDataPlaneRunClient();
    vi.spyOn(transport, "createDataPlaneClient").mockReturnValue(dataPlane as never);
    const placed = makeCredentialResponse(DataPlaneRouteStatus.VERIFIED);
    placed.credential!.fileUserSupported = true;
    placed.credential!.runAsUserSupported = true;
    rpc.createSessionCredential
      .mockResolvedValueOnce(makeCredentialResponse(DataPlaneRouteStatus.VERIFIED))
      .mockResolvedValue(placed);

    const calls = [session.fs.stat("first"), session.fs.stat("second", { user: "root" }), session.requireRunAsUser()];
    await Promise.all(calls);
    expect(rpc.createSessionCredential).toHaveBeenCalledTimes(2);
    expect(dataPlane.stat).toHaveBeenCalledTimes(2);
    session.release();
  });

  it("refreshes capabilities after a named caller joins consecutive plain bootstraps", async () => {
    const rpc = makeRpcClient();
    const session = new Session(rpc as never, makeSessionProto(), "lx_test", "");
    const dataPlane = makeDataPlaneRunClient();
    vi.spyOn(transport, "createDataPlaneClient").mockReturnValue(dataPlane as never);
    const placed = makeCredentialResponse(DataPlaneRouteStatus.VERIFIED);
    placed.credential!.fileUserSupported = true;
    rpc.createSessionCredential.mockResolvedValue(placed);
    const plain = () => {
      const done = Promise.withResolvers<boolean>();
      return { done, pending: { result: done.promise, callers: [] as unknown[], refreshed: false } };
    };
    const first = plain();
    const second = plain();
    const slot = session as unknown as { operationCredential?: unknown };
    slot.operationCredential = first.pending;

    const named = session.fs.stat("named", { user: "root" });
    await vi.waitFor(() => expect(first.pending.callers).toHaveLength(1));
    // Another caller's plain bootstrap takes the slot just as the first one finishes.
    slot.operationCredential = second.pending;
    first.done.resolve(true);
    await vi.waitFor(() => expect(second.pending.callers).toHaveLength(1));
    slot.operationCredential = undefined;
    second.done.resolve(true);

    await expect(named).resolves.toMatchObject({ path: "named" });
    expect(rpc.createSessionCredential).toHaveBeenCalledOnce();
    session.release();
  });

  it("uses a shared post-resume grant as the named caller's capability refresh", async () => {
    const rpc = makeRpcClient();
    const session = new Session(rpc as never, makeSessionProto(), "lx_test", "");
    const dataPlane = makeDataPlaneRunClient();
    vi.spyOn(transport, "createDataPlaneClient").mockReturnValue(dataPlane as never);
    rpc.createSessionCredential
      .mockRejectedValueOnce(paused)
      .mockResolvedValue(makeCredentialResponse(DataPlaneRouteStatus.VERIFIED));
    await Promise.all([
      expect(session.fs.stat("first")).resolves.toMatchObject({ path: "first" }),
      expect(session.fs.stat("second", { user: "root" })).rejects.toBeInstanceOf(CapabilityUnavailableError),
    ]);
    expect(rpc.createSessionCredential).toHaveBeenCalledTimes(2);
    expect(rpc.resumeSession).toHaveBeenCalledOnce();
    expect(dataPlane.stat).toHaveBeenCalledOnce();
    session.release();
  });

  it.each(["grant", "pause"])("ignores a late background %s after a newer grant", async (result) => {
    const rpc = makeRpcClient();
    const session = makeSession(rpc, makeDataPlaneRunClient());
    const pending = Promise.withResolvers<ReturnType<typeof makeCredentialResponse>>();
    const fresh = makeCredentialResponse(DataPlaneRouteStatus.VERIFIED, "http://fresh.test");
    fresh.credential!.fileUserSupported = true;
    rpc.createSessionCredential.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(fresh);
    const connect = vi.spyOn(transport, "createDataPlaneClient").mockReturnValue(makeDataPlaneRunClient() as never);

    const background = session.renewDataPlaneCredential();
    await session.fs.stat("first", { user: "root" });
    if (result === "pause") pending.reject(paused);
    else pending.resolve(makeCredentialResponse(DataPlaneRouteStatus.VERIFIED, "http://old.test"));
    await expect(background).resolves.toBe(true);
    await session.fs.stat("second", { user: "root" });
    expect(connect).toHaveBeenCalledOnce();
    expect(rpc.createSessionCredential).toHaveBeenCalledTimes(2);
    session.release();
  });

  it.each([
    { read: "refresh", confirmed: SessionState.RUNNING, state: "RUNNING" },
    { read: "waitResumed", confirmed: SessionState.RUNNING, state: "RUNNING" },
    { read: "refresh", confirmed: SessionState.PAUSED, state: "PAUSED" },
  ] as const)("confirms a PAUSED $read that crossed a resume ($state)", async ({ read, confirmed, state }) => {
    const rpc = makeRpcClient();
    const session = new Session(rpc as never, sessionProtoInState(SessionState.PAUSED), "lx_test", "");
    const resumed = makeDataPlaneRunClient();
    vi.spyOn(transport, "createDataPlaneClient").mockReturnValue(resumed as never);
    rpc.createSessionCredential
      .mockRejectedValueOnce(paused)
      .mockResolvedValue(makeCredentialResponse(DataPlaneRouteStatus.VERIFIED));
    const states = getSessionStates([SessionState.PAUSED, confirmed]);
    rpc.getSession = vi
      .fn(() => states())
      .mockImplementationOnce(async () => {
        const resp = await states();
        await session.fs.stat("file");
        return resp;
      });

    await session[read]();
    expect(session.state).toBe(state);
    expect(states).toHaveBeenCalledTimes(2);
    expect(session.dataPlaneRPC()).toBe(state === "RUNNING" ? resumed : undefined);
    session.release();
  });

  it.each([{ replaced: false }, { replaced: true }])(
    "stops probing a host retired during the edge backoff (replaced: $replaced)",
    async ({ replaced }) => {
      const rpc = makeRpcClient();
      const retired = makeDataPlaneRunClient();
      const live = makeDataPlaneRunClient();
      const session = makeSession(rpc, retired);
      vi.spyOn(transport, "createDataPlaneClient").mockReturnValue(live as never);
      retired.stat.mockImplementation(async () => {
        await session.pauseAsync();
        if (replaced) {
          rpc.createSessionCredential.mockResolvedValue(makeCredentialResponse(DataPlaneRouteStatus.UNSPECIFIED));
          await session.renewDataPlaneCredential();
        }
        throw new ConnectError("HTTP status 404 Not Found", Code.Unimplemented);
      });

      const stat = session.fs.stat("file");
      if (replaced) await expect(stat).resolves.toMatchObject({ path: "file" });
      else await expect(stat).rejects.toThrow("data-plane endpoint unavailable");
      expect(retired.stat).toHaveBeenCalledOnce();
      expect(live.stat).toHaveBeenCalledTimes(replaced ? 2 : 0);
      session.release();
    },
  );

  it("renews an expired credential and resumes before dispatch", async () => {
    const rpc = makeRpcClient();
    const session = new Session(rpc as never, makeSessionProto(), "lx_test", "");
    const old = makeDataPlaneRunClient();
    const resumed = makeDataPlaneRunClient();
    vi.spyOn(transport, "createDataPlaneClient")
      .mockReturnValueOnce(old as never)
      .mockReturnValue(resumed as never);
    const expired = makeCredentialResponse(DataPlaneRouteStatus.VERIFIED, "http://old.test");
    expired.credential!.expiresAt = timestampFromDate(new Date(Date.now() - 1_000));
    rpc.createSessionCredential
      .mockResolvedValueOnce(expired)
      .mockRejectedValueOnce(paused)
      .mockResolvedValue(makeCredentialResponse(DataPlaneRouteStatus.VERIFIED));
    await session.renewDataPlaneCredential();

    await expect(session.fs.stat("file")).resolves.toMatchObject({ path: "file" });
    expect(old.stat).not.toHaveBeenCalled();
    expect(rpc.resumeSession).toHaveBeenCalledOnce();
    expect(rpc.createSessionCredential).toHaveBeenCalledTimes(3);
    session.release();
  });

  it.each([
    { write: "extend", readFails: false },
    { write: "update", readFails: false },
    { write: "extend", readFails: true },
  ] as const)(
    "rereads a PAUSED $write that crossed a resume (read fails: $readFails)",
    async ({ write, readFails }) => {
      const rpc = makeRpcClient();
      const session = makeSession(rpc, makeDataPlaneRunClient());
      const rebound = makeDataPlaneRunClient();
      vi.spyOn(transport, "createDataPlaneClient").mockReturnValue(rebound as never);
      rpc.createSessionCredential.mockResolvedValue(makeCredentialResponse(DataPlaneRouteStatus.VERIFIED));
      const respond = async () => {
        await session.pauseAsync();
        await session.renewDataPlaneCredential();
        return { session: sessionProtoInState(SessionState.PAUSED), warnings: [] };
      };
      Object.assign(rpc, { extendSession: vi.fn(respond), updateSession: vi.fn(respond) });
      rpc.pauseSession.mockResolvedValue({ session: makeSessionProto() } as never);
      if (readFails) rpc.getSession.mockRejectedValue(new ConnectError("denied", Code.PermissionDenied));

      await (write === "extend" ? session.extend(1_000) : session.update({ tags: ["tag"] }));
      expect(session.dataPlaneRPC()).toBe(rebound);
      expect(session.state).toBe("RUNNING");
      expect(rpc.getSession).toHaveBeenCalledOnce();
      session.release();
    },
  );

  it("honors the client's opt-out on handles from get", async () => {
    const resumeSession = vi.fn();
    const client = new TenkiSandbox({
      authToken: "lx_test",
      autoResume: false,
      transport: createRouterTransport((router) =>
        router.service(SandboxService, {
          getSession: () => ({ session: sessionProtoInState(SessionState.PAUSED) }),
          createSessionCredential: () => {
            throw paused;
          },
          resumeSession,
        }),
      ),
    });
    const session = await client.get("session-1");
    await Promise.all([
      expect(session.readFile("file")).rejects.toBeInstanceOf(InvalidStateError),
      expect(session.exec("pwd")).rejects.toBeInstanceOf(InvalidStateError),
    ]);
    expect(resumeSession).not.toHaveBeenCalled();
  });

  it("does not wake from background renewal, readiness or a dial", async () => {
    const rpc = makeRpcClient();
    const session = makeSession(rpc, makeDataPlaneRunClient());
    rpc.createSessionCredential.mockRejectedValue(paused);
    await expect(session.renewDataPlaneCredential()).rejects.toBeInstanceOf(InvalidStateError);
    await expect(session.ensureDataPlane()).rejects.toBeInstanceOf(InvalidStateError);
    await expect(session.dial("/tmp/sock")).rejects.toBeInstanceOf(InvalidStateError);
    expect(rpc.resumeSession).not.toHaveBeenCalled();
  });

  it("rechecks stale state and propagates a denied wake without dispatch or replay", async () => {
    const rpc = makeRpcClient();
    const session = new Session(
      rpc as never,
      sessionProtoInState(SessionState.PAUSED),
      "lx_test",
      "",
      undefined,
      1000,
      {
        credential: create(SessionCredentialSchema, { credential: "preissued" }),
      },
    );
    rpc.createSessionCredential
      .mockRejectedValueOnce(new ConnectError("denied", Code.PermissionDenied))
      .mockRejectedValue(paused);
    rpc.resumeSession.mockRejectedValueOnce(new ConnectError("restore failed", Code.Aborted));
    await expect(session.writeFile("out", "data")).rejects.toThrow("denied");
    expect(rpc.resumeSession).not.toHaveBeenCalled();
    await Promise.all([
      expect(session.writeFile("out", "data")).rejects.toThrow("restore failed"),
      expect(session.exec("pwd")).rejects.toThrow("restore failed"),
    ]);
    expect(rpc.resumeSession).toHaveBeenCalledOnce();
    await expect(session.mkdir("dir")).rejects.toBeInstanceOf(InvalidStateError);
    expect(rpc.resumeSession).toHaveBeenCalledTimes(2);
    expect(rpc.createSessionCredential).toHaveBeenCalledTimes(4);
  });

  it("does not wake for a read stream cancelled during credential acquisition", async () => {
    const rpc = makeRpcClient();
    const session = new Session(rpc as never, makeSessionProto(), "lx_test", "");
    const pending = Promise.withResolvers<never>();
    rpc.createSessionCredential.mockReturnValueOnce(pending.promise);
    const stream = await session.fs.readStream("file");
    await stream.cancel();
    pending.reject(paused);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(rpc.resumeSession).not.toHaveBeenCalled();
  });

  it("stops readiness probes when a reader cancels during the edge backoff", async () => {
    vi.useFakeTimers();
    const dataPlane = makeDataPlaneRunClient();
    dataPlane.stat.mockRejectedValue(new ConnectError("HTTP status 404 Not Found", Code.Unimplemented));
    const session = makeSession(makeRpcClient(), dataPlane);
    const stream = await session.fs.readStream("file");
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    await stream.cancel();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(dataPlane.stat).toHaveBeenCalledOnce();
    expect(dataPlane.stat.mock.calls[0]?.[1]?.signal.aborted).toBe(true);
    expect(session.dataPlaneProvisioningPending(dataPlane as never)).toBe(true);
  });

  it("does not wake for a command cancelled during credential acquisition", async () => {
    const rpc = makeRpcClient();
    const session = new Session(rpc as never, makeSessionProto(), "lx_test", "");
    const controller = new AbortController();
    rpc.createSessionCredential.mockImplementation(async () => {
      await Promise.resolve();
      controller.abort(new Error("abandoned"));
      throw paused;
    });
    await expect(session.exec("pwd", { signal: controller.signal })).rejects.toThrow("abandoned");
    expect(rpc.resumeSession).not.toHaveBeenCalled();
  });

  it("discards a pre-pause grant that lands after PAUSED on a handle with no host yet", async () => {
    const rpc = makeRpcClient();
    const session = new Session(rpc as never, makeSessionProto(), "lx_test", "");
    const connect = vi.spyOn(transport, "createDataPlaneClient");
    const early = Promise.withResolvers<ReturnType<typeof makeCredentialResponse>>();
    rpc.createSessionCredential.mockReturnValueOnce(early.promise).mockRejectedValue(paused);

    const lookup = session.renewDataPlaneCredential();
    await expect(session.renewDataPlaneCredential()).rejects.toBeInstanceOf(InvalidStateError);
    early.resolve(makeCredentialResponse(DataPlaneRouteStatus.VERIFIED, "http://retired.test"));

    await expect(lookup).resolves.toBe(false);
    expect(connect).not.toHaveBeenCalled();
    expect(session.dataPlaneRPC()).toBeUndefined();
  });

  it.each([
    { state: "USER_SHUTDOWN", waits: false },
    { state: "PAUSING", waits: true },
  ])("does not resume a $state session and waits for it: $waits", async ({ state, waits }) => {
    vi.useFakeTimers();
    const rpc = makeRpcClient();
    const session = new Session(rpc as never, makeSessionProto(), "lx_test", "", undefined, 1_000);
    rpc.createSessionCredential.mockRejectedValue(
      new ConnectError(`session not RUNNING (state=${state})`, Code.FailedPrecondition),
    );

    const failure = session.fs.stat("file").catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await failure).toBeInstanceOf(waits ? DataPlaneNotReadyError : InvalidStateError);
    expect(rpc.createSessionCredential.mock.calls.length > 1).toBe(waits);
    expect(rpc.resumeSession).not.toHaveBeenCalled();
  });

  it("sends nothing more when the only caller cancels during the resume", async () => {
    const rpc = makeRpcClient();
    const session = new Session(rpc as never, sessionProtoInState(SessionState.PAUSED), "lx_test", "");
    const controller = new AbortController();
    rpc.createSessionCredential.mockRejectedValue(paused);
    rpc.resumeSession.mockImplementationOnce(async () => {
      controller.abort(new Error("abandoned"));
      return create(ResumeSessionResponseSchema, { session: sessionProtoInState(SessionState.RUNNING) });
    });

    await expect(session.exec("pwd", { signal: controller.signal })).rejects.toThrow("abandoned");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(session.state).toBe("RUNNING");
    expect(rpc.createSessionCredential).toHaveBeenCalledOnce();
  });

  it("stops waiting for placement once every caller cancels", async () => {
    vi.useFakeTimers();
    const rpc = makeRpcClient();
    const session = new Session(rpc as never, makeSessionProto(), "lx_test", "", undefined, 60_000);
    rpc.createSessionCredential.mockResolvedValue(makeCredentialResponse(DataPlaneRouteStatus.NOT_READY, ""));
    const controllers = [new AbortController(), new AbortController()];
    const runs = controllers.map(({ signal }) => expect(session.exec("pwd", { signal })).rejects.toThrow("abandoned"));

    await vi.advanceTimersByTimeAsync(0);
    controllers[0]!.abort(new Error("abandoned"));
    await vi.advanceTimersByTimeAsync(50);
    expect(rpc.createSessionCredential).toHaveBeenCalledTimes(2);
    controllers[1]!.abort(new Error("abandoned"));
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all(runs);
    expect(rpc.createSessionCredential).toHaveBeenCalledTimes(2);
  });

  it.each([
    { retired: false, title: "a resume outlasts the budget" },
    { retired: true, title: "the host is retired mid-budget" },
  ])("gives the resumed host a full establishment budget when $title", async ({ retired }) => {
    vi.useFakeTimers();
    const budget = 1_000;
    const notServing = new ConnectError("HTTP status 404 Not Found", Code.Unimplemented);
    const rpc = makeRpcClient();
    const old = makeDataPlaneRunClient();
    const resumed = makeDataPlaneRunClient();
    const session = new Session(rpc as never, makeSessionProto(), "lx_test", "", undefined, budget);
    if (retired) (session as any).dataPlaneClient = old;
    vi.spyOn(transport, "createDataPlaneClient").mockReturnValue(resumed as never);
    old.run.mockImplementation(() =>
      (async function* () {
        await new Promise((resolve) => setTimeout(resolve, budget - 100));
        (session as any).resetDataPlane();
        throw notServing;
      })(),
    );
    const servesAt = budget * 5 + (retired ? budget - 100 : 0) + budget / 2;
    const started = Date.now();
    const serve = resumed.run.getMockImplementation()!;
    resumed.run.mockImplementation((req) =>
      Date.now() - started < servesAt
        ? (async function* () {
            throw notServing;
          })()
        : serve(req),
    );
    rpc.createSessionCredential
      .mockRejectedValueOnce(paused)
      .mockResolvedValue(makeCredentialResponse(DataPlaneRouteStatus.UNSPECIFIED));
    rpc.resumeSession.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, budget * 5));
      return create(ResumeSessionResponseSchema, { session: sessionProtoInState(SessionState.RUNNING) });
    });

    const run = expect(session.exec("id")).resolves.toMatchObject({ exitCode: 0 });
    await vi.advanceTimersByTimeAsync(budget * 10);
    await run;
    expect(old.run).toHaveBeenCalledTimes(retired ? 1 : 0);
    session.release();
  });

  it("keeps a live file caller when the command that started the lookup cancels", async () => {
    const rpc = makeRpcClient();
    const session = new Session(rpc as never, makeSessionProto(), "lx_test", "");
    const controller = new AbortController();
    const resumed = makeDataPlaneRunClient();
    vi.spyOn(transport, "createDataPlaneClient").mockReturnValue(resumed as never);
    rpc.createSessionCredential
      .mockImplementationOnce(async () => {
        await Promise.resolve();
        controller.abort(new Error("abandoned"));
        throw paused;
      })
      .mockResolvedValue(makeCredentialResponse(DataPlaneRouteStatus.VERIFIED));
    const command = session.exec("pwd", { signal: controller.signal });
    const file = session.fs.stat("result");
    await expect(command).rejects.toThrow("abandoned");
    await expect(file).resolves.toMatchObject({ path: "result" });
    expect(rpc.resumeSession).toHaveBeenCalledOnce();
    expect(resumed.run).not.toHaveBeenCalled();
    session.release();
  });

  it.each(["release", "cancel"])("stops automatic retries after %s", async (action) => {
    vi.useFakeTimers();
    const rpc = makeRpcClient();
    const session = new Session(rpc as never, makeSessionProto(), "lx_test", "");
    const controller = new AbortController();
    rpc.createSessionCredential.mockRejectedValue(paused);
    rpc.resumeSession.mockImplementationOnce(async () => {
      if (action === "release") session.release();
      else controller.abort(new Error("abandoned"));
      throw new ConnectError("try again", Code.Unavailable);
    });
    const result = expect(session.exec("pwd", { signal: controller.signal })).rejects.toThrow(
      action === "release" ? /closed or released/ : /abandoned/,
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await result;
    expect(rpc.resumeSession).toHaveBeenCalledOnce();
  });

  it("keeps the terminal state when a resume response arrives after close", async () => {
    const rpc = {
      ...makeRpcClient(),
      terminateSession: async () => ({ session: sessionProtoInState(SessionState.TERMINATED) }),
    };
    const session = new Session(rpc as never, makeSessionProto(), "lx_test", "");
    rpc.createSessionCredential.mockRejectedValue(paused);
    rpc.resumeSession.mockImplementationOnce(async () => {
      await session.close();
      return create(ResumeSessionResponseSchema, { session: sessionProtoInState(SessionState.RUNNING) });
    });
    await expect(session.fs.stat("result")).rejects.toThrow(/closed or released/);
    expect(session.state).toBe("TERMINATED");
    expect(rpc.createSessionCredential).toHaveBeenCalledOnce();
  });

  it("refuses named users if the resumed host no longer supports them", async () => {
    const rpc = makeRpcClient();
    const session = new Session(rpc as never, makeSessionProto(), "lx_test", "", undefined, 1000, {
      credential: create(SessionCredentialSchema, {
        credential: "preissued",
        fileUserSupported: true,
        runAsUserSupported: true,
      }),
    });
    const resumed = makeDataPlaneRunClient();
    vi.spyOn(transport, "createDataPlaneClient").mockReturnValue(resumed as never);
    rpc.createSessionCredential
      .mockRejectedValueOnce(paused)
      .mockResolvedValue(makeCredentialResponse(DataPlaneRouteStatus.VERIFIED));
    await Promise.all([
      expect(session.fs.stat("result", { user: "root" })).rejects.toBeInstanceOf(CapabilityUnavailableError),
      expect(session.exec("id", { user: "root" })).rejects.toBeInstanceOf(CapabilityUnavailableError),
    ]);
    expect(rpc.resumeSession).toHaveBeenCalledOnce();
    expect(resumed.stat).not.toHaveBeenCalled();
    expect(resumed.run).not.toHaveBeenCalled();
    session.release();
  });

  it("never replays a dispatched command that reports a paused state", async () => {
    const rpc = makeRpcClient();
    const dataPlane = makeDataPlaneRunClient({ runErrorByCwd: { project: paused } });
    const session = makeSession(rpc, dataPlane);
    await expect(session.exec("pwd", { cwd: "project" })).rejects.toBeInstanceOf(InvalidStateError);
    expect(dataPlane.run).toHaveBeenCalledOnce();
    expect(rpc.createSessionCredential).not.toHaveBeenCalled();
    expect(rpc.resumeSession).not.toHaveBeenCalled();
  });
});

describe("Session resume", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const tornDown = () => new ConnectError("paused source is still being torn down, retry shortly", Code.Unavailable);
  const resumed = () => create(ResumeSessionResponseSchema, { session: sessionProtoInState(SessionState.RUNNING) });

  function pausedSession(rpcClient: ReturnType<typeof makeRpcClient>) {
    const session = makeSession(rpcClient, makeDataPlaneRunClient());
    (session as any).state = "PAUSED";
    return session;
  }

  it("retries the teardown race with exponential backoff capped at 5s", async () => {
    vi.useFakeTimers();
    const rpcClient = makeRpcClient();
    const start = Date.now();
    const callTimes: number[] = [];
    rpcClient.resumeSession = vi.fn(async () => {
      callTimes.push(Date.now() - start);
      if (callTimes.length < 6) throw tornDown();
      return resumed();
    });
    const session = pausedSession(rpcClient);

    const pending = session.resume();
    await vi.advanceTimersByTimeAsync(17_000);
    await pending;

    expect(callTimes).toEqual([0, 1_000, 3_000, 7_000, 12_000, 17_000]);
    expect(session.state).toBe("RUNNING");
    expect(rpcClient.getSession).not.toHaveBeenCalled();
  });

  it("raises the last UnavailableError once the 60s budget is spent", async () => {
    vi.useFakeTimers();
    const rpcClient = makeRpcClient();
    const start = Date.now();
    const callTimes: number[] = [];
    rpcClient.resumeSession = vi.fn(async () => {
      callTimes.push(Date.now() - start);
      throw tornDown();
    });
    const session = pausedSession(rpcClient);

    const assertion = expect(session.resume()).rejects.toSatisfy(
      (err) => err instanceof UnavailableError && err.message.includes("still being torn down"),
    );
    await vi.advanceTimersByTimeAsync(70_000);
    await assertion;

    expect(callTimes.at(-1)).toBe(60_000);
    expect(callTimes.every((t) => t <= 60_000)).toBe(true);
  });

  it.each([Code.Unavailable, Code.NotFound])("waitResumed waits through transient poll code %s", async (code) => {
    vi.useFakeTimers();
    const rpcClient = makeRpcClient();
    const get = getSessionStates([SessionState.RESUMING, SessionState.RUNNING]);
    rpcClient.getSession = vi.fn().mockRejectedValueOnce(new ConnectError("transient", code)).mockImplementation(get);
    const session = pausedSession(rpcClient);
    const pending = session.waitResumed(60_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await pending;
    expect(session.state).toBe("RUNNING");
    expect(rpcClient.getSession).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["FailedPrecondition", new ConnectError("cannot resume session in current state PAUSING", Code.FailedPrecondition)],
    ["NotFound", new ConnectError("session not found", Code.NotFound)],
    ["Internal", new ConnectError("restore failed", Code.Internal)],
  ])("raises %s immediately without retrying", async (_name, error) => {
    const rpcClient = makeRpcClient();
    rpcClient.resumeSession = vi.fn(async () => {
      throw error;
    });
    const session = pausedSession(rpcClient);

    await expect(session.resume()).rejects.toThrow(error.rawMessage);
    expect(rpcClient.resumeSession).toHaveBeenCalledTimes(1);
  });

  it("stops retrying when a retry fails with a non-retryable error", async () => {
    vi.useFakeTimers();
    const rpcClient = makeRpcClient();
    let calls = 0;
    rpcClient.resumeSession = vi.fn(async () => {
      throw ++calls === 1 ? tornDown() : new ConnectError("session not found", Code.NotFound);
    });
    const session = pausedSession(rpcClient);

    const assertion = expect(session.resume()).rejects.toBeInstanceOf(SessionNotFoundError);
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;
    expect(rpcClient.resumeSession).toHaveBeenCalledTimes(2);
  });
});

describe("sleep", () => {
  it("leaves no abort listener on the caller's signal once it resolves", async () => {
    const controller = new AbortController();

    for (let i = 0; i < 3; i++) await sleep(1, controller.signal);

    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });
});

describe("PreviewUrlClient workspace scope", () => {
  it("lets API key callers infer workspace scope", async () => {
    const createPreviewUrl = vi.fn(async (request: { workspaceId?: string }) => ({
      previewUrl: { id: "preview-1", workspaceId: request.workspaceId },
    }));
    const listPreviewUrls = vi.fn(async (request: { workspaceId?: string }) => ({
      previewUrls: [],
      nextPageToken: "",
    }));
    const client = new PreviewUrlClient({ createPreviewUrl, listPreviewUrls } as never);

    await client.create("demo");
    await client.list();

    expect(createPreviewUrl.mock.calls[0]?.[0].workspaceId).toBeUndefined();
    expect(listPreviewUrls.mock.calls[0]?.[0].workspaceId).toBeUndefined();
  });

  it("supports explicit service-token workspace scope and drains every page", async () => {
    const createPreviewUrl = vi.fn(async () => ({ previewUrl: { id: "preview-1" } }));
    const listPreviewUrls = vi.fn(async (request: { workspaceId?: string; pageToken?: string }) =>
      request.pageToken
        ? { previewUrls: [{ id: "preview-2" }], nextPageToken: "" }
        : { previewUrls: [{ id: "preview-1" }], nextPageToken: "next" },
    );
    const client = new PreviewUrlClient({ createPreviewUrl, listPreviewUrls } as never);

    await client.create("demo", { workspaceId: "workspace-1" });
    const previewUrls = await client.list({ workspaceId: "workspace-1" });

    expect(createPreviewUrl).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: "workspace-1" }));
    expect(listPreviewUrls.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ workspaceId: "workspace-1", pageSize: 100, pageToken: "" }),
    );
    expect(listPreviewUrls.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({ workspaceId: "workspace-1", pageSize: 100, pageToken: "next" }),
    );
    expect(previewUrls.map((item) => item.id)).toEqual(["preview-1", "preview-2"]);
  });
});
describe("guest control capability", () => {
  it.each([undefined, false, true])("maps capability %s and refreshes it", async (guestControlDenied) => {
    let denied = guestControlDenied;
    const client = new TenkiSandbox({
      authToken: "tk_SYNTHETIC_CANARY_NOT_A_CREDENTIAL",
      transport: createRouterTransport((router) =>
        router.service(SandboxService, {
          getSession: () => ({ session: { id: "session", state: SessionState.RUNNING, guestControlDenied: denied } }),
        }),
      ),
    });
    const session = await client.get("session");
    expect(session.guestControlDenied).toBe(guestControlDenied ?? false);
    expect(session.toJSON().guestControlDenied).toBe(guestControlDenied ?? false);
    denied = !guestControlDenied;
    await session.refresh();
    expect(session.guestControlDenied).toBe(denied);
  });
});
describe("Session base image mapping", () => {
  it.each([
    {
      name: "When_an_older_server_sends_no_base_then_should_map_an_empty_base",
      first: undefined,
      refreshed: undefined,
      want: ["", "", ""],
    },
    {
      name: "When_the_server_returns_a_base_then_should_map_it_and_follow_refreshes",
      first: "sandbox-v2",
      refreshed: "sandbox",
      want: ["sandbox-v2", "sandbox-v2", "sandbox"],
    },
  ])("$name", async ({ first, refreshed, want }) => {
    let baseImageId = first;
    const client = new TenkiSandbox({
      authToken: "tk_SYNTHETIC_CANARY_NOT_A_CREDENTIAL",
      transport: createRouterTransport((router) =>
        router.service(SandboxService, {
          getSession: () => ({ session: { id: "session", state: SessionState.RUNNING, baseImageId } }),
        }),
      ),
    });
    const session = await client.get("session");
    const mapped = [session.baseImageId, session.toJSON().baseImageId];
    baseImageId = refreshed;

    await session.refresh();

    expect([...mapped, session.baseImageId]).toEqual(want);
  });
});
