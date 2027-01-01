import { setImmediate } from "node:timers/promises";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";

import {
  ensureFullWrite,
  FileNotFoundError,
  IncompleteWriteError,
  mapError,
  StreamClosedError,
  UploadSessionExpiredError,
  UploadStalledError,
} from "./errors.js";
import {
  ListRequestSchema,
  MkdirRequestSchema,
  ReadFileStreamRequestSchema,
  RemoveRequestSchema,
  SandboxSessionDataPlaneServiceListRequestSchema,
  SandboxSessionDataPlaneServiceMkdirRequestSchema,
  SandboxSessionDataPlaneServiceReadFileStreamRequestSchema,
  SandboxSessionDataPlaneServiceRemoveRequestSchema,
  SandboxSessionDataPlaneServiceStatRequestSchema,
  SandboxSessionDataPlaneServiceWriteFileStreamRequestSchema,
  StatRequestSchema,
  WriteFileStreamRequestSchema,
  type ListResponse,
  type ReadFileStreamResponse,
  type StatResponse,
  type WriteFileStreamResponse,
} from "./internal/proto/tenki/sandbox/v1/sandbox_pb.js";
import type { Session } from "./session.js";
import { uploadRequest, withUploadIdleTimeout, type UploadActivity } from "./upload.js";

type DataPlaneClient = Awaited<ReturnType<Session["requireDataPlane"]>>;

export interface FileInfo {
  path: string;
  size: bigint;
  mode: number;
  isDir: boolean;
  modifiedUnixNs: bigint;
  isSymlink?: boolean;
  symlinkTarget?: string;
}

/** Guest account a file call acts as, such as "root"; omitted uses the session's default user. */
export interface FileUserOptions {
  user?: string;
}

export interface ReadStreamOptions extends FileUserOptions {
  offset?: bigint | number;
  length?: bigint | number;
  chunkBytes?: number;
}

export interface WriteFileOptions extends FileUserOptions {
  signal?: AbortSignal;
}

export interface WriteStreamOptions extends WriteFileOptions {
  mode?: number;
  truncate?: boolean;
  sync?: boolean;
  /** Writes outside the workdir as root; setuid, setgid and sticky bits are never applied. */
  privileged?: boolean;
}

export interface ListOptions extends FileUserOptions {
  includeHidden?: boolean;
}

export async function readFileStream(
  session: Session,
  path: string,
  options?: ReadStreamOptions,
): Promise<ReadableStream<Uint8Array>> {
  const request = create(ReadFileStreamRequestSchema, {
    sessionId: session.id,
    path,
    offset: toBigInt(options?.offset),
    length: toBigInt(options?.length),
    chunkBytes: options?.chunkBytes ?? 0,
    user: options?.user ?? "",
  });

  // Refuse a named user when the call is made, as the other file calls do, not when the stream is first read.
  const namedClient = options?.user
    ? await session.requireDataPlane(true, { kind: "file", user: options.user })
    : undefined;
  const abort = new AbortController();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        const dataPlane = namedClient ?? (await session.requireDataPlane(true, { kind: "file", signal: abort.signal }));
        if (abort.signal.aborted) return;
        const responses = unwrapReadFileStream(
          dataPlane.readFileStream(create(SandboxSessionDataPlaneServiceReadFileStreamRequestSchema, { request }), {
            signal: abort.signal,
          }),
        );
        for await (const frame of responses) {
          if (frame.data.byteLength > 0) controller.enqueue(frame.data);
          if (frame.eof) break;
        }
        controller.close();
      } catch (err) {
        controller.error(mapError(err));
      }
    },
    cancel(reason) {
      abort.abort(reason);
    },
  });
}

const PARALLEL_LANES = 8;
// A stream sends small parts so that each of its connections always has another part queued.
const STREAM_PART_BYTES = 4 * 1024 * 1024;
const STREAM_LANES = 3;
// Bounds the parts one stream holds: the one being filled and the ones being sent.
const STREAM_PART_BUFFERS = 8;
const UPLOAD_PART_BYTES = 8 * 1024 * 1024;
const WRITE_STREAM_CHUNK_BYTES = 1024 * 1024;
// Larger files are read over one stream instead of allocating the size the sandbox reports up front.
const PARALLEL_READ_MAX_BYTES = 1024 * 1024 * 1024;

