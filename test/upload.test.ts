import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { describe, expect, it, vi } from "vitest";

import { TenkiSandbox } from "../src/client.js";
import {
  IncompleteWriteError,
  InvalidArgumentError,
  InvalidStateError,
  PermissionDeniedError,
  SessionNotFoundError,
  UnavailableError,
  UploadSessionExpiredError,
  UploadStalledError,
} from "../src/errors.js";
import { writeFileStream } from "../src/fs.js";
import {
  SandboxSessionDataPlaneService,
  SandboxSessionSchema,
  SessionCredentialSchema,
  SessionState,
  type WriteFileStreamRequest,
  type WriteFileStreamStart,
} from "../src/internal/proto/tenki/sandbox/v1/sandbox_pb.js";
import { Session } from "../src/session.js";
import { resolveUploadOptions } from "../src/upload.js";

const MiB = 1024 * 1024;
const SHORT_IDLE_TIMEOUT_MS = 50;
// Longer than SHORT_IDLE_TIMEOUT_MS, so only a timer that counts the source's pause would fire.
const SOURCE_PAUSE_MS = 200;
// Lets the source pause before the server fails the write.
const SERVER_ERROR_DELAY_MS = 50;
// Large payloads, real HTTP/2 and retry backoffs outlast vitest's default 5 s on a loaded machine.
const HEAVY_TEST_TIMEOUT_MS = 30_000;
type Frames = AsyncIterable<{ frame?: WriteFileStreamRequest }>;

async function receive(frames: Frames) {
  let start: WriteFileStreamStart | undefined;
  const chunks: Uint8Array[] = [];
  for await (const { frame } of frames) {
    if (frame?.payload.case === "start") start = frame.payload.value;
    if (frame?.payload.case === "data") {
      expect(frame.payload.value.byteLength).toBeLessThanOrEqual(MiB);
      chunks.push(frame.payload.value);
    }
  }
  if (!start) throw Error("missing start");
  return { start, data: Buffer.concat(chunks) };
}

function sessionWith(client: object, options = resolveUploadOptions()): Session {
  const plane = {
    stat: async () => ({ response: { supportsResumableFileWrites: true } }),
    ...client,
  };
  return {
    id: "session-1",
    uploadOptions: options,
    requireDataPlane: async () => plane,
    requireDataPlaneLanes: async () => [plane, plane],
  } as unknown as Session;
}

// Yields head in 1 MiB chunks, then pauses for SOURCE_PAUSE_MS before tail; without a tail it never finishes.
function pausingSource(head: Uint8Array, tail?: Uint8Array, cancel?: () => void): ReadableStream<Uint8Array> {
  let offset = 0;
  let paused = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (offset < head.byteLength) {
        controller.enqueue(head.subarray(offset, offset + MiB));
        offset += MiB;
        return;
      }
      if (!tail) return new Promise<void>(() => {});
      if (!paused) {
        paused = true;
        await new Promise((resolve) => setTimeout(resolve, SOURCE_PAUSE_MS));
        controller.enqueue(tail);
        return;
      }
      controller.close();
    },
    cancel,
  });
}

