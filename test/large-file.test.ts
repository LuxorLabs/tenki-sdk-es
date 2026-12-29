import { Code, ConnectError } from "@connectrpc/connect";
import { describe, expect, it, vi } from "vitest";

import { DATA_PLANE_SESSION_OPTIONS } from "../src/http2-drain.js";
import type { WriteFileStreamRequest } from "../src/internal/proto/tenki/sandbox/v1/sandbox_pb.js";
import { largeWriteTarget, Session } from "../src/session.js";

const UNARY_CAP = 32 * 1024 * 1024;
// Retry backoffs outlast vitest's default 5 s on a loaded machine.
const HEAVY_TEST_TIMEOUT_MS = 30_000;

function tooLarge(operation: "ReadFile" | "WriteFile", size: number): ConnectError {
  return new ConnectError(
    `file too large for ${operation}: size_bytes=${size} max_bytes=${UNARY_CAP}; use ${operation}Stream`,
    Code.ResourceExhausted,
  );
}

function fakeSession(dataPlane: unknown, lanes: unknown[] = []): Session {
  return {
    id: "session-1",
    requireDataPlane: async () => dataPlane,
    requireDataPlaneLanes: async (count: number) => [dataPlane, ...lanes].slice(0, count),
  } as unknown as Session;
}

interface RangeRequest {
  request?: { offset: bigint; length: bigint };
}

// Serves byte ranges of content the way the guest does: 1 MiB frames, each carrying the file's size.
function rangeServer(content: Uint8Array, reportedSize = content.byteLength) {
  return vi.fn(async function* (req: RangeRequest) {
    const offset = Number(req.request?.offset ?? 0n);
    const length = Number(req.request?.length ?? 0n);
    const end = length > 0 ? Math.min(content.byteLength, offset + length) : content.byteLength;
    for (let at = offset; at < end; at += 1024 * 1024) {
      yield {
        response: {
          data: content.subarray(at, Math.min(end, at + 1024 * 1024)),
          eof: false,
          totalSize: BigInt(reportedSize),
        },
      };
    }
    yield { response: { data: new Uint8Array(), eof: true, totalSize: BigInt(reportedSize) } };
  });
}

// Stats the file the way the guest does; a replaced file gets a new mtime on every stat.
function statServer(size: number, replaced = false) {
  let stats = 0;
  return vi.fn(async () => {
    stats++;
    return { response: { exists: true, size: BigInt(size), modifiedUnixNs: BigInt(replaced ? stats : 1) } };
  });
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
}

function patterned(size: number): Uint8Array {
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) data[i] = i % 251;
  return data;
}