export function parallelReadSizeOk(size: number): boolean {
  return size > 0 && size <= PARALLEL_READ_MAX_BYTES;
}

export function parallelRange(size: number, lanes: number, lane: number) {
  const part = Math.ceil(size / lanes);
  const offset = Math.min(size, lane * part);
  return { offset, end: Math.min(size, offset + part) };
}

function parallelLaneCount(size: number): number {
  return Math.max(1, Math.min(PARALLEL_LANES, Math.ceil(size / UPLOAD_PART_BYTES)));
}

// Reads a file of `size` bytes as byte ranges over several data-plane connections at once. Returns
// undefined when a range failed, or the file changed during the read, so the caller can fall back to one stream.
export async function readFileParallel(session: Session, path: string, size: number): Promise<Uint8Array | undefined> {
  // Each lane opens the path itself, so a replace between their opens would mix two versions of the file.
  const before = await stat(session, path).catch(() => undefined);
  if (before?.size !== BigInt(size)) return undefined;
  const clients = await session.requireDataPlaneLanes(parallelLaneCount(size));
  const content = new Uint8Array(size);
  const abort = new AbortController();
  let sizeChanged = false;
  try {
    await Promise.all(
      clients.map(async (client, lane) => {
        const { offset, end } = parallelRange(size, clients.length, lane);
        if (offset >= end) return;
        const request = create(ReadFileStreamRequestSchema, {
          sessionId: session.id,
          path,
          offset: BigInt(offset),
          length: BigInt(end - offset),
        });
        let at = offset;
        const responses = client.readFileStream(
          create(SandboxSessionDataPlaneServiceReadFileStreamRequestSchema, { request }),
          { signal: abort.signal },
        );
        for await (const frame of unwrapReadFileStream(responses)) {
          if (frame.totalSize !== BigInt(size) || at + frame.data.byteLength > end) {
            sizeChanged = true;
            abort.abort();
            return;
          }
          content.set(frame.data, at);
          at += frame.data.byteLength;
          if (frame.eof) break;
        }
        if (at !== end) {
          sizeChanged = true;
          abort.abort();
        }
      }),
    );
  } catch {
    abort.abort();
    return undefined;
  }
  if (sizeChanged) return undefined;
  const after = await stat(session, path).catch(() => undefined);
  if (after?.size !== before.size || after.modifiedUnixNs !== before.modifiedUnixNs) return undefined;
  return content;
}

export function uploadDataPlane(session: Session, user?: string, caller?: AbortSignal): Promise<DataPlaneClient> {
  return uploadRequest(
    session,
    caller,
    (signal) => session.requireDataPlane(true, { kind: "file", user, signal }),
    "readiness",
  );
}

export async function largeWriteTarget(
  session: Session,
  path: string,
  user = "",
  caller?: AbortSignal,
): Promise<{ mode: number; parallel: boolean; resumable: boolean }> {
  const request = create(StatRequestSchema, { sessionId: session.id, path, user });
  const dataPlane = await uploadDataPlane(session, user, caller);
  const stat = await uploadRequest(
    session,
    caller,
    async (signal) => {
      try {
        return (
          await dataPlane.stat?.(create(SandboxSessionDataPlaneServiceStatRequestSchema, { request }), { signal })
        )?.response;
      } catch (err) {
        if (err instanceof ConnectError) {
          // Older guests classify a missing parent as a path check failure.
          const missingParent =
            err.code === Code.PermissionDenied &&
            /path_escape: (?:no such file or directory|lstat .*: no such file or directory$)/is.test(err.rawMessage);
          if (missingParent || err.code === Code.Unimplemented || mapError(err) instanceof FileNotFoundError)
            return undefined;
        }
        throw err;
      }
    },
    "retry",
  );
  return {
    mode: !stat?.exists || stat.isDir ? 0o644 : stat.mode & 0o777,
    parallel: stat?.supportsParallelFileWrites ?? false,
    resumable: stat?.supportsResumableFileWrites ?? false,
  };
}

