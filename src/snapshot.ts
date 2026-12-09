import { timestampDate } from "@bufbuild/protobuf/wkt";

import {
  DEFAULT_SNAPSHOT_CREATE_TIMEOUT_MS,
  SNAPSHOT_NOT_FOUND_GRACE_MS,
  snapshotReadyPollDelayMs,
} from "./constants.js";
import {
  SnapshotFailedError,
  SnapshotNotDurableError,
  SnapshotNotFoundError,
  SnapshotWaitTimeoutError,
} from "./errors.js";
import type { Snapshot as ProtoSnapshot } from "./internal/proto/tenki/sandbox/v1/sandbox_pb.js";
import {
  SnapshotDurabilityState as ProtoSnapshotDurabilityState,
  SnapshotState as ProtoSnapshotState,
  SnapshotType as ProtoSnapshotType,
} from "./internal/proto/tenki/sandbox/v1/sandbox_pb.js";
import { sleep } from "./sleep.js";

export type SnapshotState = "UNSPECIFIED" | "CREATING" | "READY" | "FAILED" | "DELETING" | "DELETED";
/** LOCAL_READY: on the host that took it. DURABLE_CEPH: on shared cluster storage. DURABLE: uploaded to object storage. */
export type SnapshotDurabilityState = "UNSPECIFIED" | "LOCAL_READY" | "DURABLE_CEPH" | "DURABLE" | "PROPAGATION_FAILED";
export type SnapshotType = "UNSPECIFIED" | "USER" | "PAUSE" | "TEMPLATE";

export interface SnapshotDownloadURL {
  url: string;
  expiresAt?: Date;
}

export interface Snapshot {
  id: string;
  sessionId: string;
  workspaceId: string;
  name: string;
  state: SnapshotState;
  sizeBytes: number;
  /** May be 0 until durabilityState is DURABLE. */
  compressedBytes: number;
  memoryBytes: number;
  baseImageId: string;
  createdAt: Date;
  expiresAt?: Date;
  tags: string[];
  type: SnapshotType;
  cpuCores: number;
  memoryMb: number;
  diskSizeGb: number;
  rawImageAvailable: boolean;
  readonly hasRuntimeSecrets: boolean;
  /** Set when state is FAILED. */
  failureReason?: string;
  durabilityState: SnapshotDurabilityState;
  /** Set when the upload to durable storage failed. */
  propagationError?: string;
}

export function snapshotStateFromProto(state: ProtoSnapshotState): SnapshotState {
  switch (state) {
    case ProtoSnapshotState.CREATING:
      return "CREATING";
    case ProtoSnapshotState.READY:
      return "READY";
    case ProtoSnapshotState.FAILED:
      return "FAILED";
    case ProtoSnapshotState.DELETING:
      return "DELETING";
    case ProtoSnapshotState.DELETED:
      return "DELETED";
    default:
      return "UNSPECIFIED";
  }
}

export function snapshotDurabilityStateFromProto(state: ProtoSnapshotDurabilityState): SnapshotDurabilityState {
  switch (state) {
    case ProtoSnapshotDurabilityState.LOCAL_READY:
      return "LOCAL_READY";
    case ProtoSnapshotDurabilityState.DURABLE_CEPH:
      return "DURABLE_CEPH";
    case ProtoSnapshotDurabilityState.DURABLE:
      return "DURABLE";
    case ProtoSnapshotDurabilityState.PROPAGATION_FAILED:
      return "PROPAGATION_FAILED";
    default:
      return "UNSPECIFIED";
  }
}

