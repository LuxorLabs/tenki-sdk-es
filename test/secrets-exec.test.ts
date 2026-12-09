import { create } from "@bufbuild/protobuf";
import { describe, expect, it, vi } from "vitest";

import { CapabilityUnavailableError, InvalidArgumentError } from "../src/errors.js";
import { writeFileStream } from "../src/fs.js";
import {
  CreateSessionCredentialResponseSchema,
  RefreshSessionSecretsResponseSchema,
  RunResponseSchema,
  RunSignal_Sig,
  SandboxSessionSchema,
  SessionState,
  type RunRequest,
  type WriteFileStreamRequest,
} from "../src/internal/proto/tenki/sandbox/v1/sandbox_pb.js";
import { Session } from "../src/session.js";

function sessionCapturingRuns(
  rpcClient: Record<string, unknown> = {},
  {
    predatesUser = false,
    hostRunsAsUser = true,
    ignoresKill = false,
    hostAnswers = [] as boolean[],
    hostFilesAsUser = false,
  } = {},
): { session: Session; starts: RunRequest[]; signals: RunRequest[]; renewals: () => number; fileCalls: string[] } {
  const signals: RunRequest[] = [];
  let renewals = 0;
  const createSessionCredential = vi.fn(async () => {
    renewals++;
    // The nth renewal says hostAnswers[n-1], and the last answer repeats.
    const supported = hostAnswers.length > 0 ? hostAnswers[Math.min(renewals, hostAnswers.length) - 1] : hostRunsAsUser;
    return create(CreateSessionCredentialResponseSchema, {
      credential: { credential: "cert", runAsUserSupported: supported, fileUserSupported: hostFilesAsUser },
    });
  });
  const starts: RunRequest[] = [];
  const run = vi.fn((requests: AsyncIterable<{ frame?: RunRequest }>, opts?: { signal?: AbortSignal }) => {
    let resolveStart: (user: string) => void = () => {};
    const started = new Promise<string>((resolve) => (resolveStart = resolve));
    void (async () => {
      for await (const request of requests) {
        if (request.frame?.payload.case === "start") {
          starts.push(request.frame);
          resolveStart(request.frame.payload.value.user);
        }
        if (request.frame?.payload.case === "signal") signals.push(request.frame);
      }
    })();
    const deaf = ignoresKill && starts.length === 0;
    return (async function* () {
      const user = predatesUser ? "" : await started;
      yield { frame: create(RunResponseSchema, { payload: { case: "started", value: { pid: 7n, user } } }) };
      // A host that ignores SIGKILL: the run never ends until the client aborts the call.
      if (deaf) {
        await new Promise((_, reject) =>
          opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
        );
      }
      yield {
        frame: create(RunResponseSchema, {
          payload: {
            case: "exit",
            value: { exitCode: 0, signal: "", timedOut: false, durationMs: 1n, reason: "exit", errno: 0 },
          },
        }),
      };
    })();
  });
  const proto = create(SandboxSessionSchema, {
    id: "session-1",
    state: SessionState.RUNNING,
    ownerType: "SERVICE",
    ownerId: "self",
  });
  const session = new Session(
    { createSessionCredential, ...rpcClient } as never,
    proto,
    "tk_test",
    "wss://gateway.tenki.test",
    "tenki_session",
    undefined,
    5,
  );
  const fileCalls: string[] = [];
  const recorded = (operation: string) => async (req: { request?: { user: string; path: string } }) => {
    if (req.request?.path !== "/home/tenki") fileCalls.push(`${operation} ${req.request?.user ?? ""}`);
    return { response: { exists: true, entries: [], content: new Uint8Array([1]), sizeBytes: 1n } };
  };
  (session as any).dataPlaneClient = {
    run,
    readFile: recorded("read"),
    writeFile: recorded("write"),
    stat: recorded("stat"),
    list: recorded("list"),
    mkdir: recorded("mkdir"),
    remove: recorded("remove"),
    readFileStream: async function* (req: { request?: { user: string } }) {
      fileCalls.push(`read_stream ${req.request?.user ?? ""}`);
      yield { response: { data: new Uint8Array([1]), eof: true } };
    },
    writeFileStream: async (requests: AsyncIterable<{ frame?: WriteFileStreamRequest }>) => {
      let written = 0n;
      for await (const { frame } of requests) {
        if (frame?.payload.case === "start") fileCalls.push(`write_stream ${frame.payload.value.user}`);
        if (frame?.payload.case === "data") written += BigInt(frame.payload.value.byteLength);
      }
      return { response: { bytesWritten: written } };
    },
  };
  return { session, starts, signals, renewals: () => renewals, fileCalls };
}

