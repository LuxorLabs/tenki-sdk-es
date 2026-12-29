import { setTimeout as setTimer } from "node:timers/promises";
import { create } from "@bufbuild/protobuf";
import { timestampDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";

import { WAIT_POLL_ATTEMPT_TIMEOUT_MS } from "./constants.js";
import {
  InvalidArgumentError,
  mapError,
  mapWriteError,
  SessionNotFoundError,
  UploadSessionExpiredError,
  UploadStalledError,
} from "./errors.js";
import { GetSessionRequestSchema, SessionState } from "./internal/proto/tenki/sandbox/v1/sandbox_pb.js";
import type { ClientOptions } from "./options.js";
import { isTransientTransportError } from "./refused-stream.js";
import type { Session } from "./session.js";

export type UploadOptions = Readonly<Required<Pick<ClientOptions, "uploadIdleTimeoutMs" | "uploadRetries">>>;

export function resolveUploadOptions(options?: ClientOptions): UploadOptions {
  const { uploadIdleTimeoutMs = 30_000, uploadRetries = 2 } = options ?? {};
  if (!Number.isInteger(uploadIdleTimeoutMs) || uploadIdleTimeoutMs < 1 || uploadIdleTimeoutMs > 2_147_483_647) {
    throw new InvalidArgumentError("uploadIdleTimeoutMs must be an integer between 1 and 2147483647");
  }
  if (!Number.isInteger(uploadRetries) || uploadRetries < 0 || uploadRetries > 10) {
    throw new InvalidArgumentError("uploadRetries must be an integer between 0 and 10");
  }
  return { uploadIdleTimeoutMs, uploadRetries };
}

// The transport reports no progress on bytes it has buffered, so the deadline adds their time at this rate.
const MIN_UPLOAD_BYTES_PER_MS = (64 * 1024) / 1_000;

// Requests of one upload share it, so progress on any of them keeps the others from stalling.
export type UploadActivity = { at: number; acknowledged?: boolean };

// waitForSource pauses the idle timer while the caller's source is read, so a slow source is never a stall.
type UploadOperation<T> = (
  signal: AbortSignal,
  progress: (unackedBytes?: number) => void,
  waitForSource: <R>(read: Promise<R>) => Promise<R>,
) => Promise<T>;

export async function withUploadIdleTimeout<T>(
  caller: AbortSignal | undefined,
  uploadIdleTimeoutMs: number | undefined,
  operation: UploadOperation<T>,
  activity: UploadActivity = { at: 0 },
): Promise<T> {
  caller?.throwIfAborted();
  const controller = new AbortController();
  const signal = caller ? AbortSignal.any([caller, controller.signal]) : controller.signal;
  let timer: NodeJS.Timeout | undefined;
  let settled = false;
  let sourceReads = 0;
  let resumedAt = 0;
  const arm = (idleMs: number, timeoutMs: number) => {
    clearTimeout(timer);
    const check = () => {
      const remaining = Math.max(activity.at, resumedAt) + idleMs - performance.now();
      if (remaining >= 1) timer = setTimeout(check, remaining);
      else controller.abort(new UploadStalledError(`upload stalled for ${timeoutMs}ms without progress`));
    };
    timer = setTimeout(check, timeoutMs);
  };
  const progress = (unackedBytes = 0) => {
    if (uploadIdleTimeoutMs === undefined || settled) return;
    activity.at = performance.now();
    if (sourceReads > 0) return;
    arm(
      uploadIdleTimeoutMs,
      Math.min(uploadIdleTimeoutMs + Math.ceil(unackedBytes / MIN_UPLOAD_BYTES_PER_MS), 2_147_483_647),
    );
  };
  const waitForSource = async <R>(read: Promise<R>): Promise<R> => {
    if (uploadIdleTimeoutMs === undefined || settled) return read;
    sourceReads++;
    clearTimeout(timer);
    try {
      return await read;
    } finally {
      if (--sourceReads === 0 && !settled) {
        resumedAt = performance.now();
        arm(uploadIdleTimeoutMs, uploadIdleTimeoutMs);
      }
    }
  };
  progress();
  let onAbort!: () => void;
  const canceled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([operation(signal, progress, waitForSource), canceled]);
  } finally {
    settled = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

async function expiredDuringUpload(session: Session, caller?: AbortSignal): Promise<boolean> {
  const deadline = session.timeoutAt?.getTime();
  if (session.sticky || !deadline || deadline > Date.now()) return false;
  // A different client may have extended the sandbox since this handle was created.
  try {
    const { uploadIdleTimeoutMs } = session.uploadOptions ?? resolveUploadOptions();
    const { session: latest } = await withUploadIdleTimeout(
      caller,
      Math.min(uploadIdleTimeoutMs, WAIT_POLL_ATTEMPT_TIMEOUT_MS),
      (signal) => session.rpcClient.getSession(create(GetSessionRequestSchema, { sessionId: session.id }), { signal }),
    );
    if (latest?.sticky || latest?.state === SessionState.RUNNING) return false;
    if (latest?.timeoutAt) return timestampDate(latest.timeoutAt).getTime() <= Date.now();
  } catch (err) {
    caller?.throwIfAborted();
    // The control plane may have already removed an expired session; any other failure proves nothing.
    return mapError(err) instanceof SessionNotFoundError;
  }
  return true;
}

// A guest error can quote a path containing transport markers such as "goaway".
function transientUploadError(err: unknown): boolean {
  if (!(err instanceof ConnectError)) return false;
  if (err.code === Code.InvalidArgument) return /protocol error: incomplete envelope/i.test(err.rawMessage);
  const transportCodes = [
    Code.Unknown,
    Code.Aborted,
    Code.Internal,
    Code.Canceled,
    Code.Unavailable,
    Code.DeadlineExceeded,
    Code.ResourceExhausted,
  ];
  // Node's message for a connection dropped during the TLS handshake.
  const handshakeDropped = /disconnected before secure TLS connection was established/i.test(err.rawMessage);
  return transportCodes.includes(err.code) && (handshakeDropped || isTransientTransportError(err));
}

export async function uploadRequest<T>(
  session: Session,
  caller: AbortSignal | undefined,
  operation: UploadOperation<T>,
  policy: "readiness" | "once" | "retry" = "once",
  activity?: UploadActivity,
): Promise<T> {
  const { uploadIdleTimeoutMs, uploadRetries } = session.uploadOptions ?? resolveUploadOptions();
  try {
    // Credential renewal and route probes have their own readiness deadline.
    const idleTimeout = policy === "readiness" ? undefined : uploadIdleTimeoutMs;
    return await withUploadIdleTimeout(
      caller,
      idleTimeout,
      async (signal, progress, waitForSource) => {
        for (let attempt = 0; ; attempt++) {
          signal.throwIfAborted();
          try {
            return await operation(signal, progress, waitForSource);
          } catch (err) {
            if (policy !== "retry" || attempt >= uploadRetries || !transientUploadError(err)) throw err;
            // Outlast a brief reconnect: 0.5 s, doubling up to 5 s, plus up to half again as jitter.
            const delay = Math.min(500 * 2 ** attempt, 5_000) * (1 + Math.random() / 2);
            await setTimer(delay, undefined, { signal }).catch(() => {});
          }
        }
      },
      activity,
    );
  } catch (err) {
    caller?.throwIfAborted();
    const timeoutFenced =
      !session.sticky &&
      err instanceof ConnectError &&
      err.code === Code.FailedPrecondition &&
      /^session is fenced for timeout teardown(?:: claim .+)?$/.test(err.rawMessage);
    const mapped = mapWriteError(err);
    const disconnected = transientUploadError(err) || (err instanceof ConnectError && err.code === Code.Canceled);
    if (
      timeoutFenced ||
      ((disconnected || mapped instanceof SessionNotFoundError || mapped instanceof UploadStalledError) &&
        (await expiredDuringUpload(session, caller)))
    ) {
      throw new UploadSessionExpiredError(`session ${session.id} expired during upload`, { cause: err });
    }
    throw mapped;
  }
}