describe("files above the unary cap", () => {
  it("writes over WriteFileStream in frames of at most 1 MiB", async () => {
    const content = patterned(UNARY_CAP + 3 * 1024 * 1024);
    const frames: Uint8Array[] = [];
    const dataPlane = {
      writeFile: vi.fn(),
      stat: vi.fn(async () => ({ response: { exists: false } })),
      writeFileStream: vi.fn(async (requests: AsyncIterable<{ frame?: WriteFileStreamRequest }>) => {
        let bytes = 0n;
        for await (const request of requests) {
          if (request.frame?.payload.case === "data") {
            frames.push(request.frame.payload.value);
            bytes += BigInt(request.frame.payload.value.byteLength);
          }
        }
        return { response: { bytesWritten: bytes } };
      }),
    };

    await Session.prototype.writeFile.call(fakeSession(dataPlane), "/home/tenki/big", content);

    expect(dataPlane.writeFile).not.toHaveBeenCalled();
    expect(Math.max(...frames.map((f) => f.byteLength))).toBe(1024 * 1024);
    const received = new Uint8Array(frames.reduce((n, f) => n + f.byteLength, 0));
    let offset = 0;
    for (const f of frames) {
      received.set(f, offset);
      offset += f.byteLength;
    }
    expect(sameBytes(received, content)).toBe(true);
  });

  it.each([
    { name: "a new file", stat: { exists: false }, want: 0o644 },
    { name: "an existing 0600 file", stat: { exists: true, mode: 0o600 }, want: 0o600 },
    // Go's os.ModeSetuid bit as the guest reports it.
    { name: "an existing setuid file", stat: { exists: true, mode: (1 << 23) | 0o750 }, want: 0o750 },
  ])("keeps the permission bits of $name on a large write", async ({ stat, want }) => {
    let startMode: number | undefined;
    const dataPlane = {
      stat: vi.fn(async () => ({ response: { mode: 0, isDir: false, ...stat } })),
      writeFileStream: vi.fn(async (requests: AsyncIterable<{ frame?: WriteFileStreamRequest }>) => {
        let bytes = 0n;
        for await (const request of requests) {
          if (request.frame?.payload.case === "start") startMode = request.frame.payload.value.mode;
          if (request.frame?.payload.case === "data") bytes += BigInt(request.frame.payload.value.byteLength);
        }
        return { response: { bytesWritten: bytes } };
      }),
    };

    await Session.prototype.writeFile.call(fakeSession(dataPlane), "/home/tenki/big", new Uint8Array(UNARY_CAP + 1));

    expect(startMode).toBe(want);
  });

  it("reads byte ranges over several connections when the unary read is refused as too large", async () => {
    const content = patterned(UNARY_CAP + 3 * 1024 * 1024);
    const lanes = Array.from({ length: 7 }, () => ({ readFileStream: rangeServer(content) }));
    const dataPlane = {
      readFile: vi.fn(async () => {
        throw tooLarge("ReadFile", content.byteLength);
      }),
      readFileStream: rangeServer(content),
      stat: statServer(content.byteLength),
    };

    const got = await Session.prototype.readFile.call(fakeSession(dataPlane, lanes), "/home/tenki/big");

    expect(sameBytes(got, content)).toBe(true);
    const calls = [dataPlane, ...lanes].map((lane) => lane.readFileStream.mock.calls.length);
    expect(calls.reduce((a, b) => a + b, 0)).toBe(5); // 35 MiB in 8 MiB minimum parts
    expect(calls.filter((n) => n > 1)).toHaveLength(0);
  });

  it("falls back to one stream when the file size changes during a parallel read", async () => {
    const content = patterned(UNARY_CAP + 3 * 1024 * 1024);
    const stale = rangeServer(content, content.byteLength + 1);
    const lanes = Array.from({ length: 7 }, () => ({ readFileStream: stale }));
    const dataPlane = {
      readFile: vi.fn(async () => {
        throw tooLarge("ReadFile", content.byteLength);
      }),
      readFileStream: vi.fn((req: RangeRequest) => (req.request?.length ? stale(req) : rangeServer(content)(req))),
      stat: statServer(content.byteLength),
    };

    const got = await Session.prototype.readFile.call(fakeSession(dataPlane, lanes), "/home/tenki/big");

    expect(sameBytes(got, content)).toBe(true);
    expect(dataPlane.readFileStream.mock.calls.at(-1)?.[0]).toMatchObject({ request: { offset: 0n, length: 0n } });
  });

  it("falls back to one stream when a range fails", async () => {
    const content = patterned(UNARY_CAP + 3 * 1024 * 1024);
    const failing = vi.fn(async function* () {
      yield* [];
      throw new ConnectError("connection reset by peer", Code.Unavailable);
    });
    const lanes = Array.from({ length: 7 }, () => ({ readFileStream: failing }));
    const dataPlane = {
      readFile: vi.fn(async () => {
        throw tooLarge("ReadFile", content.byteLength);
      }),
      readFileStream: rangeServer(content),
      stat: statServer(content.byteLength),
    };

    const got = await Session.prototype.readFile.call(fakeSession(dataPlane, lanes), "/home/tenki/big");

    expect(sameBytes(got, content)).toBe(true);
    expect(failing).toHaveBeenCalled();
    expect(dataPlane.readFileStream.mock.calls.at(-1)?.[0]).toMatchObject({ request: { offset: 0n, length: 0n } });
  });

  it("falls back to one stream when the file is replaced during a parallel read", async () => {
    const content = patterned(UNARY_CAP + 3 * 1024 * 1024);
    const lanes = Array.from({ length: 7 }, () => ({ readFileStream: rangeServer(content) }));
    const dataPlane = {
      readFile: vi.fn(async () => {
        throw tooLarge("ReadFile", content.byteLength);
      }),
      readFileStream: rangeServer(content),
      stat: statServer(content.byteLength, true),
    };

    const got = await Session.prototype.readFile.call(fakeSession(dataPlane, lanes), "/home/tenki/big");

    expect(sameBytes(got, content)).toBe(true);
    expect(lanes.some((lane) => lane.readFileStream.mock.calls.length > 0)).toBe(true);
    expect(dataPlane.readFileStream.mock.calls.at(-1)?.[0]).toMatchObject({ request: { offset: 0n, length: 0n } });
  });

  it("returns the stream error when the single-stream fallback also fails", async () => {
    const content = patterned(UNARY_CAP + 3 * 1024 * 1024);
    const denied = vi.fn(async function* () {
      yield* [];
      throw new ConnectError("permission denied", Code.PermissionDenied);
    });
    const lanes = Array.from({ length: 7 }, () => ({ readFileStream: denied }));
    const dataPlane = {
      readFile: vi.fn(async () => {
        throw tooLarge("ReadFile", content.byteLength);
      }),
      readFileStream: denied,
      stat: statServer(content.byteLength),
    };

    await expect(Session.prototype.readFile.call(fakeSession(dataPlane, lanes), "/home/tenki/big")).rejects.toThrow(
      /permission denied/,
    );
    expect(denied.mock.calls.at(-1)?.[0]).toMatchObject({ request: { offset: 0n, length: 0n } });
  });

  it("keeps files within the cap on the unary RPCs", async () => {
    const content = patterned(UNARY_CAP);
    const dataPlane = {
      writeFile: vi.fn(async () => ({ response: { sizeBytes: BigInt(content.byteLength) } })),
      readFile: vi.fn(async () => ({ response: { content } })),
      writeFileStream: vi.fn(),
      readFileStream: vi.fn(),
    };
    const session = fakeSession(dataPlane);

    await Session.prototype.writeFile.call(session, "/home/tenki/cap", content);
    expect(sameBytes(await Session.prototype.readFile.call(session, "/home/tenki/cap"), content)).toBe(true);
    expect(dataPlane.writeFileStream).not.toHaveBeenCalled();
    expect(dataPlane.readFileStream).not.toHaveBeenCalled();
  });

  it.each([0, 1024 * 1024 * 1024 + 1])("reads one stream when the refusal reports %d bytes", async (reported) => {
    const content = patterned(UNARY_CAP + 1024);
    const dataPlane = {
      readFile: vi.fn(async () => {
        throw tooLarge("ReadFile", reported);
      }),
      readFileStream: vi.fn(async function* () {
        yield { response: { data: content, eof: true, totalSize: BigInt(content.byteLength) } };
      }),
    };
    const session = fakeSession(dataPlane);
    const lanes = vi.spyOn(session, "requireDataPlaneLanes");

    const got = await Session.prototype.readFile.call(session, "/home/tenki/big");

    expect(lanes).not.toHaveBeenCalled();
    expect(sameBytes(got, content)).toBe(true);
  });

  it("does not fall back to the stream for other read errors", async () => {
    const dataPlane = {
      readFile: vi.fn(async () => {
        throw new ConnectError("no such file", Code.NotFound);
      }),
      readFileStream: vi.fn(),
    };

    await expect(Session.prototype.readFile.call(fakeSession(dataPlane), "/home/tenki/missing")).rejects.toThrow();
    expect(dataPlane.readFileStream).not.toHaveBeenCalled();
  });
});

