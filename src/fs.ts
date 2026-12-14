import { create } from "@bufbuild/protobuf";

import {
  ensureFullWrite,
  FileNotFoundError,
  IncompleteWriteError,
  mapError,
  mapWriteError,
  StreamClosedError,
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
  type WriteFileStreamRequest,
  type WriteFileStreamResponse,
} from "./internal/proto/tenki/sandbox/v1/sandbox_pb.js";
import type { Session } from "./session.js";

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

export interface WriteStreamOptions extends FileUserOptions {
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
  if (options?.user) await session.requireFileUser(options.user);
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        const dataPlane = await session.requireDataPlane();
        const responses = unwrapReadFileStream(
          dataPlane.readFileStream(create(SandboxSessionDataPlaneServiceReadFileStreamRequestSchema, { request })),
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
  });
}

const PARALLEL_LANES = 8;
const PARALLEL_MIN_PART_BYTES = 8 * 1024 * 1024;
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
  return Math.max(1, Math.min(PARALLEL_LANES, Math.ceil(size / PARALLEL_MIN_PART_BYTES)));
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

const RPC_DONE = Symbol("rpc-done");

export async function writeFileStream(
  session: Session,
  path: string,
  data: ReadableStream<Uint8Array>,
  options?: WriteStreamOptions,
): Promise<void> {
  if (options?.user) await session.requireFileUser(options.user);
  await streamWrite(await session.requireDataPlane(), session.id, path, data, options, undefined, undefined);
}

// Streams content in frames of at most 1 MiB.
export function chunkedSource(content: Uint8Array): ReadableStream<Uint8Array> {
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
}

// Writes one stream on a given data-plane client: a whole file, or one part of a parallel write.
async function streamWrite(
  dataPlane: DataPlaneClient,
  sessionId: string,
  path: string,
  data: ReadableStream<Uint8Array>,
  options: WriteStreamOptions | undefined,
  part: WritePart | undefined,
  signal: AbortSignal | undefined,
): Promise<WriteFileStreamResponse | undefined> {
  const outbound = new AsyncQueue<WriteFileStreamRequest>();
  outbound.push(
    create(WriteFileStreamRequestSchema, {
      payload: {
        case: "start",
        value: {
          sessionId,
          path,
          mode: options?.mode ?? 0o644,
          truncate: options?.truncate ?? true,
          sync: options?.sync ?? false,
          privileged: options?.privileged ?? false,
          user: options?.user ?? "",
          ...part,
        },
      },
    }),
  );

  const abort = new AbortController();
  signal?.addEventListener("abort", () => abort.abort(), { once: true });
  const response = dataPlane.writeFileStream(wrapWriteFileStream(outbound), { signal: abort.signal });
  // Settles when the RPC ends either way (also marking a rejection handled; the awaits below still
  // observe it), so a server that ends the stream is noticed even while the source is stalled.
  let rpcSettled = false;
  const rpcDone = new Promise<typeof RPC_DONE>((resolve) => {
    const settle = () => {
      rpcSettled = true;
      resolve(RPC_DONE);
    };
    response.then(settle, settle);
  });
  const reader = data.getReader();
  let sent = 0n;
  try {
    for (;;) {
      const next = rpcSettled ? RPC_DONE : await Promise.race([rpcDone, reader.read()]);
      if (next === RPC_DONE) {
        // The server ended the stream before the source did; cancel the source (resolving the pending read).
        void reader.cancel().catch(() => {});
        await response; // surfaces the server's error when it aborted
        throw new StreamClosedError("server ended the write stream before all data was sent");
      }
      if (next.done) break;
      sent += BigInt(next.value.byteLength);
      outbound.push(create(WriteFileStreamRequestSchema, { payload: { case: "data", value: next.value } }));
    }
    outbound.close();
    const result = (await response).response;
    ensureFullWrite(path, sent, result?.bytesWritten);
    return result;
  } catch (err) {
    abort.abort(); // cancel the RPC so the server sees an abort, not a clean half-close (SC-012)
    outbound.fail(err);
    throw mapWriteError(err);
  } finally {
    reader.releaseLock();
  }
}

// ParallelWriteOutcome tells the caller to write one stream on anything but "written": "unsupported" when the sandbox
// wrote a part as the whole file, so the file must be written again; "part-failed" when the upload was not committed.
export type ParallelWriteOutcome = "written" | "unsupported" | "single-lane" | "part-failed";