export async function writeFileStream(
  session: Session,
  path: string,
  data: ReadableStream<Uint8Array>,
  options?: WriteStreamOptions,
): Promise<void> {
  const caller = options?.signal;
  try {
    caller?.throwIfAborted();
    const negotiate = !options?.user && !options?.privileged && options?.truncate !== false;
    const resumable = negotiate && (await largeWriteTarget(session, path, "", caller)).resumable;
    const client = await uploadDataPlane(session, options?.user, caller);
    if (!resumable) {
      await streamWrite(client, session, path, data, options);
      return;
    }
    const reader = data.getReader();
    const uploadId = crypto.randomUUID();
    const failure = new AbortController();
    const signal = caller ? AbortSignal.any([caller, failure.signal]) : failure.signal;
    const activity: UploadActivity = { at: 0 };
    const buffers: Uint8Array[] = [];
    const sending = new Set<Promise<void>>();
    let lanes: DataPlaneClient[] | undefined;
    let offset = 0n;
    let remaining: Uint8Array = new Uint8Array(0);

    // Reading the caller's source is not upload progress, so only the parts in flight run the idle timer.
    async function fill(buffer: Uint8Array): Promise<number> {
      return withUploadIdleTimeout(signal, undefined, async (aborted) => {
        let used = 0;
        while (used < buffer.byteLength) {
          if (remaining.byteLength === 0) {
            const next = await reader.read();
            aborted.throwIfAborted();
            if (next.done) break;
            remaining = next.value;
            if (!remaining.byteLength) {
              await setImmediate(undefined, { signal: aborted });
              continue;
            }
          }
          const count = Math.min(buffer.byteLength - used, remaining.byteLength);
          buffer.set(remaining.subarray(0, count), used);
          remaining = remaining.subarray(count);
          used += count;
        }
        return used;
      });
    }

    async function send(lane: DataPlaneClient, part: Uint8Array, at: bigint, finishUpload: boolean): Promise<void> {
      const response = await streamWrite(
        lane,
        session,
        path,
        part,
        { ...options, signal },
        { uploadId, offset: at, totalSize: 0n, resumable: true, finishUpload },
        activity,
      );
      if (response?.committed !== finishUpload) {
        throw new IncompleteWriteError(`write incomplete: ${path}: unexpected upload commit state`);
      }
    }

    try {
      for (;;) {
        const buffer = buffers.pop() ?? new Uint8Array(STREAM_PART_BYTES);
        const size = await fill(buffer);
        if (size < buffer.byteLength) {
          await Promise.all(sending);
          await send(client, buffer.subarray(0, size), offset, true);
          return;
        }
        lanes ??= await uploadRequest(session, signal, () => session.requireDataPlaneLanes(STREAM_LANES), "readiness");
        const lane = lanes[Number(offset / BigInt(STREAM_PART_BYTES)) % lanes.length];
        const sent = send(lane, buffer, offset, false).then(() => void buffers.push(buffer));
        sending.add(sent);
        sent.then(
          () => sending.delete(sent),
          (err: unknown) => failure.abort(err),
        );
        if (sending.size >= STREAM_PART_BUFFERS - 1) await Promise.race(sending);
        offset += BigInt(size);
      }
    } catch (err) {
      failure.abort(err);
      await Promise.allSettled(sending);
      throw err;
    } finally {
      reader.releaseLock();
    }
  } catch (err) {
    void data.cancel(err).catch(() => {});
    throw err;
  }
}

// Streams content in frames of at most 1 MiB.
function chunkedSource(content: Uint8Array): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= content.byteLength) {
        controller.close();
        return;
      }
      controller.enqueue(content.subarray(offset, offset + WRITE_STREAM_CHUNK_BYTES));
      offset += WRITE_STREAM_CHUNK_BYTES;
    },
  });
}

interface WritePart {
  uploadId: string;
  offset: bigint;
  totalSize: bigint;
  resumable: boolean;
  finishUpload: boolean;
}