describe("data-plane HTTP/2 session options", () => {
  it("raises the per-stream receive window above Node's 64 KiB default", () => {
    expect(DATA_PLANE_SESSION_OPTIONS).toMatchObject({ settings: { initialWindowSize: 16 * 1024 * 1024 } });
  });
});

interface StartFrame {
  path: string;
  mode: number;
  truncate: boolean;
  uploadId: string;
  offset: bigint;
  totalSize: bigint;
}

// A write-stream server that records each stream's start frame and bytes and keeps the file they produce. Parallel
// parts are answered the way the sandbox does: the upload id echoed, and committed on the part that brings the upload
// to its full size. With echoUploadId false it writes each part as the whole file, as servers before parallel writes did;
// commits "never" or "every" misreports which part committed the upload.
function writeServer(
  options: {
    echoUploadId?: boolean;
    refuse?: Error;
    failWholeFile?: boolean;
    initial?: Uint8Array;
    commits?: "never" | "every";
  } = {},
) {
  const streams: { start: StartFrame; data: Uint8Array }[] = [];
  let received = 0n;
  let file = options.initial ?? new Uint8Array();
  let upload: Uint8Array | undefined;
  const writeFileStream = vi.fn(async (requests: AsyncIterable<{ frame?: WriteFileStreamRequest }>) => {
    let start: StartFrame | undefined;
    const chunks: Uint8Array[] = [];
    for await (const request of requests) {
      const payload = request.frame?.payload;
      if (payload?.case === "start") start = payload.value as unknown as StartFrame;
      if (payload?.case === "data") chunks.push(payload.value);
    }
    if (options.refuse && start?.uploadId) throw options.refuse;
    if (options.failWholeFile && !start?.uploadId) throw new ConnectError("connection reset by peer", Code.Unavailable);
    const data = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
    let at = 0;
    for (const c of chunks) {
      data.set(c, at);
      at += c.byteLength;
    }
    streams.push({ start: start!, data });
    const parallel = Boolean(start?.uploadId) && options.echoUploadId !== false;
    if (!parallel) file = data;
    if (parallel) {
      upload ??= new Uint8Array(Number(start!.totalSize));
      upload.set(data, Number(start!.offset));
      received += BigInt(data.byteLength);
    }
    const assembled = parallel && received === start!.totalSize;
    if (assembled && !options.commits) file = upload!;
    const committed = options.commits ? parallel && options.commits === "every" : assembled;
    return {
      response: {
        bytesWritten: BigInt(data.byteLength),
        uploadId: parallel ? start!.uploadId : "",
        committed,
      },
    };
  });
  return { writeFileStream, streams, file: () => file };
}