describe("resumable uploads", () => {
  it(
    "replays an interrupted part and lost final acknowledgement over gRPC with a single upload ID",
    { timeout: HEAVY_TEST_TIMEOUT_MS },
    async () => {
      const parts: Awaited<ReturnType<typeof receive>>[] = [];
      const server = http2.createServer(
        connectNodeAdapter({
          routes(router) {
            router.service(SandboxSessionDataPlaneService, {
              stat: async () => ({ response: { supportsResumableFileWrites: true } }),
              writeFileStream: async (requests) => {
                const part = await receive(requests);
                parts.push(part);
                if (parts.length === 2) throw new ConnectError("lost response", Code.Unavailable);
                return {
                  response: {
                    uploadId: part.start.uploadId,
                    committed: part.start.finishUpload,
                    bytesWritten: BigInt(part.data.length),
                  },
                };
              },
            });
          },
        }),
      );
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const session = new Session(
        { terminateSession: async () => ({}) } as never,
        create(SandboxSessionSchema, { id: "session-1", state: SessionState.RUNNING }),
        "test-api-token",
        "test-gateway",
        undefined,
        60_000,
        { endpoint, credential: create(SessionCredentialSchema, { credential: "stream-credential" }) },
      );
      try {
        const bytes = Buffer.alloc(4 * MiB + 27, 42);
        bytes.fill(9, 4 * MiB);
        await session.fs.writeStream("file", new Response(bytes).body!, { sync: true });
        expect(parts.map((p) => p.start.offset)).toEqual([0n, BigInt(4 * MiB), BigInt(4 * MiB)]);
        expect(parts.map((p) => p.start.finishUpload)).toEqual([false, true, true]);
        expect(
          parts.every((p) => p.start.resumable && p.start.sync && p.start.truncate && p.start.totalSize === 0n),
        ).toBe(true);
        expect(parts[0].start.uploadId).toBeTruthy();
        expect(new Set(parts.map((p) => p.start.uploadId)).size).toBe(1);
        expect(parts[1].data.equals(parts[2].data)).toBe(true);
        expect(Buffer.concat([parts[0].data, parts[2].data]).equals(bytes)).toBe(true);
      } finally {
        await session.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it("bounds parallel parts and retries only the affected range", { timeout: HEAVY_TEST_TIMEOUT_MS }, async () => {
    const bytes = Buffer.alloc(33 * MiB, 7);
    const attempts = new Map<bigint, number>();
    const ids = new Set<string>();
    let written = 0;
    const session = sessionWith({
      async writeFileStream(frames: Frames) {
        const { start, data } = await receive(frames);
        ids.add(start.uploadId);
        expect(start).toMatchObject({ resumable: true, finishUpload: false, totalSize: BigInt(bytes.length) });
        expect(data.length).toBeLessThanOrEqual(8 * MiB);
        const count = (attempts.get(start.offset) ?? 0) + 1;
        attempts.set(start.offset, count);
        if (start.offset === 0n && count === 1) throw new ConnectError("connection reset", Code.Unavailable);
        written += data.length;
        return {
          response: {
            uploadId: start.uploadId,
            committed: written === bytes.length,
            bytesWritten: BigInt(data.length),
          },
        };
      },
    });
    await Session.prototype.writeFile.call(session, "file", bytes);
    expect(ids.size).toBe(1);
    expect(written).toBe(bytes.length);
    expect(Array.from(attempts.values()).sort()).toEqual([1, 1, 1, 1, 1, 2]);
  });

  it.each([undefined, 2 * 4 * MiB])(
    "overlaps streamed parts and finishes last (refused offset %s)",
    { timeout: HEAVY_TEST_TIMEOUT_MS },
    async (refused) => {
      const bytes = Buffer.alloc(10 * 4 * MiB + 27, "0123456789");
      const received = Buffer.alloc(bytes.length);
      let middle = 0;
      let acknowledged = 0;
      let release!: () => void;
      const full = new Promise<void>((resolve) => (release = resolve));
      const write = async (frames: Frames) => {
        const { start, data } = await receive(frames);
        const offset = Number(start.offset);
        if (start.finishUpload) {
          expect(start.createUpload).toBe(false);
          expect(refused).toBeUndefined();
          expect(acknowledged).toBe(offset);
        } else if (offset > 0) {
          if (++middle === 7) release();
          await full;
          if (offset === refused) throw new ConnectError("denied", Code.PermissionDenied);
        }
        data.copy(received, offset);
        acknowledged += data.length;
        return {
          response: { uploadId: start.uploadId, committed: start.finishUpload, bytesWritten: BigInt(data.length) },
        };
      };
      const upload = writeFileStream(sessionWith({ writeFileStream: write }), "file", new Response(bytes).body!);
      if (refused) {
        await expect(upload).rejects.toThrow(PermissionDeniedError);
        return;
      }
      await upload;
      expect(received.equals(bytes)).toBe(true);
    },
  );

  it.each([{ uploadId: "wrong" }, { committed: false }, { bytesWritten: 0n }])(
    "rejects an invalid part acknowledgement %o",
    async (invalid) => {
      const write = vi.fn(async (frames: Frames) => {
        const { start } = await receive(frames);
        return { response: { uploadId: start.uploadId, committed: true, bytesWritten: 1n, ...invalid } };
      });
      await expect(
        writeFileStream(sessionWith({ writeFileStream: write }), "file", new Response("x").body!),
      ).rejects.toThrow(IncompleteWriteError);
      expect(write).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [0, Code.Unavailable, UnavailableError, 1],
    [2, Code.Unavailable, UnavailableError, 3],
    [2, Code.PermissionDenied, PermissionDeniedError, 1],
    [2, Code.DataLoss, IncompleteWriteError, 1],
  ] as const)(
    "stops on a non-retryable error or an exhausted budget (%i retries, code %i)",
    { timeout: HEAVY_TEST_TIMEOUT_MS },
    async (uploadRetries, code, error, attempts) => {
      const write = vi.fn().mockRejectedValue(new ConnectError("failure: goaway/image", code));
      const session = sessionWith({ writeFileStream: write }, resolveUploadOptions({ uploadRetries }));
      await expect(writeFileStream(session, "file", new Response("x").body!)).rejects.toThrow(error);
      expect(write).toHaveBeenCalledTimes(attempts);
    },
  );

  it.each([
    ["Client network socket disconnected before secure TLS connection was established", Code.Unknown],
    ["stream refused: NGHTTP2_REFUSED_STREAM", Code.ResourceExhausted],
  ])("retries a part that never reached the sandbox (%s)", async (message, code) => {
    const write = vi.fn(async (frames: Frames) => {
      const { start, data } = await receive(frames);
      if (write.mock.calls.length === 1) throw new ConnectError(message, code);
      return {
        response: { uploadId: start.uploadId, committed: start.finishUpload, bytesWritten: BigInt(data.length) },
      };
    });
    await writeFileStream(sessionWith({ writeFileStream: write }), "file", new Response("x").body!);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("retries transient stat failures before consuming the source", { timeout: HEAVY_TEST_TIMEOUT_MS }, async () => {
    const stat = vi
      .fn()
      .mockRejectedValueOnce(new ConnectError("unavailable", Code.Unavailable))
      .mockRejectedValueOnce(new ConnectError("timeout", Code.DeadlineExceeded))
      .mockResolvedValue({ response: { supportsResumableFileWrites: true } });
    const write = vi.fn(async (frames: Frames) => {
      const { start, data } = await receive(frames);
      expect(start.resumable).toBe(true);
      return {
        response: { uploadId: start.uploadId, bytesWritten: BigInt(data.length), committed: start.finishUpload },
      };
    });
    await writeFileStream(sessionWith({ stat, writeFileStream: write }), "file", new Response("x").body!);
    expect(stat).toHaveBeenCalledTimes(3);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it.each([
    [Code.Unavailable, UnavailableError, 2],
    [Code.PermissionDenied, PermissionDeniedError, 1],
  ] as const)("respects the stat retry budget and preserves failures (code %i)", async (code, error, attempts) => {
    const stat = vi.fn().mockRejectedValue(new ConnectError("stat failed", code));
    const write = vi.fn();
    const session = sessionWith({ stat, writeFileStream: write }, resolveUploadOptions({ uploadRetries: 1 }));
    await expect(writeFileStream(session, "file", new Response("x").body!)).rejects.toThrow(error);
    expect(stat).toHaveBeenCalledTimes(attempts);
    expect(write).not.toHaveBeenCalled();
  });

  it("falls back when an old guest cannot stat a missing parent", async () => {
    const stat = vi
      .fn()
      .mockRejectedValue(new ConnectError("path_escape: no such file or directory", Code.PermissionDenied));
    const write = vi.fn(async (frames: Frames) => {
      const { start, data } = await receive(frames);
      expect(start.uploadId).toBe("");
      return { response: { bytesWritten: BigInt(data.length) } };
    });
    await writeFileStream(sessionWith({ stat, writeFileStream: write }), "nested/file", new Response("x").body!);
    expect(write).toHaveBeenCalledTimes(1);
  });
});

describe("upload bounds and expiry", () => {
  it.each([{ uploadRetries: -1 }, { uploadRetries: 11 }, { uploadIdleTimeoutMs: 0 }, { uploadIdleTimeoutMs: 2 ** 31 }])(
    "rejects invalid options %o",
    (options) => {
      expect(() => new TenkiSandbox(options)).toThrow(InvalidArgumentError);
    },
  );

  it("allows data-plane readiness to exceed the upload idle timeout", async () => {
    const session = sessionWith(
      {
        writeFile: async () => ({ response: { sizeBytes: 1n } }),
        writeFileStream: async (frames: Frames) => {
          const { start } = await receive(frames);
          return { response: { uploadId: start.uploadId, bytesWritten: 0n, committed: true } };
        },
      },
      resolveUploadOptions({ uploadIdleTimeoutMs: 25 }),
    );
    const plane = await session.requireDataPlane();
    session.requireDataPlane = () => new Promise((resolve) => setTimeout(() => resolve(plane), 50));
    await Session.prototype.writeFile.call(session, "file", "x");
    await writeFileStream(session, "file", new Response("").body!);
  });

  it("allows caller cancellation during data-plane readiness", async () => {
    const controller = new AbortController();
    const reason = new Error("caller aborted readiness");
    const session = sessionWith({});
    session.requireDataPlane = () => new Promise(() => {});
    const write = writeFileStream(session, "file", new Response("x").body!, { signal: controller.signal });
    controller.abort(reason);
    await expect(write).rejects.toBe(reason);
  });

  it.each([true, false])(
    "preserves upstream errors on a stale session (resumable %s)",
    async (supportsResumableFileWrites) => {
      const getSession = vi.fn().mockRejectedValue(new ConnectError("session gone", Code.NotFound));
      const write = vi.fn(async (frames: Frames) => {
        try {
          await receive(frames);
        } catch (err) {
          throw new ConnectError("upstream stream failed", Code.Unavailable, undefined, undefined, err);
        }
      });
      const session = Object.assign(
        sessionWith({
          stat: async () => ({ response: { supportsResumableFileWrites } }),
          writeFileStream: write,
        }),
        { timeoutAt: new Date(Date.now() - 1000), rpcClient: { getSession } },
      );
      for (const error of [
        new ConnectError("upstream unavailable", Code.Unavailable),
        new SessionNotFoundError("upstream session missing"),
      ]) {
        const stream = new ReadableStream<Uint8Array>({
          pull() {
            throw error;
          },
        });
        await expect(writeFileStream(session, "file", stream)).rejects.toBe(error);
        expect(stream.locked).toBe(false);
      }
      expect(write).toHaveBeenCalledTimes(supportsResumableFileWrites ? 0 : 2);
      expect(getSession).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "cancels and unlocks a stalled source without publishing it when the caller aborts (resumable %s)",
    async (supportsResumableFileWrites) => {
      const cancel = vi.fn();
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(new TextEncoder().encode("partial")),
        cancel,
      });
      const published = vi.fn();
      const controller = new AbortController();
      const reason = new Error("caller gave up");
      const session = sessionWith(
        {
          stat: async () => ({ response: { supportsResumableFileWrites } }),
          async writeFileStream(frames: Frames) {
            const { start, data } = await receive(frames);
            published(start);
            return {
              response: { uploadId: start.uploadId, committed: start.finishUpload, bytesWritten: BigInt(data.length) },
            };
          },
        },
        resolveUploadOptions({ uploadIdleTimeoutMs: SHORT_IDLE_TIMEOUT_MS }),
      );
      setTimeout(() => controller.abort(reason), SOURCE_PAUSE_MS);
      await expect(writeFileStream(session, "file", stream, { signal: controller.signal })).rejects.toBe(reason);
      expect(published).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledOnce();
      expect(stream.locked).toBe(false);
    },
  );

  it("stops pulling a source that keeps yielding empty chunks once the caller aborts", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new Uint8Array()),
      cancel,
    });
    const controller = new AbortController();
    const reason = new Error("caller gave up");
    const session = sessionWith({}, resolveUploadOptions({ uploadIdleTimeoutMs: SHORT_IDLE_TIMEOUT_MS }));
    setTimeout(() => controller.abort(reason), SOURCE_PAUSE_MS);
    await expect(writeFileStream(session, "file", stream, { signal: controller.signal })).rejects.toBe(reason);
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it.each([true, false])(
    "waits for a source that pauses longer than the idle timeout (resumable %s)",
    async (supportsResumableFileWrites) => {
      const head = Buffer.alloc(4 * MiB + 1, 1);
      const tail = Buffer.from("tail");
      const received = Buffer.alloc(head.length + tail.length);
      const session = sessionWith(
        {
          stat: async () => ({ response: { supportsResumableFileWrites } }),
          async writeFileStream(frames: Frames) {
            const { start, data } = await receive(frames);
            data.copy(received, Number(start.offset));
            return {
              response: { uploadId: start.uploadId, committed: start.finishUpload, bytesWritten: BigInt(data.length) },
            };
          },
        },
        resolveUploadOptions({ uploadIdleTimeoutMs: SHORT_IDLE_TIMEOUT_MS }),
      );
      await writeFileStream(session, "file", pausingSource(head, tail));
      expect(received.equals(Buffer.concat([head, tail]))).toBe(true);
    },
  );

  it("stops a part that stalls mid-send while the source is paused", async () => {
    const cancel = vi.fn();
    const session = sessionWith(
      {
        async writeFileStream(frames: Frames) {
          await frames[Symbol.asyncIterator]().next();
          return new Promise(() => {});
        },
      },
      resolveUploadOptions({ uploadIdleTimeoutMs: SHORT_IDLE_TIMEOUT_MS }),
    );
    await expect(
      writeFileStream(session, "file", pausingSource(Buffer.alloc(4 * MiB + 1), undefined, cancel)),
    ).rejects.toThrow(UploadStalledError);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "surfaces a server error while the source is paused (resumable %s)",
    async (supportsResumableFileWrites) => {
      const cancel = vi.fn();
      const session = sessionWith({
        stat: async () => ({ response: { supportsResumableFileWrites } }),
        writeFileStream: (frames: Frames) =>
          new Promise((_, reject) => {
            void receive(frames).catch(() => {});
            setTimeout(() => reject(new ConnectError("denied", Code.PermissionDenied)), SERVER_ERROR_DELAY_MS);
          }),
      });
      await expect(
        writeFileStream(session, "file", pausingSource(Buffer.alloc(4 * MiB + 1), undefined, cancel)),
      ).rejects.toThrow(PermissionDeniedError);
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it.each([true, false])(
    "aborts a stalled acknowledgement after EOF (resumable %s)",
    async (supportsResumableFileWrites) => {
      let signal: AbortSignal | undefined;
      const session = sessionWith(
        {
          stat: async () => ({ response: { supportsResumableFileWrites } }),
          async writeFileStream(frames: Frames, options: { signal: AbortSignal }) {
            signal = options.signal;
            expect((await receive(frames)).start.finishUpload).toBe(supportsResumableFileWrites);
            return new Promise(() => {});
          },
        },
        resolveUploadOptions({ uploadIdleTimeoutMs: 25 }),
      );
      await expect(writeFileStream(session, "file", new Response("").body!)).rejects.toThrow(UploadStalledError);
      expect(signal?.aborted).toBe(true);
    },
  );

  it("gives a streamed part time to drain", async () => {
    const write = async (frames: Frames) => {
      const { start, data } = await receive(frames);
      await new Promise((resolve) => setTimeout(resolve, 400));
      return {
        response: { uploadId: start.uploadId, committed: start.finishUpload, bytesWritten: BigInt(data.length) },
      };
    };
    const session = sessionWith({ writeFileStream: write }, resolveUploadOptions({ uploadIdleTimeoutMs: 100 }));
    await writeFileStream(session, "large", new Response(new Uint8Array(128 * 1024)).body!);
    await expect(writeFileStream(session, "small", new Response("a").body!)).rejects.toThrow(UploadStalledError);
  });

  it("gives a unary write time for its size", async () => {
    const plane = {
      writeFile: async ({ request }: { request: { content: Uint8Array } }) => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        return { response: { sizeBytes: BigInt(request.content.byteLength) } };
      },
    };
    const session = sessionWith(plane, resolveUploadOptions({ uploadIdleTimeoutMs: 100 }));
    const writeFile = Session.prototype.writeFile.bind(session);
    await writeFile("large", new Uint8Array(128 * 1024));
    await expect(writeFile("small", "a")).rejects.toThrow(UploadStalledError);
  });

  it("preserves cancellation and stops the upload", async () => {
    const controller = new AbortController();
    const reason = Error("user canceled");
    const write = vi.fn(async () => {
      controller.abort(reason);
      throw new ConnectError("connection reset", Code.Unavailable);
    });
    const session = sessionWith({ writeFileStream: write });
    await expect(writeFileStream(session, "file", new Response("x").body!, { signal: controller.signal })).rejects.toBe(
      reason,
    );
    expect(write).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["session is fenced for timeout teardown", false, UploadSessionExpiredError],
    ["session is fenced for timeout teardown: claim id-123", false, UploadSessionExpiredError],
    ["session is fenced for timeout teardown: claim id-123", true, InvalidStateError],
    ["session is fenced for timeout teardown pending", false, InvalidStateError],
  ] as const)("classifies timeout fences (%s, sticky %s)", async (message, sticky, expected) => {
    const writeFile = vi.fn().mockRejectedValue(new ConnectError(message, Code.FailedPrecondition));
    const session = Object.assign(sessionWith({ writeFile }), { sticky });
    await expect(Session.prototype.writeFile.call(session, "file", "data")).rejects.toThrow(expected);
    expect(writeFile).toHaveBeenCalledOnce();
  });

  it("preserves caller cancellation during expiry confirmation", async () => {
    const controller = new AbortController();
    const reason = new Error("canceled during refresh");
    const getSession = vi.fn(async () => {
      controller.abort(reason);
      return new Promise(() => {});
    });
    const session = Object.assign(
      sessionWith({ writeFile: vi.fn().mockRejectedValue(new ConnectError("session gone", Code.NotFound)) }),
      { timeoutAt: new Date(Date.now() - 1000), rpcClient: { getSession } },
    );
    await expect(Session.prototype.writeFile.call(session, "file", "data", { signal: controller.signal })).rejects.toBe(
      reason,
    );
    expect(getSession).toHaveBeenCalledOnce();
  });

  it.each(["gone", "running", "extended", "sticky", "unreachable"])(
    "checks updated session state before reporting expiry (%s)",
    async (state) => {
      const getSession = vi.fn(async () => {
        if (state === "gone") throw new ConnectError("session gone", Code.NotFound);
        if (state === "unreachable") throw new ConnectError("control plane down", Code.Unavailable);
        return {
          session: {
            state: state === "running" ? SessionState.RUNNING : SessionState.TERMINATED,
            sticky: state === "sticky",
            timeoutAt: timestampFromDate(new Date(Date.now() + (state === "extended" ? 60_000 : -60_000))),
          },
        };
      });
      const session = Object.assign(
        sessionWith({
          writeFile: vi.fn().mockRejectedValue(new ConnectError("connection reset", Code.Unavailable)),
        }),
        { timeoutAt: new Date(Date.now() - 1000), rpcClient: { getSession } },
      );
      await expect(Session.prototype.writeFile.call(session, "file", "data")).rejects.toThrow(
        state === "gone" ? UploadSessionExpiredError : UnavailableError,
      );
      expect(getSession).toHaveBeenCalledOnce();
    },
  );
});