describe("exec withSecrets", () => {
  it("asks the guest for the delivered secrets only when set", async () => {
    const { session, starts } = sessionCapturingRuns();
    await session.exec(["env"], { withSecrets: true });
    await session.exec(["env"]);
    await session.run(["env"], { withSecrets: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const flags = starts.map((frame) => (frame.payload.case === "start" ? frame.payload.value.withSecrets : undefined));
    expect(flags).toEqual([true, false, true]);
  });
});

describe("exec user", () => {
  it("sends the requested user and leaves it empty when omitted", async () => {
    const { session, starts, renewals } = sessionCapturingRuns();
    await session.exec(["id", "-u"], { user: "root" });
    await session.exec(["id", "-u"]);
    await session.run(["id", "-u"], { user: "dev" });
    await (await session.stream(["id", "-u"], { user: "root" })).wait();
    await session.exec(["id", "-u"], { privileged: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const sent = starts.map((frame) =>
      frame.payload.case === "start" ? [frame.payload.value.user, frame.payload.value.privileged] : undefined,
    );
    expect(sent).toEqual([
      ["root", false],
      ["", false],
      ["dev", false],
      ["root", false],
      ["", true],
    ]);
    // The session's first credential predates placement; one renewal settles it.
    expect(renewals()).toBe(1);
  });

  it("accepts privileged with root and refuses it with another user before sending", async () => {
    const { session, starts } = sessionCapturingRuns();
    await session.exec(["id"], { privileged: true, user: "root" });
    await expect(session.exec(["id"], { privileged: true, user: "tenki" })).rejects.toThrow(/privileged runs as root/);
    await expect(session.exec(["id"], { privileged: true, user: "tenki" })).rejects.toThrow(InvalidArgumentError);
    expect(() => session.run(["id"], { privileged: true, user: "tenki" })).toThrow(/privileged runs as root/);
    expect(() => session.run(["id"], { privileged: true, user: "tenki" })).toThrow(InvalidArgumentError);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(starts).toHaveLength(1);
  });
});

describe("exec user on a host the engine reports unsupported", () => {
  it("refuses before the run opens and leaves other runs alone", async () => {
    const { session, starts } = sessionCapturingRuns({}, { hostRunsAsUser: false });
    await expect(session.exec(["id"], { user: "root" })).rejects.toThrow(
      /does not support running commands as a user$/,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(starts).toHaveLength(0);
    await expect(session.exec(["id"])).resolves.toMatchObject({ exitCode: 0 });
  });
});

describe("exec user across renewals", () => {
  it("follows the host's answer on each renewed credential and never holds back privileged runs", async () => {
    const { session, starts, renewals } = sessionCapturingRuns({}, { hostAnswers: [true, false, false, false, true] });
    await session.exec(["id"], { user: "root" });
    await session.renewDataPlaneCredential();
    await expect(session.exec(["id"], { user: "dev" })).rejects.toThrow(CapabilityUnavailableError);
    await session.exec(["id"], { privileged: true });
    await expect(session.exec(["id"], { user: "root" })).rejects.toThrow(CapabilityUnavailableError);
    await session.exec(["id"], { user: "dev" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const sent = starts.map((frame) =>
      frame.payload.case === "start" ? [frame.payload.value.user, frame.payload.value.privileged] : undefined,
    );
    expect(sent).toEqual([
      ["root", false],
      ["", true],
      ["dev", false],
    ]);
    expect(renewals()).toBe(5);
  });
});

describe("exec user on a released session", () => {
  it("reports the release, as a run without a user does, not an unsupported host", async () => {
    const { session } = sessionCapturingRuns();
    session.release();
    const outcome = (options?: { user: string }) =>
      session.exec(["id"], options).then(
        () => "resolved",
        (e: Error) => `${e.name}: ${e.message}`,
      );
    const withoutUser = await outcome();
    expect(withoutUser).toMatch(/closed or released/);
    expect(await outcome({ user: "root" })).toBe(withoutUser);
  });
});

describe("exec user on a host that ignores the kill", () => {
  it("stops waiting after the bounded stop and keeps the session usable", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { session, signals } = sessionCapturingRuns({}, { predatesUser: true, ignoresKill: true });
      const refused = session.exec(["id"], { user: "root" }).then(
        () => "resolved",
        (e: Error) => e.message,
      );
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await refused).toMatch(/the command was stopped/);
      expect(signals.map((f) => (f.payload.case === "signal" ? f.payload.value.signal : undefined))).toEqual([
        RunSignal_Sig.KILL,
      ]);
      await expect(session.exec(["id"])).resolves.toMatchObject({ exitCode: 0 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("exec user on an older host", () => {
  it("kills a run the host did not start as the requested user", async () => {
    const { session, signals } = sessionCapturingRuns({}, { predatesUser: true });
    await expect(session.exec(["id"], { user: "root" })).rejects.toThrow(
      /does not support running commands as a user; the command was stopped/,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(signals.map((f) => (f.payload.case === "signal" ? f.payload.value.signal : undefined))).toEqual([
      RunSignal_Sig.KILL,
    ]);
    await expect(session.exec(["id"])).resolves.toMatchObject({ exitCode: 0 });
  });
});

describe("writeFileStream privileged", () => {
  it("marks the start frame privileged only when asked", async () => {
    const starts: WriteFileStreamRequest[] = [];
    const dataPlane = {
      writeFileStream: vi.fn(async (frames: AsyncIterable<{ frame?: WriteFileStreamRequest }>) => {
        let received = 0n;
        for await (const request of frames) {
          if (request.frame?.payload.case === "start") starts.push(request.frame);
          if (request.frame?.payload.case === "data") received += BigInt(request.frame.payload.value.byteLength);
        }
        return { response: { bytesWritten: received } };
      }),
    };
    const session = { id: "session-1", requireDataPlane: async () => dataPlane } as unknown as Session;
    const body = () => new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(new Uint8Array([1])), c.close()) });
    await writeFileStream(session, "/etc/app.conf", body(), { privileged: true });
    await writeFileStream(session, "notes.txt", body());
    const privileged = starts.map((frame) =>
      frame.payload.case === "start" ? frame.payload.value.privileged : undefined,
    );
    expect(privileged).toEqual([true, false]);
  });
});

describe("refreshSecrets", () => {
  it("returns secret names and versions from the engine", async () => {
    const refreshSessionSecrets = vi.fn(async () =>
      create(RefreshSessionSecretsResponseSchema, {
        changed: true,
        workflowId: "sandbox-runtime-secret-refresh-session-1",
        versions: [{ secretName: "TOKEN", version: 2, environmentKey: "API_TOKEN", filePath: "" }],
      }),
    );
    const { session } = sessionCapturingRuns({ refreshSessionSecrets });
    const refresh = await session.refreshSecrets();
    expect(refreshSessionSecrets).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "session-1" }));
    expect(refresh).toEqual({
      changed: true,
      workflowId: "sandbox-runtime-secret-refresh-session-1",
      versions: [{ secretName: "TOKEN", version: 2, environmentKey: "API_TOKEN", filePath: "" }],
    });
  });
});

describe("file calls with a user on a host the engine reports unsupported", () => {
  it("refuses before the call is sent", async () => {
    const { session } = sessionCapturingRuns({}, { hostRunsAsUser: true });
    await expect(session.readFile("a", { user: "root" })).rejects.toThrow(/does not support file calls as a user$/);
    await expect(session.writeFile("a", "x", { user: "root" })).rejects.toThrow(
      /does not support file calls as a user$/,
    );
    await expect(session.fs.stat("a", { user: "root" })).rejects.toThrow(/does not support file calls as a user$/);
    // Refused when called, not when the stream is first read.
    await expect(session.readFileStream("a", { user: "root" })).rejects.toThrow(
      /does not support file calls as a user$/,
    );
  });
});

describe("file calls with a user on a host that supports them", () => {
  it("send each call's own user as the session switches accounts, and none when omitted", async () => {
    const { session, fileCalls } = sessionCapturingRuns({}, { hostFilesAsUser: true });
    await session.writeFile("a", "x", { user: "dev" });
    await new Response(await session.readFileStream("a", { user: "dev" })).arrayBuffer();
    await session.fs.stat("a", { user: "root" });
    await session.list("/", { user: "root" });
    await session.mkdir("d", { user: "dev" });
    await session.writeFileStream("b", new Response("y").body!, { user: "root" });
    await session.remove("d", { user: "dev" });
    await session.readFile("a");
    expect(fileCalls).toEqual([
      "write dev",
      "read_stream dev",
      "stat root",
      "list root",
      "mkdir dev",
      "write_stream root",
      "remove dev",
      "read ",
    ]);
  });
});