function laneSession(
  lanes: number,
  server: ReturnType<typeof writeServer>,
  existingMode = 0,
  supportsParallelFileWrites = true,
): Session {
  const dataPlane = {
    writeFileStream: server.writeFileStream,
    stat: vi.fn(async () => ({
      response: { exists: existingMode !== 0, mode: existingMode, isDir: false, supportsParallelFileWrites },
    })),
  };
  return fakeSession(
    dataPlane,
    Array.from({ length: lanes - 1 }, () => dataPlane),
  );
}

describe("largeWriteTarget", () => {
  it.each([
    {
      name: "When_the_stat_fails_then_should_return_error",
      stat: () => Promise.reject(new ConnectError("connection reset by peer", Code.Unavailable)),
      want: undefined,
    },
    {
      name: "When_the_file_is_missing_then_should_use_0644_and_the_advertised_support",
      stat: async () => ({ response: { exists: false, supportsParallelFileWrites: true } }),
      want: { mode: 0o644, parallel: true },
    },
    {
      name: "When_the_path_is_a_directory_then_should_use_0644",
      stat: async () => ({ response: { exists: true, isDir: true, mode: 0o755, supportsParallelFileWrites: true } }),
      want: { mode: 0o644, parallel: true },
    },
    {
      name: "When_the_file_exists_then_should_keep_its_permission_bits",
      // Go's os.ModeSetuid bit as the guest reports it.
      stat: async () => ({ response: { exists: true, mode: (1 << 23) | 0o750, supportsParallelFileWrites: true } }),
      want: { mode: 0o750, parallel: true },
    },
    {
      name: "When_the_server_predates_parallel_writes_then_should_report_no_support",
      stat: async () => ({ response: { exists: true, mode: 0o600 } }),
      want: { mode: 0o600, parallel: false },
    },
  ])("$name", { timeout: HEAVY_TEST_TIMEOUT_MS }, async ({ stat, want }) => {
    const target = largeWriteTarget(fakeSession({ stat }), "/home/tenki/big");

    if (want) await expect(target).resolves.toEqual({ ...want, resumable: false });
    else await expect(target).rejects.toThrow(/connection reset by peer/);
  });
});