/** Returns true once the snapshot is DURABLE, false while its upload may still finish, and throws when it never will. */
export function snapshotIsDurable(snap: Snapshot): boolean {
  if (snap.state === "FAILED") {
    const reason = snap.failureReason ? `: ${snap.failureReason}` : "";
    throw new SnapshotFailedError(`snapshot ${snap.id} failed${reason}`, { failureReason: snap.failureReason });
  }
  if (snap.state === "DELETING" || snap.state === "DELETED") {
    throw new SnapshotNotFoundError(`snapshot ${snap.id} was deleted`);
  }
  switch (snap.durabilityState) {
    case "DURABLE":
      return true;
    case "PROPAGATION_FAILED":
      throw new SnapshotNotDurableError(`snapshot ${snap.id} upload did not become durable`);
    case "DURABLE_CEPH":
      if (!snap.propagationError) return false;
      throw new SnapshotNotDurableError(
        `snapshot ${snap.id} is on cluster storage but its upload failed: ${snap.propagationError}`,
      );
    case "UNSPECIFIED":
      if (snap.state !== "READY") return false;
      throw new SnapshotNotDurableError(
        `snapshot ${snap.id} has unspecified durability state; it may predate durability tracking`,
      );
    default:
      return false;
  }
}

export function snapshotIsReady(state: SnapshotState): boolean {
  return state === "READY";
}

export function snapshotIsTerminal(state: SnapshotState): boolean {
  return state === "FAILED" || state === "DELETED";
}

/** Polls getSnapshot until the snapshot is READY; shared by TenkiSandbox.waitSnapshotReady and Session.snapshot. */
export async function pollSnapshotReady(
  getSnapshot: (snapshotId: string) => Promise<Snapshot>,
  snapshotId: string,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<Snapshot> {
  const started = Date.now();
  const deadline = started + (timeoutMs ?? DEFAULT_SNAPSHOT_CREATE_TIMEOUT_MS);
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const snap = await getSnapshot(snapshotId).catch((err: unknown) => {
      const retryable = err instanceof SnapshotNotFoundError && Date.now() - started < SNAPSHOT_NOT_FOUND_GRACE_MS;
      if (!retryable) throw err;
      return undefined;
    });
    if (snap && snapshotIsReady(snap.state)) return snap;
    if (snap?.state === "FAILED") {
      const reason = snap.failureReason ? `: ${snap.failureReason}` : "";
      throw new SnapshotFailedError(`snapshot entered terminal state: FAILED${reason}`, {
        failureReason: snap.failureReason,
      });
    }
    if (snap && snapshotIsTerminal(snap.state)) {
      throw new Error(`snapshot entered terminal state: ${snap.state}`);
    }
    await sleep(snapshotReadyPollDelayMs(Date.now() - started), signal);
  }
  throw new SnapshotWaitTimeoutError(
    `timeout waiting for snapshot ${snapshotId} to become ready; it is still being created, call waitSnapshotReady("${snapshotId}") to keep waiting`,
  );
}

export function snapshotTypeFromProto(type: ProtoSnapshotType): SnapshotType {
  switch (type) {
    case ProtoSnapshotType.USER:
      return "USER";
    case ProtoSnapshotType.PAUSE:
      return "PAUSE";
    case ProtoSnapshotType.TEMPLATE:
      return "TEMPLATE";
    default:
      return "UNSPECIFIED";
  }
}

export function snapshotFromProto(proto: ProtoSnapshot): Snapshot {
  return {
    id: proto.id,
    sessionId: proto.sessionId,
    workspaceId: proto.workspaceId ?? "",
    name: proto.name ?? "",
    state: snapshotStateFromProto(proto.state),
    sizeBytes: Number(proto.sizeBytes),
    compressedBytes: Number(proto.compressedBytes),
    memoryBytes: Number(proto.memoryBytes),
    baseImageId: proto.baseImageId,
    createdAt: proto.createdAt ? timestampDate(proto.createdAt) : new Date(0),
    expiresAt: proto.expiresAt ? timestampDate(proto.expiresAt) : undefined,
    tags: [...(proto.tags ?? [])],
    type: snapshotTypeFromProto(proto.type),
    cpuCores: proto.cpuCores,
    memoryMb: proto.memoryMb,
    diskSizeGb: proto.diskSizeGb,
    rawImageAvailable: proto.rawImageAvailable,
    hasRuntimeSecrets: proto.hasRuntimeSecrets,
    failureReason: proto.failureReason || undefined,
    durabilityState: snapshotDurabilityStateFromProto(proto.durabilityState),
    propagationError: proto.propagationError || undefined,
  };
}