// writeFileParallel writes content as concurrent parts that the sandbox assembles and renames into place.
export async function writeFileParallel(
  session: Session,
  path: string,
  content: Uint8Array,
  mode: number,
): Promise<ParallelWriteOutcome> {
  const size = content.byteLength;
  const clients = await session.requireDataPlaneLanes(parallelLaneCount(size));
  if (clients.length < 2) return "single-lane";
  const uploadId = crypto.randomUUID();
  const abort = new AbortController();
  let firstError: unknown;
  const results = await Promise.allSettled(
    clients.map(async (client, lane) => {
      const { offset, end } = parallelRange(size, clients.length, lane);
      if (offset >= end) return undefined;
      try {
        return await streamWrite(
          client,
          session.id,
          path,
          chunkedSource(content.subarray(offset, end)),
          { mode },
          { uploadId, offset: BigInt(offset), totalSize: BigInt(size) },
          abort.signal,
        );
      } catch (err) {
        if (!abort.signal.aborted) firstError = err;
        abort.abort();
        throw err;
      }
    }),
  );
  if (results.some((result) => result.status === "rejected")) {
    return parallelWritesUnavailable(firstError) ? "unsupported" : "part-failed";
  }
  const responses = results.flatMap((result) => (result.status === "fulfilled" && result.value ? [result.value] : []));
  if (responses.some((response) => response.uploadId !== uploadId)) return "unsupported";
  const committed = responses.filter((response) => response.committed).length;
  // Fall back to one stream when no part committed: the upload was never renamed into place.
  if (committed === 0) return "part-failed";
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
    if (options?.user) await session.requireFileUser(options.user);
    const request = create(StatRequestSchema, { sessionId: session.id, path, user: options?.user ?? "" });
    const dataPlane = await session.requireDataPlane();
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
    if (options?.user) await session.requireFileUser(options.user);
    const request = create(MkdirRequestSchema, {
      sessionId: session.id,
      path,
      mode: 0o755,
      recursive: true,
      user: options?.user ?? "",
    });
    const dataPlane = await session.requireDataPlane();
    await dataPlane.mkdir(create(SandboxSessionDataPlaneServiceMkdirRequestSchema, { request }));
  } catch (err) {
    throw mapError(err);
  }
}

export async function remove(session: Session, path: string, options?: FileUserOptions): Promise<void> {
  try {
    if (options?.user) await session.requireFileUser(options.user);
    const request = create(RemoveRequestSchema, {
      sessionId: session.id,
      path,
      recursive: true,
      user: options?.user ?? "",
    });
    const dataPlane = await session.requireDataPlane();
    await dataPlane.remove(create(SandboxSessionDataPlaneServiceRemoveRequestSchema, { request }));
  } catch (err) {
    throw mapError(err);
  }
}

export async function list(session: Session, path: string, options?: ListOptions): Promise<FileInfo[]> {
  try {
    if (options?.user) await session.requireFileUser(options.user);
    const request = create(ListRequestSchema, {
      sessionId: session.id,
      path,
      includeHidden: options?.includeHidden ?? false,
      user: options?.user ?? "",
    });
    const dataPlane = await session.requireDataPlane();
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

async function* wrapWriteFileStream(outbound: AsyncIterable<WriteFileStreamRequest>) {
  for await (const frame of outbound) {
    yield create(SandboxSessionDataPlaneServiceWriteFileStreamRequestSchema, { frame });
  }
}

class AsyncQueue<T> implements AsyncIterable<T> {
  private values: T[] = [];
  private resolvers: Array<(result: IteratorResult<T>) => void> = [];
  private done = false;
  private error: unknown;

  push(value: T): void {
    const resolve = this.resolvers.shift();
    if (resolve) resolve({ done: false, value });
    else this.values.push(value);
  }

  close(): void {
    this.done = true;
    for (const resolve of this.resolvers.splice(0)) resolve({ done: true, value: undefined });
  }

  fail(error: unknown): void {
    this.error = error;
    this.close();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    for (;;) {
      if (this.values.length > 0) {
        yield this.values.shift()!;
        continue;
      }
      if (this.error) throw this.error;
      if (this.done) return;
      const next = await new Promise<IteratorResult<T>>((resolve) => this.resolvers.push(resolve));
      if (this.error) throw this.error; // fail() wakes blocked consumers via close(); surface the error, don't return clean
      if (next.done) return;
      yield next.value;
    }
  }
}

function toBigInt(value: bigint | number | undefined): bigint {
  if (value == null) return 0n;
  return typeof value === "bigint" ? value : BigInt(value);
}