export async function streamWrite(
  dataPlane: DataPlaneClient,
  session: Session,
  path: string,
  data: ReadableStream<Uint8Array> | Uint8Array,
  options?: WriteStreamOptions,
  part?: WritePart,
  activity?: UploadActivity,
): Promise<WriteFileStreamResponse | undefined> {
  const start = create(WriteFileStreamRequestSchema, {
    payload: {
      case: "start",
      value: {
        sessionId: session.id,
        path,
        mode: options?.mode ?? 0o644,
        truncate: options?.truncate ?? true,
        sync: options?.sync ?? false,
        privileged: options?.privileged ?? false,
        user: options?.user ?? "",
        ...part,
      },
    },
  });
  // A legacy stream reads its source inside Connect, which can wrap a read error as an RPC failure.
  const source = data instanceof Uint8Array ? undefined : new AbortController();
  const caller = options?.signal;
  const abort = source && caller ? AbortSignal.any([source.signal, caller]) : (source?.signal ?? caller);
  return uploadRequest(
    session,
    abort,
    async (signal, progress, waitForSource) => {
      const reader = (data instanceof Uint8Array ? chunkedSource(data) : data).getReader();
      let sent = 0n;
      let complete = false;
      // Pull only as fast as the transport accepts frames.
      async function* frames() {
        if (part?.resumable && start.payload.case === "start")
          start.payload.value.createUpload = !activity?.acknowledged;
        yield create(SandboxSessionDataPlaneServiceWriteFileStreamRequestSchema, { frame: start });
        for (;;) {
          const next = await (source ? waitForSource(reader.read()) : reader.read()).catch((err) => {
            source?.abort(err);
            throw err;
          });
          signal.throwIfAborted();
          if (next.done) {
            complete = true;
            progress(Math.min(Number(sent), UPLOAD_PART_BYTES));
            return;
          }
          if (!next.value.byteLength) {
            await setImmediate(undefined, { signal });
            continue;
          }
          sent += BigInt(next.value.byteLength);
          progress();
          const frame = create(WriteFileStreamRequestSchema, { payload: { case: "data", value: next.value } });
          yield create(SandboxSessionDataPlaneServiceWriteFileStreamRequestSchema, { frame });
        }
      }
      const closeReader = () => {
        if (!complete) void reader.cancel().catch(() => {});
        reader.releaseLock();
      };
      signal.addEventListener("abort", closeReader, { once: true });
      try {
        const { response } = await dataPlane.writeFileStream(frames(), { signal });
        if (!complete) throw new StreamClosedError("server ended the write stream before all data was sent");
        ensureFullWrite(path, sent, response?.bytesWritten);
        if (part?.resumable && response?.uploadId !== part.uploadId) {
          throw new IncompleteWriteError(`write incomplete: ${path}: unexpected upload ID`);
        }
        if (activity) activity.acknowledged = true;
        return response;
      } finally {
        signal.removeEventListener("abort", closeReader);
        if (!signal.aborted) closeReader();
      }
    },
    part?.resumable ? "retry" : "once",
    activity,
  );
}

export type ParallelWriteOutcome = "written" | "unsupported" | "single-lane" | "part-failed";

export async function writeFileParallel(
  session: Session,
  path: string,
  content: Uint8Array,
  mode: number,
  resumable: boolean,
  caller?: AbortSignal,
): Promise<ParallelWriteOutcome> {
  const size = content.byteLength;
  const clients = await uploadRequest(
    session,
    caller,
    () => session.requireDataPlaneLanes(parallelLaneCount(size)),
    "readiness",
  );
  if (!resumable && clients.length < 2) return "single-lane";
  const uploadId = crypto.randomUUID();
  const activity: UploadActivity = { at: 0 };
  const abort = new AbortController();
  const signal = caller ? AbortSignal.any([caller, abort.signal]) : abort.signal;
  // Every lane carries the same number of parts.
  const partCount = clients.length * (resumable ? Math.ceil(size / (clients.length * UPLOAD_PART_BYTES)) : 1);
  let committed = 0;
  let unsupported = false;
  async function writePart(client: DataPlaneClient, index: number) {
    const { offset, end } = parallelRange(size, partCount, index);
    if (offset >= end) return;
    const response = await streamWrite(
      client,
      session,
      path,
      content.subarray(offset, end),
      { mode, signal },
      { uploadId, offset: BigInt(offset), totalSize: BigInt(size), resumable, finishUpload: false },
      activity,
    );
    if (response?.uploadId !== uploadId) unsupported = true;
    if (response?.committed) committed++;
  }
  try {
    // Two parts per lane keep its connection busy: an idle one restarts slowly behind a congested uplink.
    const senders = Math.min(partCount, 2 * clients.length);
    await Promise.all(
      Array.from({ length: senders }, async (_, sender) => {
        const client = clients[sender % clients.length];
        for (let i = sender; i < partCount; i += senders) {
          await writePart(client, i);
        }
      }),
    );
  } catch (err) {
    abort.abort(err);
    caller?.throwIfAborted();
    if (resumable || err instanceof UploadSessionExpiredError || err instanceof UploadStalledError) throw err;
    return parallelWritesUnavailable(err) ? "unsupported" : "part-failed";
  }
  if (unsupported) return "unsupported";
  if (!resumable && committed === 0) return "part-failed";
  if (committed !== 1) {
    throw new IncompleteWriteError(
      `write incomplete: ${path}: the sandbox did not commit the parallel write exactly once`,
    );
  }
  return "written";
}