describe("parallel writes above the unary cap", () => {
  const previous = new TextEncoder().encode("previous content");
  it.each([
    {
      name: "writes parts when the server advertises parallel writes",
      advertised: true,
      server: {},
      wantError: undefined,
      wantParts: 5,
      wantFile: "written",
    },
    {
      name: "writes one stream without sending parts when the server predates parallel writes",
      advertised: false,
      server: { echoUploadId: false },
      wantError: undefined,
      wantParts: 0,
      wantFile: "written",
    },
    {
      name: "keeps the previous content when the single stream fails on a server that predates parallel writes",
      advertised: false,
      server: { echoUploadId: false, failWholeFile: true },
      wantError: /connection reset by peer/,
      wantParts: 0,
      wantFile: "previous",
    },
    {
      name: "rewrites the whole file in one stream when no part commits the upload",
      advertised: true,
      server: { commits: "never" as const },
      wantError: undefined,
      wantParts: 5,
      wantFile: "written",
    },
    {
      name: "fails when several parts report a commit",
      advertised: true,
      server: { commits: "every" as const },
      wantError: /did not commit the parallel write exactly once/,
      wantParts: 5,
      wantFile: "previous",
    },
  ])("$name", async ({ advertised, server: options, wantError, wantParts, wantFile }) => {
    const content = patterned(UNARY_CAP + 3 * 1024 * 1024);
    const server = writeServer({ ...options, initial: previous });
    const write = Session.prototype.writeFile.call(
      laneSession(8, server, 0o644, advertised),
      "/home/tenki/big",
      content,
    );

    if (wantError) await expect(write).rejects.toThrow(wantError);
    else await write;

    expect(server.streams.filter((s) => s.start.uploadId)).toHaveLength(wantParts);
    expect(sameBytes(server.file(), wantFile === "written" ? content : previous)).toBe(true);
  });

  it("writes disjoint parts of one upload over several connections", async () => {
    const content = patterned(UNARY_CAP + 3 * 1024 * 1024);
    const server = writeServer();

    await Session.prototype.writeFile.call(laneSession(8, server), "/home/tenki/big", content);

    expect(server.streams).toHaveLength(5); // 35 MiB in parts of at least 8 MiB
    const uploadIds = new Set(server.streams.map((s) => s.start.uploadId));
    expect(uploadIds.size).toBe(1);
    const assembled = new Uint8Array(content.byteLength);
    for (const stream of server.streams) {
      expect(stream.start.totalSize).toBe(BigInt(content.byteLength));
      assembled.set(stream.data, Number(stream.start.offset));
    }
    expect(sameBytes(assembled, content)).toBe(true);
  });

  it("rewrites the whole file in one stream when the server ignores the upload fields", async () => {
    const content = patterned(UNARY_CAP + 3 * 1024 * 1024);
    const server = writeServer({ echoUploadId: false });
    const session = laneSession(8, server);

    await Session.prototype.writeFile.call(session, "/home/tenki/big", content);

    const last = server.streams.at(-1)!;
    expect(last.start.uploadId).toBe("");
    expect(last.start.truncate).toBe(true);
    expect(sameBytes(last.data, content)).toBe(true);

    server.streams.length = 0;
    await Session.prototype.writeFile.call(session, "/home/tenki/big", content);
    expect(server.streams).toHaveLength(1); // later writes skip the parallel attempt
  });

  it("falls back to one stream when the sandbox's guest cannot assemble parts", async () => {
    const content = patterned(UNARY_CAP + 3 * 1024 * 1024);
    const refusal = new ConnectError(
      "this sandbox's guest agent does not support parallel file writes; create the sandbox again from a current image",
      Code.FailedPrecondition,
    );
    const server = writeServer({ refuse: refusal });

    await Session.prototype.writeFile.call(laneSession(8, server), "/home/tenki/big", content);

    expect(server.streams).toHaveLength(1);
    expect(sameBytes(server.streams[0]!.data, content)).toBe(true);
  });

  describe.each([
    { path: "parallel parts", options: {} },
    { path: "the single-stream fallback", options: { echoUploadId: false } },
  ])("on $path", ({ options }) => {
    it.each([
      { name: "a new file", existing: 0, want: 0o644 },
      { name: "an existing 0600 file", existing: 0o600, want: 0o600 },
      // Go's os.ModeSetuid bit as the guest reports it.
      { name: "an existing setuid file", existing: (1 << 23) | 0o750, want: 0o750 },
    ])("keeps the permission bits of $name", async ({ existing, want }) => {
      const server = writeServer(options);

      await Session.prototype.writeFile.call(
        laneSession(8, server, existing),
        "/home/tenki/big",
        patterned(UNARY_CAP + 1),
      );

      expect(server.streams.length).toBeGreaterThan(0);
      expect(new Set(server.streams.map((s) => s.start.mode))).toEqual(new Set([want]));
    });
  });

  it("rewrites the whole file in one stream when a part fails", async () => {
    const content = patterned(UNARY_CAP + 3 * 1024 * 1024);
    const server = writeServer({ refuse: new ConnectError("connection reset by peer", Code.Unavailable) });

    await Session.prototype.writeFile.call(laneSession(8, server), "/home/tenki/big", content);

    expect(server.streams).toHaveLength(1);
    expect(server.streams[0]!.start.uploadId).toBe("");
    expect(sameBytes(server.file(), content)).toBe(true);
  });
});