function parallelWritesUnavailable(err: unknown): boolean {
  return err instanceof Error && err.message.includes("does not support parallel file writes");
}

export async function stat(session: Session, path: string, options?: FileUserOptions): Promise<FileInfo> {
  try {
    const request = create(StatRequestSchema, { sessionId: session.id, path, user: options?.user ?? "" });
    const dataPlane = await session.requireDataPlane(true, { kind: "file", user: options?.user });
    const resp: StatResponse = (
      await dataPlane.stat(create(SandboxSessionDataPlaneServiceStatRequestSchema, { request }))
    ).response!;
    if (!resp.exists) {
      throw new FileNotFoundError(`no such file or directory: ${path}`);
    }
    return {
      path,
      size: resp.size,
      mode: resp.mode,
      isDir: resp.isDir,
      modifiedUnixNs: resp.modifiedUnixNs,
      isSymlink: resp.isSymlink,
      symlinkTarget: resp.symlinkTarget || undefined,
    };
  } catch (err) {
    throw mapError(err);
  }
}

export async function mkdir(session: Session, path: string, options?: FileUserOptions): Promise<void> {
  try {
    const request = create(MkdirRequestSchema, {
      sessionId: session.id,
      path,
      mode: 0o755,
      recursive: true,
      user: options?.user ?? "",
    });
    const dataPlane = await session.requireDataPlane(true, { kind: "file", user: options?.user });
    await dataPlane.mkdir(create(SandboxSessionDataPlaneServiceMkdirRequestSchema, { request }));
  } catch (err) {
    throw mapError(err);
  }
}

export async function remove(session: Session, path: string, options?: FileUserOptions): Promise<void> {
  try {
    const request = create(RemoveRequestSchema, {
      sessionId: session.id,
      path,
      recursive: true,
      user: options?.user ?? "",
    });
    const dataPlane = await session.requireDataPlane(true, { kind: "file", user: options?.user });
    await dataPlane.remove(create(SandboxSessionDataPlaneServiceRemoveRequestSchema, { request }));
  } catch (err) {
    throw mapError(err);
  }
}

export async function list(session: Session, path: string, options?: ListOptions): Promise<FileInfo[]> {
  try {
    const request = create(ListRequestSchema, {
      sessionId: session.id,
      path,
      includeHidden: options?.includeHidden ?? false,
      user: options?.user ?? "",
    });
    const dataPlane = await session.requireDataPlane(true, { kind: "file", user: options?.user });
    const resp: ListResponse = (
      await dataPlane.list(create(SandboxSessionDataPlaneServiceListRequestSchema, { request }))
    ).response!;
    return resp.entries.map((entry) => ({
      path: entry.name,
      size: entry.size,
      mode: entry.mode,
      isDir: entry.isDir,
      modifiedUnixNs: entry.modifiedUnixNs,
    }));
  } catch (err) {
    throw mapError(err);
  }
}

async function* unwrapReadFileStream(responses: AsyncIterable<{ response?: ReadFileStreamResponse }>) {
  for await (const response of responses) {
    if (response.response) yield response.response;
  }
}

function toBigInt(value: bigint | number | undefined): bigint {
  if (value == null) return 0n;
  return typeof value === "bigint" ? value : BigInt(value);
}
