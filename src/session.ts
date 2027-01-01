import { create } from "@bufbuild/protobuf";
import { durationFromMs, timestampDate, timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError, type CallOptions, type Client } from "@connectrpc/connect";

import {
  DEFAULT_VOLUME_DETACH_TIMEOUT_MS,
  pollBackoffMs,
  snapshotReadyPollDelayMs,
  WAIT_POLL_ATTEMPT_TIMEOUT_MS,
} from "./constants.js";
import type { SessionCost } from "./cost.js";
import { sessionCostFromProto } from "./cost.js";
import {
  closeDataPlaneConnection,
  createDataPlaneClient,
  DataPlaneCredentialManager,
  DataPlaneEndpointHints,
  warmDataPlaneConnection,
  type DataPlaneConfig,
} from "./data-plane.js";
import { dial, type DialOptions, type DialStream } from "./dial.js";
import {
  CapabilityUnavailableError,
  CommandTimeoutError,
  DataPlaneNotReadyError,
  dataPlaneNotReadyError,
  ensureFullWrite,
  FILE_USER_UNSUPPORTED,
  FileTooLargeError,
  ForkFailedError,
  InvalidArgumentError,
  InvalidStateError,
  isDataPlaneEdgeNotReady,
  isPausedSessionStateError,
  isStoppedSessionStateError,
  mapError,
  PauseFailedError,
  ResumeFailedError,
  ResumeWaitTimeoutError,
  RUN_AS_USER_UNSUPPORTED,
  SessionNotFoundError,
  SessionTerminatedError,
  TemplateRuntimeFailedError,
  terminalDataPlaneNotReadyError,
  UnavailableError,
  VolumeDetachWaitTimeoutError,
} from "./errors.js";
import {
  largeWriteTarget,
  list as listFs,
  mkdir as mkdirFs,
  parallelReadSizeOk,
  readFileParallel,
  readFileStream,
  remove as removeFs,
  stat as statFs,
  streamWrite,
  uploadDataPlane,
  writeFileParallel,
  writeFileStream,
  type FileInfo,
  type FileUserOptions,
  type ListOptions as FsListOptions,
  type ReadStreamOptions,
  type WriteFileOptions,
  type WriteStreamOptions,
} from "./fs.js";
import { Git } from "./git.js";
import { githubInjectionCredentials } from "./github-token.js";
import {
  InjectionCredentialInput,
  injectionInput,
  injectionMetadata,
  injectionRevision,
  safeInjectionError,
  type InjectionCredentialMetadata,
} from "./injection-credentials.js";
import type { SandboxSession, SessionEgressHttpRule } from "./internal/proto/tenki/sandbox/v1/sandbox_pb.js";
import {
  AttachStorageMountRequestSchema,
  AttachVolumeRequestSchema,
  CreateSessionCredentialRequestSchema,
  CreateSnapshotRequestSchema,
  DataPlaneRouteStatus,
  DetachStorageMountRequestSchema,
  DetachVolumeRequestSchema,
  ExposePortRequestSchema,
  ExtendSessionRequestSchema,
  ForkSessionRequestSchema,
  ForkSessionResponseSchema,
  GetSessionCostRequestSchema,
  GetSessionMetricsRequestSchema,
  GetSessionRequestSchema,
  GetSnapshotRequestSchema,
  GitOperationRequestSchema,
  ListExposedPortsRequestSchema,
  ListStorageMountsRequestSchema,
  PauseSessionRequestSchema,
  SessionNetworkMode as ProtoSessionNetworkMode,
  SessionNetworkRestrictionReason as ProtoSessionNetworkRestrictionReason,
  SessionState as ProtoSessionState,
  WildcardStatus as ProtoWildcardStatus,
  ReadFileRequestSchema,
  RefreshSessionSecretsRequestSchema,
  ResumeSessionRequestSchema,
  SandboxService,
  SandboxSessionDataPlaneService,
  SandboxSessionDataPlaneServiceReadFileRequestSchema,
  SandboxSessionDataPlaneServiceStatRequestSchema,
  SandboxSessionDataPlaneServiceWriteFileRequestSchema,
  SessionEgressHttpRuleSchema,
  StatRequestSchema,
  TemplateRuntimeFailureSchema,
  TerminateSessionRequestSchema,
  UnexposePortRequestSchema,
  UpdateSessionRequestSchema,
  UpdateSSHAuthorizedKeysRequestSchema,
  VolumeMountSchema,
  WaitSessionRequestSchema,
  WriteFileRequestSchema,
} from "./internal/proto/tenki/sandbox/v1/sandbox_pb.js";
import {
  RevokeSessionInjectionCredentialRequestSchema,
  SetSessionInjectionCredentialRequestSchema,
} from "./internal/proto/tenki/sandbox/v1/session_injection_credentials_pb.js";
import { TemplateRuntimeState as ProtoTemplateRuntimeState } from "./internal/proto/tenki/sandbox/v1/template_pb.js";
import type { SessionMetrics } from "./metrics.js";
import { sessionMetricsFromProto } from "./metrics.js";
import type {
  DetachVolumeOptions,
  EgressHttpRule,
  ExecOptions,
  ExposePortOptions,
  ForkOptions,
  Output,
  SecretsRefresh,
  SessionSnapshotOptions,
  UpdateSessionOptions,
  VolumeMountConfig,
} from "./options.js";
import { validateUpdateMaxDurationMs } from "./options.js";
import { normalizeArgv, run, type ProcessRunHandle, type ProcessRunOptions } from "./process.js";
import { sleepReadyBackoff } from "./ready-backoff.js";
import { isRetryableWaitPollError, isRetryableWaitStreamError, WaitStreamEndedError } from "./refused-stream.js";
import type { CommandStatus, ExecResult } from "./result.js";
import { sleep } from "./sleep.js";
import { pollSnapshotReady, snapshotFromProto, type Snapshot } from "./snapshot.js";
import { connectSSH, type SSHConnection, type SSHConnectOptions } from "./ssh.js";
import {
  storageMountFromProto,
  storageMountSpecToProto,
  type StorageMount,
  type StorageMountConfig,
} from "./storage.js";
import { Stream } from "./stream.js";
import { tailnetStatusFromProto, type TailnetStatus } from "./tailnet.js";
import {
  exposeHostPortResilient,
  resilientHostPortTunnel,
  type ResilientHostPortTunnel,
  type ResilientHostPortTunnelOptions,
} from "./tunnel-resilient.js";
import { exposeHostPort, hostPortTunnel, type HostPortTunnel, type HostPortTunnelOptions } from "./tunnel.js";
import { resolveUploadOptions, uploadRequest, type UploadOptions } from "./upload.js";
import { emitWarnings, sandboxWarningsFromProto, type SandboxWarning, type WarningHandler } from "./warning.js";

// Tolerates stale stopped-state reads (read-replica lag) right after resume()
// before waitResumed has observed RESUMING from the server.
const RESUME_REVERT_GRACE_MS = 3_000;
const PAUSE_REVERT_GRACE_MS = 3_000;
// Retries ResumeSession while the paused source is still being torn down.
const RESUME_RETRY_BUDGET_MS = 60_000;
const RESUME_RETRY_INITIAL_BACKOFF_MS = 1_000;
const RESUME_RETRY_MAX_BACKOFF_MS = 5_000;

export type SessionState =
  | "UNSPECIFIED"
  | "CREATING"
  | "RUNNING"
  | "PAUSED"
  | "USER_SHUTDOWN"
  | "PAUSING"
  | "RESUMING"
  | "TERMINATING"
  | "TERMINATED";

export type RuntimeState = "UNSPECIFIED" | "STARTING" | "READY" | "FAILED" | "STOPPED";
/** RESTRICTED limits outbound traffic to the platform's allowlist of developer services. */
export type NetworkMode = "UNSPECIFIED" | "FULL" | "RESTRICTED";
/** NEVER_PURCHASED means the workspace has not purchased credits. */
export type NetworkRestrictionReason = "UNSPECIFIED" | "NEVER_PURCHASED";

/**
 * Readiness of the workspace wildcard domain backing a wildcard-scheme
 * preview URL (the workspace's per-region wildcard certificate). A
 * wildcard-scheme preview URL exists immediately but only starts serving once
 * its workspace domain is READY.
 */
export type WildcardStatus = "UNSPECIFIED" | "PENDING" | "READY" | "FAILED" | "DISABLED";

export interface ExposedPort {
  port: number;
  previewUrl: string;
  expiresAt?: Date;
  previewUrlId?: string;
  slug?: string;
  /** Whether subdomain support is enabled for this exposure. */
  wildcard?: boolean;
  /** Readiness of the wildcard subdomain provisioning; meaningful only when wildcard is true. */
  wildcardStatus?: WildcardStatus;
  /** Actionable reason when wildcardStatus is "FAILED"; empty otherwise. */
  wildcardStatusReason?: string;
}

export interface SessionHandle {
  readonly id: string;
  readonly rpcClient: Client<typeof SandboxService>;
  exec(command: string | string[], options?: ExecOptions): Promise<ExecResult>;
  stream(command: string | string[], options?: ExecOptions): Promise<Stream>;
  gitOperation(operation: string, args: Record<string, string>): Promise<string>;
}

export interface SessionFs {
  readStream(path: string, options?: ReadStreamOptions): Promise<ReadableStream<Uint8Array>>;
  writeStream(path: string, data: ReadableStream<Uint8Array>, options?: WriteStreamOptions): Promise<void>;
  stat(path: string, options?: FileUserOptions): Promise<FileInfo>;
  mkdir(path: string, options?: FileUserOptions): Promise<void>;
  remove(path: string, options?: FileUserOptions): Promise<void>;
  list(path: string, options?: FsListOptions): Promise<FileInfo[]>;
}

/** Empty allowlists follow the session's tailnet policy when attached; otherwise they are unrestricted. */
export interface SessionEgressPolicy {
  allowDomains: string[];
  allowCidrs: string[];
  interceptHttps: boolean;
  allowedPorts: number[];
  publicEgress?: { tcpPorts: number[]; udpPorts: number[] };
  httpRules: EgressHttpRule[];
  /** Named workspace egress policies pinned at create; the other fields hold their merged expansion. */
  policyNames: string[];
}

function egressFromProto(proto: SandboxSession): SessionEgressPolicy {
  return egressPolicyFromProto(proto.egress, proto.egressPolicies);
}

export function egressPolicyFromProto(
  egress: SandboxSession["egress"],
  policyNames: readonly string[] = [],
): SessionEgressPolicy {
  return {
    allowDomains: [...(egress?.allowDomains ?? [])],
    allowCidrs: [...(egress?.allowCidrs ?? [])],
    interceptHttps: egress?.interceptHttps ?? false,
    allowedPorts: [...(egress?.allowedPorts ?? [])],
    publicEgress: egress?.publicEgress
      ? { tcpPorts: [...egress.publicEgress.tcpPorts], udpPorts: [...egress.publicEgress.udpPorts] }
      : undefined,
    httpRules: (egress?.httpRules ?? []).map(egressHttpRuleFromProto),
    policyNames: [...policyNames],
  };
}

function egressHttpRuleFromProto(rule: SessionEgressHttpRule): EgressHttpRule {
  const result: EgressHttpRule = { domains: [...rule.domains], methods: [...rule.methods] };
  if (rule.path.case === "exact") result.pathExact = rule.path.value;
  if (rule.path.case === "prefix") result.pathPrefix = rule.path.value;
  if (rule.path.case === "regex") result.pathRegex = rule.path.value;
  return result;
}

export function egressHttpRuleToProto(rule: EgressHttpRule): SessionEgressHttpRule {
  const paths = [rule.pathExact, rule.pathPrefix, rule.pathRegex].filter(Boolean);
  if (paths.length > 1) {
    throw new Error("An egress HTTP rule may set only one of pathExact, pathPrefix, pathRegex");
  }
  let path: SessionEgressHttpRule["path"] = { case: undefined };
  if (rule.pathExact) path = { case: "exact", value: rule.pathExact };
  if (rule.pathPrefix) path = { case: "prefix", value: rule.pathPrefix };
  if (rule.pathRegex) path = { case: "regex", value: rule.pathRegex };
  return create(SessionEgressHttpRuleSchema, { domains: [...rule.domains], methods: [...(rule.methods ?? [])], path });
}

// The data plane refuses unary ReadFile/WriteFile above this, so larger content goes over the stream RPCs.
const MAX_UNARY_FILE_BYTES = 32 * 1024 * 1024;

export { largeWriteTarget } from "./fs.js";

type GuestOperation = {
  kind: "file" | "run";
  user?: string;
  signal?: AbortSignal;
};

export class Session implements SessionHandle, AsyncDisposable {
  readonly id: string;
  readonly rpcClient: Client<typeof SandboxService>;
  readonly git: Git;
  readonly fs: SessionFs;

  name: string;
  state: SessionState;
  ownerType: string;
  ownerId: string;
  workspaceId: string;
  inboundEnabled: boolean;
  outboundEnabled: boolean;
  cpuCores: number;
  memoryMb: number;
  diskSizeGb: number;
  timeoutAt: Date;
  idleTimeoutMinutes?: number;
  lastActivityAt?: Date;
  pausedAt?: Date;
  pauseSnapshotId?: string;
  pauseRetentionMs?: number;
  pauseExpiresAt?: Date;
  metadata: Record<string, string>;
  tags: string[];
  egress: SessionEgressPolicy;
  volumeMounts: VolumeMountConfig[];
  pauseSnapshot?: Snapshot;
  lastResumeError?: string;
  terminalError?: string;
  runtimeState: RuntimeState;
  guestControlDenied: boolean;
  zeroDataRetention: boolean;
  /** Base image the rootfs descends from, such as "sandbox" or "sandbox-v2". */
  baseImageId: string;
  private runtimeSecretsPresent: boolean;
  get hasRuntimeSecrets(): boolean {
    return this.runtimeSecretsPresent;
  }
  runtimeError?: string;
  sticky: boolean;
  public readonly sourceRegistryImageId?: string;
  public readonly sourceSnapshotId?: string;
  public readonly sourceRegistryWorkspaceId?: string;
  public readonly sourceRegistryRef?: string;
  public readonly sourceTemplateId?: string;
  public readonly warnings: SandboxWarning[];
  tailnetStatus?: TailnetStatus;
  networkMode: NetworkMode;
  /** UNSPECIFIED unless networkMode is RESTRICTED. */
  networkRestrictionReason: NetworkRestrictionReason;

  #authToken: string;
  private gatewayAddress: string;
  private sshOptions?: SSHConnectOptions;
  private dataPlaneEndpoint = "";
  private dataPlaneWarmStarted = false;
  private dataPlaneCredential?: DataPlaneCredentialManager;
  // The current credential's word that the session's host honours a named exec user.
  private runAsUserSupported = false;
  private fileUserSupported = false;
  private dataPlaneClient?: Client<typeof SandboxSessionDataPlaneService>;
  private dataPlaneLaneClients: Client<typeof SandboxSessionDataPlaneService>[] = [];
  // Set once this sandbox has refused a parallel write, so later large writes go straight to one stream.
  private parallelWritesUnavailable = false;
  private dataPlaneVerifiedClient?: Client<typeof SandboxSessionDataPlaneService>;
  private dataPlaneEndpointFromHint = false;
  private readonly dataPlaneEndpointHints = new DataPlaneEndpointHints();
  // Set by close(). A renewal or data-plane response that lands afterwards
  // must not re-arm the session: without it a response in flight across close
  // revives both the renewal loop and a pooled transport for a session that is
  // already terminated.
  private dataPlaneClosed = false;
  private operationCredential?: {
    result: Promise<boolean>;
    callers: (AbortSignal | undefined)[];
    refreshed: boolean;
  };
  private dataPlaneGeneration = 0;
  private credentialRequest = 0;
  private appliedCredentialRequest = 0;
  // closeDone short-circuits every close() after the first that succeeds;
  // closing joins callers onto the one in flight. A failed close stays
  // retryable.
  private closeDone = false;
  private released = false;
  private closing?: Promise<void>;

  constructor(
    rpcClient: Client<typeof SandboxService>,
    proto: SandboxSession,
    authToken: string,
    gatewayAddress: string,
    sshOptions?: SSHConnectOptions,
    private readonly dataPlaneReadyTimeoutMs = 60_000,
    dataPlane?: DataPlaneConfig,
    warnings: SandboxWarning[] = [],
    private readonly warningHandler?: WarningHandler,
    readonly uploadOptions: UploadOptions = resolveUploadOptions(),
    private readonly autoResume = true,
  ) {
    this.rpcClient = rpcClient;
    this.#authToken = authToken;
    this.gatewayAddress = gatewayAddress;
    this.sshOptions = sshOptions;
    this.id = proto.id;
    this.applyDataPlaneResponse(dataPlane?.endpoint, dataPlane?.credential, dataPlane?.routeStatus);

    this.name = proto.name;
    this.state = sessionStateFromProto(proto.state);
    this.ownerType = proto.ownerType;
    this.ownerId = proto.ownerId;
    this.workspaceId = proto.workspaceId;
    this.inboundEnabled = proto.inboundEnabled;
    this.outboundEnabled = proto.outboundEnabled;
    this.cpuCores = proto.cpuCores;
    this.memoryMb = proto.memoryMb;
    this.diskSizeGb = proto.diskSizeGb;
    this.timeoutAt = proto.timeoutAt ? timestampDate(proto.timeoutAt) : new Date(0);
    this.idleTimeoutMinutes = proto.idleTimeoutMinutes;
    this.lastActivityAt = proto.lastActivityAt ? timestampDate(proto.lastActivityAt) : undefined;
    this.pausedAt = proto.pausedAt ? timestampDate(proto.pausedAt) : undefined;
    this.pauseSnapshotId = proto.pauseSnapshotId;
    this.pauseRetentionMs = proto.pauseRetention
      ? Number(proto.pauseRetention.seconds) * 1000 + Math.floor(proto.pauseRetention.nanos / 1_000_000)
      : undefined;
    this.pauseExpiresAt = proto.pauseExpiresAt ? timestampDate(proto.pauseExpiresAt) : undefined;
    this.metadata = { ...proto.metadata };
    this.tags = [...(proto.tags ?? [])];
    this.egress = egressFromProto(proto);
    this.pauseSnapshot = proto.pauseSnapshot ? snapshotFromProto(proto.pauseSnapshot) : undefined;
    this.volumeMounts = (proto.volumeAttachments ?? []).map((a) => ({
      volumeId: a.volumeId,
      mountPath: a.mountPath,
      readOnly: a.readonly,
      state: a.state,
    }));
    this.lastResumeError = proto.lastResumeError || undefined;
    this.terminalError = proto.terminalError || undefined;
    this.runtimeState = templateRuntimeStateFromProto(proto.runtimeState);
    this.guestControlDenied = proto.guestControlDenied ?? false;
    this.zeroDataRetention = proto.zeroDataRetention ?? false;
    this.baseImageId = proto.baseImageId ?? "";
    this.runtimeSecretsPresent = proto.hasRuntimeSecrets;
    this.runtimeError = proto.runtimeError || undefined;
    this.sticky = proto.sticky;
    this.sourceRegistryImageId = proto.sourceRegistryImageId || undefined;
    this.sourceSnapshotId = proto.sourceSnapshotId || undefined;
    this.sourceRegistryWorkspaceId = proto.sourceRegistryWorkspaceId || undefined;
    this.sourceRegistryRef = proto.sourceRegistryRef || undefined;
    this.sourceTemplateId = proto.sourceTemplateId || undefined;
    this.warnings = [...warnings];
    this.tailnetStatus = tailnetStatusFromProto(proto.tailnetStatus);
    this.networkMode = networkModeFromProto(proto.networkMode);
    this.networkRestrictionReason = networkRestrictionReasonFromProto(proto.networkRestrictionReason);

    this.git = new Git(this);
    this.fs = {
      readStream: (path, options) => readFileStream(this, path, options),
      writeStream: (path, data, options) => writeFileStream(this, path, data, options),
      stat: (path, options) => statFs(this, path, options),
      mkdir: (path, options) => mkdirFs(this, path, options),
      remove: (path, options) => removeFs(this, path, options),
      list: (path, options) => listFs(this, path, options),
    };
  }

  // Allowlist so JSON logging never serializes transport state or credentials.
  toJSON(): Record<string, unknown> {
    return {
      id: this.id,
      name: this.name,
      state: this.state,
      ownerType: this.ownerType,
      ownerId: this.ownerId,
      workspaceId: this.workspaceId,
      inboundEnabled: this.inboundEnabled,
      outboundEnabled: this.outboundEnabled,
      cpuCores: this.cpuCores,
      memoryMb: this.memoryMb,
      diskSizeGb: this.diskSizeGb,
      timeoutAt: this.timeoutAt,
      idleTimeoutMinutes: this.idleTimeoutMinutes,
      lastActivityAt: this.lastActivityAt,
      pausedAt: this.pausedAt,
      pauseSnapshotId: this.pauseSnapshotId,
      pauseRetentionMs: this.pauseRetentionMs,
      pauseExpiresAt: this.pauseExpiresAt,
      metadata: this.metadata,
      tags: this.tags,
      egress: this.egress,
      volumeMounts: this.volumeMounts,
      pauseSnapshot: this.pauseSnapshot,
      lastResumeError: this.lastResumeError,
      terminalError: this.terminalError,
      runtimeState: this.runtimeState,
      guestControlDenied: this.guestControlDenied,
      zeroDataRetention: this.zeroDataRetention,
      baseImageId: this.baseImageId,
      hasRuntimeSecrets: this.hasRuntimeSecrets,
      runtimeError: this.runtimeError,
      sticky: this.sticky,
      sourceRegistryImageId: this.sourceRegistryImageId,
      sourceSnapshotId: this.sourceSnapshotId,
      sourceRegistryWorkspaceId: this.sourceRegistryWorkspaceId,
      sourceRegistryRef: this.sourceRegistryRef,
      sourceTemplateId: this.sourceTemplateId,
      warnings: this.warnings,
      tailnetStatus: this.tailnetStatus,
      networkMode: this.networkMode,
      networkRestrictionReason: this.networkRestrictionReason,
    };
  }

  dataPlaneRPC(): Client<typeof SandboxSessionDataPlaneService> | undefined {
    return this.dataPlaneClient;
  }

  dataPlaneReadyBudgetMs(): number {
    return this.dataPlaneReadyTimeoutMs;
  }

  dataPlaneProvisioningPending(client: Client<typeof SandboxSessionDataPlaneService>): boolean {
    return this.dataPlaneClient === client && this.dataPlaneVerifiedClient !== client;
  }

  markDataPlaneServing(client: Client<typeof SandboxSessionDataPlaneService>): void {
    if (this.dataPlaneClient === client) this.dataPlaneVerifiedClient = client;
  }

  dataPlaneUsingEndpointHint(client: Client<typeof SandboxSessionDataPlaneService>): boolean {
    return this.dataPlaneClient === client && this.dataPlaneEndpointFromHint;
  }

  async refreshHintedDataPlane(client: Client<typeof SandboxSessionDataPlaneService>): Promise<boolean> {
    if (!this.dataPlaneUsingEndpointHint(client)) return false;
    return this.renewDataPlaneCredential();
  }

  // Bootstrap the data-plane client via CreateSessionCredential if not resolved yet.
  async ensureDataPlane(
    verifyServing = true,
    operation?: GuestOperation,
  ): Promise<Client<typeof SandboxSessionDataPlaneService> | undefined> {
    if (this.dataPlaneClosed) throw new Error("sandbox: session handle closed or released");
    // A named operation may already be checking whether this cached host is still current.
    if (operation && this.operationCredential) await this.acquireCredential(operation);
    if (!this.dataPlaneClient && this.dataPlaneCredential?.current()) {
      const hintedEndpoint = operation
        ? this.dataPlaneEndpointHints.current()
        : await this.dataPlaneEndpointHints.resolve(async () => {
            await this.renewDataPlaneCredential();
            return this.dataPlaneEndpoint;
          });
      if (!this.dataPlaneClient && hintedEndpoint) {
        this.configureDataPlane({ endpoint: hintedEndpoint }, true);
      }
    }
    if (!this.dataPlaneClient) await this.acquireCredential(operation);
    // The session moved to another host, or background renewal could not run before the credential expired.
    if (
      this.dataPlaneClient &&
      this.dataPlaneCredential &&
      (!this.dataPlaneCredential.currentFor(this.dataPlaneEndpoint).bound || this.dataPlaneCredential.expired())
    ) {
      await this.acquireCredential(operation);
    }
    // A reset during the probe can bind another host, which needs its own.
    while (verifyServing && this.dataPlaneClient && this.dataPlaneClient !== this.dataPlaneVerifiedClient)
      await this.ensureDataPlaneServing(this.dataPlaneClient, operation?.signal);
    return this.dataPlaneClient;
  }

  async requireDataPlane(
    verifyServing = true,
    operation?: GuestOperation,
  ): Promise<Client<typeof SandboxSessionDataPlaneService>> {
    if (operation?.user) {
      if (operation.kind === "run") await this.requireRunAsUser(operation.signal);
      else await this.requireFileUser(operation.user);
    }
    const dataPlane = await this.ensureDataPlane(verifyServing, operation);
    // A wake or host move can replace the credential that passed the initial check.
    if (operation?.user) this.checkHostSupport(operation.kind);
    if (!dataPlane) throw new Error("sandbox: data-plane endpoint unavailable");
    return dataPlane;
  }

  // The shared data-plane client followed by up to count-1 clients on their own connections to the same host.
  async requireDataPlaneLanes(count: number): Promise<Client<typeof SandboxSessionDataPlaneService>[]> {
    const primary = await this.requireDataPlane(true, { kind: "file" });
    const credential = this.dataPlaneCredential;
    // A close or endpoint reset during the await would leave new lanes that nothing releases.
    if (this.dataPlaneClosed || this.dataPlaneClient !== primary || !credential || !this.dataPlaneEndpoint) {
      return [primary];
    }
    while (this.dataPlaneLaneClients.length < count - 1) {
      const lane = this.dataPlaneLaneClients.length + 1;
      this.dataPlaneLaneClients.push(createDataPlaneClient(this.dataPlaneEndpoint, credential, this.id, lane));
    }
    return [primary, ...this.dataPlaneLaneClients.slice(0, count - 1)];
  }

  private closeDataPlaneLanes(): void {
    for (const client of this.dataPlaneLaneClients) closeDataPlaneConnection(client);
    this.dataPlaneLaneClients = [];
  }

  // Probe the edge until it stops returning the transient cold-start 404 (Edge applies the route async).
  private async ensureDataPlaneServing(
    client: Client<typeof SandboxSessionDataPlaneService>,
    signal?: AbortSignal,
  ): Promise<void> {
    let lastErr: unknown;
    const deadline = Date.now() + this.dataPlaneReadyTimeoutMs;
    for (let attempt = 0; Date.now() < deadline; attempt++) {
      signal?.throwIfAborted();
      if (this.dataPlaneClient !== client) return;
      try {
        await client.stat(
          create(SandboxSessionDataPlaneServiceStatRequestSchema, {
            request: create(StatRequestSchema, { sessionId: this.id, path: "/home/tenki" }),
          }),
          { signal },
        );
      } catch (err) {
        // An application error also proves the route serves.
        if (isDataPlaneEdgeNotReady(err)) {
          lastErr = err;
          await sleepReadyBackoff(attempt, deadline, signal);
          continue;
        }
      }
      signal?.throwIfAborted();
      this.markDataPlaneServing(client);
      return;
    }
    throw dataPlaneNotReadyError(lastErr);
  }

  async reauthOnUnauthenticated(err: unknown): Promise<boolean> {
    if (!(err instanceof ConnectError) || err.code !== Code.Unauthenticated) return false;
    try {
      return await this.renewDataPlaneCredential();
    } catch {
      return false;
    }
  }

  private configureDataPlane(dataPlane?: DataPlaneConfig, endpointFromHint = false): void {
    if (dataPlane?.credential) {
      this.runAsUserSupported = dataPlane.credential.runAsUserSupported;
      this.fileUserSupported = dataPlane.credential.fileUserSupported;
    }
    const endpoint = dataPlane?.endpoint?.trim();
    if (!endpoint) return;
    // A terminated session must not acquire a transport or a renewal loop,
    // however late the response that got here.
    if (this.dataPlaneClosed) return;
    if (endpoint === this.dataPlaneEndpoint && this.dataPlaneCredential) {
      this.dataPlaneCredential.set(dataPlane?.credential, endpoint);
      this.dataPlaneEndpointFromHint = endpointFromHint;
      return;
    }
    closeDataPlaneConnection(this.dataPlaneClient);
    this.closeDataPlaneLanes();
    this.dataPlaneEndpoint = endpoint;
    if (!this.dataPlaneCredential) {
      this.dataPlaneCredential = new DataPlaneCredentialManager(this, dataPlane?.credential, endpoint);
    } else {
      this.dataPlaneCredential.set(dataPlane?.credential, endpoint);
      // A credential the engine handed back before the endpoint was known is
      // unbound; this endpoint adopts it. One already bound to another node is
      // left alone, and the interceptor refuses to attach it here.
      this.dataPlaneCredential.adoptEndpoint(endpoint);
    }
    this.dataPlaneClient = createDataPlaneClient(endpoint, this.dataPlaneCredential, this.id, 0);
    this.dataPlaneEndpointFromHint = endpointFromHint;
  }

  private resetDataPlane(): void {
    this.dataPlaneGeneration++;
    this.fileUserSupported = false;
    this.runAsUserSupported = false;
    this.dataPlaneCredential?.stop();
    closeDataPlaneConnection(this.dataPlaneClient);
    this.closeDataPlaneLanes();
    this.dataPlaneEndpointHints.clear();
    this.dataPlaneEndpoint = "";
    this.dataPlaneCredential = undefined;
    this.dataPlaneClient = undefined;
    this.dataPlaneVerifiedClient = undefined;
    this.dataPlaneEndpointFromHint = false;
    this.dataPlaneWarmStarted = false;
  }

  private applyDataPlaneResponse(
    endpoint?: string,
    credential?: DataPlaneConfig["credential"],
    routeStatus?: DataPlaneRouteStatus,
  ): void {
    if (routeStatus === DataPlaneRouteStatus.FAILED) return;
    if (this.dataPlaneClosed) return;
    const resolved = endpoint?.trim();
    if (credential) {
      this.runAsUserSupported = credential.runAsUserSupported;
      this.fileUserSupported = credential.fileUserSupported;
      // A credential that arrives without an endpoint belongs to the endpoint
      // already in force; one that arrives with an endpoint is bound to it by
      // configureDataPlane below.
      const boundTo = resolved || this.dataPlaneEndpoint;
      if (!this.dataPlaneCredential) {
        this.dataPlaneCredential = new DataPlaneCredentialManager(this, credential, boundTo);
      } else {
        this.dataPlaneCredential.set(credential, boundTo);
      }
    }
    if (resolved) {
      this.dataPlaneEndpointHints.remember(resolved);
      this.configureDataPlane({ endpoint: resolved, credential });
    }
    this.startDataPlaneWarm();
    if (routeStatus === DataPlaneRouteStatus.VERIFIED && this.dataPlaneClient) {
      this.dataPlaneVerifiedClient = this.dataPlaneClient;
    }
  }

  // Open the connection once an endpoint is known so the first call skips the handshake.
  private startDataPlaneWarm(): void {
    if (this.dataPlaneWarmStarted || !this.dataPlaneClient) return;
    this.dataPlaneWarmStarted = true;
    void warmDataPlaneConnection(this.dataPlaneClient).catch(() => {});
  }

  /**
   * Refuses a named exec user before anything runs when the session's host would ignore it and run the command as
   * the session user. A credential minted before the session was placed says no, so it renews once before refusing.
   */
  async requireRunAsUser(signal?: AbortSignal): Promise<void> {
    await this.requireHostSupport({ kind: "run", signal });
  }

  /** Refuses a file call that names a user when the session's host would act on it as the session user. */
  async requireFileUser(user: string | undefined): Promise<void> {
    if (!user) return;
    await this.requireHostSupport({ kind: "file" });
  }

  private async requireHostSupport(operation: GuestOperation): Promise<void> {
    // A plain bootstrap can return a pre-placement grant. A resume already mints a fresh one.
    for (let pending = this.operationCredential; pending; pending = this.operationCredential) {
      if (this.dataPlaneClosed) break;
      await this.acquireCredential(operation);
      if (pending.refreshed) return this.checkHostSupport(operation.kind);
    }
    if (this.dataPlaneClosed) throw new Error("sandbox: session handle closed or released");
    if (operation.kind === "file" ? this.fileUserSupported : this.runAsUserSupported) return;
    await this.acquireCredential(operation, true);
    this.checkHostSupport(operation.kind);
  }

  private checkHostSupport(kind: GuestOperation["kind"]): void {
    if (this.dataPlaneClosed) throw new Error("sandbox: session handle closed or released");
    if (kind === "file" && !this.fileUserSupported) throw new CapabilityUnavailableError(kind, FILE_USER_UNSUPPORTED);
    if (kind === "run" && !this.runAsUserSupported) throw new CapabilityUnavailableError(kind, RUN_AS_USER_UNSUPPORTED);
  }

  // Share the entire lookup so a late PAUSED response cannot start a second resume.
  private acquireCredential(operation?: GuestOperation, refreshed = false): Promise<boolean> {
    if (!operation) return this.renewDataPlaneCredential();
    operation.signal?.throwIfAborted();
    if (this.operationCredential) {
      this.operationCredential.callers.push(operation.signal);
      return this.operationCredential.result;
    }
    const callers = [operation.signal];
    const result = this.renewDataPlaneCredential(true, callers)
      .catch(async (err) => {
        if (!this.autoResume || !isPausedSessionStateError(err)) throw err;
        await this.resumeWithAsync(false, callers);
        pending.refreshed = true;
        return this.renewDataPlaneCredential(true, callers);
      })
      .finally(() => {
        this.operationCredential = undefined;
      });
    const pending = { result, callers, refreshed };
    this.operationCredential = pending;
    return result;
  }

  async renewDataPlaneCredential(foreground = false, callers?: (AbortSignal | undefined)[]): Promise<boolean> {
    if (this.dataPlaneClosed) return false;
    const initialGeneration = this.dataPlaneGeneration;
    const deadline = Date.now() + this.dataPlaneReadyTimeoutMs;
    let lastErr: unknown;
    for (let attempt = 0; !this.dataPlaneClosed && Date.now() < deadline; attempt++) {
      throwIfAllAborted(callers);
      // A refresh can invalidate a lookup. Only a pending operation still needs a credential.
      const generation = this.dataPlaneGeneration;
      if (!foreground && generation !== initialGeneration) return false;
      const request = ++this.credentialRequest;
      try {
        const resp = await this.rpcClient.createSessionCredential(
          create(CreateSessionCredentialRequestSchema, { sessionId: this.id }),
        );
        if (this.dataPlaneClosed) return false;
        if (generation !== this.dataPlaneGeneration) continue;
        if (request < this.appliedCredentialRequest) return true;
        if (resp.routeStatus === DataPlaneRouteStatus.FAILED) throw terminalDataPlaneNotReadyError();
        if (resp.routeStatus === DataPlaneRouteStatus.NOT_READY && !resp.dataPlaneEndpoint?.trim()) {
          lastErr = dataPlaneNotReadyError(undefined);
          await sleepReadyBackoff(attempt, deadline);
          continue;
        }
        this.applyDataPlaneResponse(resp.dataPlaneEndpoint, resp.credential, resp.routeStatus);
        this.appliedCredentialRequest = request;
        return true;
      } catch (err) {
        if (this.dataPlaneClosed) return false;
        if (generation !== this.dataPlaneGeneration) continue;
        if (request < this.appliedCredentialRequest) return true;
        const mapped = mapError(err);
        if (isPausedSessionStateError(mapped)) {
          // Even with no host bound yet, an earlier lookup may still return the one this pause retired.
          this.resetDataPlane();
          throw mapped;
        }
        if (isStoppedSessionStateError(mapped)) throw mapped;
        if (mapped instanceof DataPlaneNotReadyError || mapped instanceof InvalidStateError) {
          if (mapped instanceof DataPlaneNotReadyError && mapped.terminal) throw mapped;
          lastErr = mapped;
          await sleepReadyBackoff(attempt, deadline);
          continue;
        }
        throw mapped;
      }
    }
    if (this.dataPlaneClosed) return false;
    throw dataPlaneNotReadyError(lastErr);
  }

  // A PAUSED response that crossed a reset may predate a resume, so re-read instead of committing it.
  private async applyUpdate(proto: SandboxSession, generation: number): Promise<void> {
    if (proto.state === ProtoSessionState.PAUSED && generation !== this.dataPlaneGeneration) {
      // The write already landed, so a failed read must not make the caller repeat it.
      await this.refetch().catch(() => {});
      return;
    }
    this.applyProto(proto);
  }

  private applyProto(proto: SandboxSession): void {
    if (proto.state === ProtoSessionState.PAUSED) this.resetDataPlane();
    this.name = proto.name;
    this.state = sessionStateFromProto(proto.state);
    this.ownerType = proto.ownerType;
    this.ownerId = proto.ownerId;
    this.workspaceId = proto.workspaceId;
    this.inboundEnabled = proto.inboundEnabled;
    this.outboundEnabled = proto.outboundEnabled;
    this.cpuCores = proto.cpuCores;
    this.memoryMb = proto.memoryMb;
    this.diskSizeGb = proto.diskSizeGb;
    this.timeoutAt = proto.timeoutAt ? timestampDate(proto.timeoutAt) : new Date(0);
    this.idleTimeoutMinutes = proto.idleTimeoutMinutes;
    this.lastActivityAt = proto.lastActivityAt ? timestampDate(proto.lastActivityAt) : undefined;
    this.pausedAt = proto.pausedAt ? timestampDate(proto.pausedAt) : undefined;
    this.pauseSnapshotId = proto.pauseSnapshotId;
    this.pauseRetentionMs = proto.pauseRetention
      ? Number(proto.pauseRetention.seconds) * 1000 + Math.floor(proto.pauseRetention.nanos / 1_000_000)
      : undefined;
    this.pauseExpiresAt = proto.pauseExpiresAt ? timestampDate(proto.pauseExpiresAt) : undefined;
    this.metadata = { ...proto.metadata };
    this.tags = [...(proto.tags ?? [])];
    this.egress = egressFromProto(proto);
    this.pauseSnapshot = proto.pauseSnapshot ? snapshotFromProto(proto.pauseSnapshot) : undefined;
    this.volumeMounts = (proto.volumeAttachments ?? []).map((a) => ({
      volumeId: a.volumeId,
      mountPath: a.mountPath,
      readOnly: a.readonly,
      state: a.state,
    }));
    this.lastResumeError = proto.lastResumeError || undefined;
    this.terminalError = proto.terminalError || undefined;
    this.runtimeState = templateRuntimeStateFromProto(proto.runtimeState);
    this.guestControlDenied = proto.guestControlDenied ?? false;
    this.zeroDataRetention = proto.zeroDataRetention ?? false;
    this.baseImageId = proto.baseImageId ?? "";
    this.runtimeSecretsPresent = proto.hasRuntimeSecrets;
    this.runtimeError = proto.runtimeError || undefined;
    this.sticky = proto.sticky;
    this.tailnetStatus = tailnetStatusFromProto(proto.tailnetStatus);
    this.networkMode = networkModeFromProto(proto.networkMode);
    this.networkRestrictionReason = networkRestrictionReasonFromProto(proto.networkRestrictionReason);
  }

  async exec(command: string | string[], options?: ExecOptions): Promise<ExecResult> {
    const maxOutputBytes = maxOutputBytesFrom(options);
    const argv = normalizeArgv(command, options?.args);
    const proc = run(this, argv, {
      cwd: options?.cwd,
      env: options?.env,
      withSecrets: options?.withSecrets,
      user: options?.user,
      privileged: options?.privileged,
      stdin: undefined,
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
      // A capped exec keeps its own bounded copy, so the run must not retain every chunk.
      streamOnly: maxOutputBytes > 0,
    });
    void proc.stdin.close().catch(() => {});
    const stdoutChunks: Uint8Array[] = [];
    const stderrChunks: Uint8Array[] = [];
    const outputs: Output[] = [];

    const [stdoutTruncated, stderrTruncated] = await Promise.all([
      collectReadableOutputs(proc.stdout, false, stdoutChunks, outputs, maxOutputBytes, options?.onOutput),
      collectReadableOutputs(proc.stderr, true, stderrChunks, outputs, maxOutputBytes, options?.onOutput),
    ]);
    const result = await proc;
    return {
      sessionId: this.id,
      command: argv[0],
      args: argv.slice(1),
      status: commandStatusFromResult(result),
      exitCode: result.exitCode,
      durationMs: result.durationMs ?? 0,
      reason: result.reason,
      disk: result.disk,
      outputs,
      stdout: concatUint8Arrays(stdoutChunks),
      stderr: concatUint8Arrays(stderrChunks),
      stdoutTruncated,
      stderrTruncated,
    };
  }

  async stream(command: string | string[], options?: ExecOptions): Promise<Stream> {
    if (options?.onOutput) {
      throw new Error("Session.stream does not support onOutput; consume chunks with stream.next() instead");
    }
    const maxOutputBytes = maxOutputBytesFrom(options);
    const argv = normalizeArgv(command, options?.args);
    const proc = run(this, argv, {
      cwd: options?.cwd,
      env: options?.env,
      withSecrets: options?.withSecrets,
      user: options?.user,
      privileged: options?.privileged,
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
      // The stream keeps its own capped copy for the result, so the run must not retain every chunk.
      streamOnly: true,
    });
    await proc.pid;
    void proc.stdin.close().catch(() => {});
    return streamFromRunHandle(this.id, argv[0], argv.slice(1), proc, maxOutputBytes);
  }

  dial(unixSocketPath: string, options?: DialOptions): Promise<DialStream> {
    return dial(this, unixSocketPath, options);
  }

  run(argv: string[], options?: ProcessRunOptions): ProcessRunHandle {
    return run(this, argv, options);
  }

  readFileStream(path: string, options?: ReadStreamOptions): Promise<ReadableStream<Uint8Array>> {
    return readFileStream(this, path, options);
  }

  writeFileStream(path: string, data: ReadableStream<Uint8Array>, options?: WriteStreamOptions): Promise<void> {
    return writeFileStream(this, path, data, options);
  }

  stat(path: string, options?: FileUserOptions): Promise<FileInfo> {
    return statFs(this, path, options);
  }

  mkdir(path: string, options?: FileUserOptions): Promise<void> {
    return mkdirFs(this, path, options);
  }

  remove(path: string, options?: FileUserOptions): Promise<void> {
    return removeFs(this, path, options);
  }

  list(path: string, options?: FsListOptions): Promise<FileInfo[]> {
    return listFs(this, path, options);
  }

  hostPortTunnel(host: string, port: number, options?: HostPortTunnelOptions): Promise<HostPortTunnel> {
    return hostPortTunnel(this, host, port, options);
  }

  resilientHostPortTunnel(
    host: string,
    port: number,
    options?: ResilientHostPortTunnelOptions,
  ): Promise<ResilientHostPortTunnel> {
    return resilientHostPortTunnel(this, host, port, options);
  }

  exposeHostPort(hostAddr: string, options?: HostPortTunnelOptions): Promise<HostPortTunnel> {
    return exposeHostPort(this, hostAddr, options);
  }

  exposeHostPortResilient(
    hostAddr: string,
    options?: ResilientHostPortTunnelOptions,
  ): Promise<ResilientHostPortTunnel> {
    return exposeHostPortResilient(this, hostAddr, options);
  }

  /** `user` names the guest account the write acts as, such as "root"; omitted uses the session's default user. */
  async writeFile(path: string, data: Uint8Array | string, options?: WriteFileOptions): Promise<void> {
    const content = typeof data === "string" ? new TextEncoder().encode(data) : data;
    const user = options?.user ?? "";
    const caller = options?.signal;
    caller?.throwIfAborted();
    if (content.byteLength > MAX_UNARY_FILE_BYTES) {
      const { mode, parallel, resumable } = await largeWriteTarget(this, path, user, caller);
      if (!user && (resumable || (parallel && !this.parallelWritesUnavailable))) {
        const outcome = await writeFileParallel(this, path, content, mode, resumable, caller);
        if (outcome === "written") return;
        if (outcome === "unsupported") this.parallelWritesUnavailable = true;
      }
      const client = await uploadDataPlane(this, user, caller);
      await streamWrite(client, this, path, content, { mode, user, signal: caller });
      return;
    }
    const request = create(WriteFileRequestSchema, { sessionId: this.id, path, content, user });
    const dataPlane = await uploadDataPlane(this, user, caller);
    const resp = await uploadRequest(this, caller, (signal, progress) => {
      progress(content.byteLength);
      return dataPlane.writeFile(create(SandboxSessionDataPlaneServiceWriteFileRequestSchema, { request }), { signal });
    });
    ensureFullWrite(path, BigInt(content.byteLength), resp.response?.sizeBytes);
  }

  /** `user` names the guest account the read acts as, such as "root"; omitted uses the session's default user. */
  async readFile(path: string, options?: FileUserOptions): Promise<Uint8Array> {
    const user = options?.user ?? "";
    try {
      const request = create(ReadFileRequestSchema, { sessionId: this.id, path, user });
      const dataPlane = await this.requireDataPlane(true, { kind: "file", user });
      const resp = (await dataPlane.readFile(create(SandboxSessionDataPlaneServiceReadFileRequestSchema, { request })))
        .response!;
      return new Uint8Array(resp.content);
    } catch (err) {
      const mapped = mapError(err);
      if (!(mapped instanceof FileTooLargeError)) throw mapped;
      const size = Number(mapped.sizeBytes);
      if (parallelReadSizeOk(size) && !user) {
        const content = await readFileParallel(this, path, size);
        if (content) return content;
      }
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = (await readFileStream(this, path, { user })).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
    const content = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      content.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return content;
  }

  async waitReady(timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    const timeout = timeoutMs ?? 180_000;
    const deadline = Date.now() + timeout;
    try {
      await this.waitReadyStream(timeout, signal);
      return;
    } catch (err) {
      if (signal?.aborted) throw mapError(signal.reason);
      if (!isRetryableWaitStreamError(err) || Date.now() >= deadline) throw mapError(err);
    }
    await this.waitReadyPoll(Math.max(0, deadline - Date.now()), signal);
  }

  private async waitReadyStream(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const generation = this.dataPlaneGeneration;
    // WaitSession ends at readiness or termination; consume its trailers to release the RPC deadline.
    for await (const resp of this.rpcClient.waitSession(create(WaitSessionRequestSchema, { sessionId: this.id }), {
      timeoutMs,
      signal,
    })) {
      signal?.throwIfAborted();
      if (generation !== this.dataPlaneGeneration) throw new WaitStreamEndedError("session changed while waiting");
      if (resp.session) this.applyProto(resp.session);
      if (this.state === "PAUSED") throw new WaitStreamEndedError("session paused while waiting");
      this.applyDataPlaneResponse(resp.dataPlaneEndpoint, resp.credential, resp.routeStatus);
      // WaitSession closes after its final state; consume EOF to release the RPC deadline.
    }
    if (isReady(this.state)) return;
    if (isTerminal(this.state)) {
      throw this.terminalStateError();
    }
    throw new WaitStreamEndedError(`readiness stream ended before session ${this.id} became ready`);
  }

  private async waitReadyPoll(timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + (timeoutMs ?? 180_000);
    let attempt = 0;
    let lastErr: unknown;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw mapError(signal.reason);
      let polled = false;
      try {
        await this.refetch({
          timeoutMs: Math.max(1, Math.min(WAIT_POLL_ATTEMPT_TIMEOUT_MS, deadline - Date.now())),
          signal,
        });
        polled = true;
      } catch (err) {
        if (signal?.aborted || !isRetryableWaitPollError(err)) throw mapError(err);
        // Retry replica lag and transient RPC failures within the readiness budget.
        lastErr = err;
      }
      if (polled && isReady(this.state)) return;
      if (polled && isTerminal(this.state)) {
        throw this.terminalStateError();
      }
      if (Date.now() >= deadline) break;
      try {
        await sleep(Math.min(pollBackoffMs(attempt), Math.max(0, deadline - Date.now())), signal);
      } catch (err) {
        throw mapError(err);
      }
      attempt++;
    }
    if (lastErr === undefined) throw new Error(`timeout waiting for session ${this.id} to become ready`);
    const reason = lastErr instanceof Error ? lastErr.message : String(lastErr);
    throw new Error(`timeout waiting for session ${this.id} to become ready (last error: ${reason})`, {
      cause: lastErr,
    });
  }

  /**
   * Wait until an in-flight resume reaches RUNNING or fails.
   *
   * Unlike waitReady — which only treats TERMINATED/TERMINATING as terminal
   * and would spin until timeout — a session that reverts from RESUMING back
   * to a stopped state (PAUSED/USER_SHUTDOWN) throws ResumeFailedError
   * carrying the server-side lastResumeError.
   */
  async waitResumed(timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    const timeout = timeoutMs ?? 180_000;
    const deadline = Date.now() + timeout;
    const start = Date.now();
    let sawResuming = false;
    let pausedAt = this.pausedAt;
    let attempt = 0;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      try {
        await this.refetch();
      } catch {
        // tolerate not-found during polling (read-replica lag)
      }
      if (isReady(this.state)) return;
      if (isTerminal(this.state)) throw this.terminalStateError();
      if (this.state === "RESUMING") {
        sawResuming = true;
        pausedAt = this.pausedAt ?? pausedAt;
      } else if (this.state === "PAUSING") {
        // PAUSING only follows RUNNING, so a fresh read means the resume landed before a concurrent pause.
        if (sawResuming || Date.now() - start > RESUME_REVERT_GRACE_MS) return;
      } else if (this.state === "PAUSED" || this.state === "USER_SHUTDOWN") {
        // A stopped state is settled once RESUMING was observed from the
        // server, or after the replica-lag grace window has passed.
        if (sawResuming || Date.now() - start > RESUME_REVERT_GRACE_MS) {
          // A landed resume clears pausedAt and a later pause or shutdown sets a newer one; a revert or snapshot migration keeps it.
          if (pausedAt && !this.lastResumeError && this.pausedAt?.getTime() !== pausedAt.getTime()) return;
          throw this.resumeFailedError();
        }
      }
      await sleep(pollBackoffMs(attempt), signal);
      attempt++;
    }
    throw new ResumeWaitTimeoutError(
      `timeout waiting for session ${this.id} to resume; it may still be resuming, call waitResumed to keep waiting`,
    );
  }

  private resumeFailedError(): Error {
    const suffix = this.lastResumeError ? `: ${this.lastResumeError}` : "";
    return new ResumeFailedError(`resume failed: session ${this.id} reverted to ${this.state}${suffix}`);
  }

  async waitPaused(timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    const timeout = timeoutMs ?? 180_000;
    // performance.now() is monotonic: a wall-clock step must not stretch the wait or reset the poll schedule.
    const start = performance.now();
    const deadline = timeout > 0 ? start + timeout : undefined;
    let sawPausing = false;
    for (;;) {
      signal?.throwIfAborted();
      let polled = true;
      try {
        await this.refetch();
      } catch (err) {
        const mapped = mapError(err);
        if (!(mapped instanceof SessionNotFoundError || mapped instanceof UnavailableError)) throw mapped;
        polled = false;
      }
      if (polled) {
        if (this.state === "PAUSED") return;
        if (isTerminal(this.state)) throw this.terminalStateError();
        if (this.state === "PAUSING") {
          sawPausing = true;
        } else if (this.state === "RUNNING" && (sawPausing || performance.now() - start > PAUSE_REVERT_GRACE_MS)) {
          throw new PauseFailedError(`pause failed: session ${this.id} reverted to ${this.state}`);
        }
      }
      let delay = snapshotReadyPollDelayMs(performance.now() - start);
      if (deadline !== undefined) {
        // The last sleep ends at the deadline, so a pause that lands just before it is still seen.
        const remaining = deadline - performance.now();
        if (remaining <= 0) break;
        delay = Math.min(delay, remaining);
      }
      await sleep(delay, signal);
    }
    throw new Error(`timeout waiting for session ${this.id} to pause`);
  }

  private terminalStateError(): SessionTerminatedError {
    const suffix = this.terminalError ? `: ${this.terminalError}` : "";
    return new SessionTerminatedError(`session entered terminal state: ${this.state}${suffix}`);
  }

  // Permanently free this handle's local data plane without terminating the sandbox.
  release(): void {
    this.released = true;
    this.dataPlaneClosed = true;
    this.resetDataPlane();
  }

  /**
   * Terminate this session. Idempotent and safe to call concurrently: the
   * first successful call terminates and every later one is a no-op, while
   * concurrent callers join the call already in flight. A call that fails
   * leaves the session closeable again, so a caller can retry.
   */
  async close(): Promise<void> {
    if (this.closeDone) return;
    if (this.closing) return this.closing;
    this.closing = this.closeOnce();
    try {
      await this.closing;
    } finally {
      this.closing = undefined;
    }
  }

  private async closeOnce(): Promise<void> {
    // Latch the data plane shut and stop renewal before terminating, so a
    // response in flight cannot revive either.
    this.dataPlaneClosed = true;
    this.dataPlaneCredential?.stop();
    try {
      const resp = await this.rpcClient.terminateSession(create(TerminateSessionRequestSchema, { sessionId: this.id }));
      this.closeDone = true;
      if (resp.session) this.applyProto(resp.session);
    } catch (err) {
      // Let a failed close be retried.
      this.dataPlaneClosed = this.released;
      throw mapError(err);
    } finally {
      this.resetDataPlane();
    }
  }

  async closeIfOpen(): Promise<void> {
    if (isTerminal(this.state)) {
      this.resetDataPlane();
      return;
    }
    await this.close();
  }

  async extend(additionalMs: number): Promise<void> {
    const generation = this.dataPlaneGeneration;
    try {
      const resp = await this.rpcClient.extendSession(
        create(ExtendSessionRequestSchema, {
          sessionId: this.id,
          additionalDuration: durationFromMs(additionalMs),
        }),
      );
      if (resp.session) await this.applyUpdate(resp.session, generation);
    } catch (err) {
      throw mapError(err);
    }
  }

  private async refetch(options?: CallOptions): Promise<void> {
    const get = () => this.rpcClient.getSession(create(GetSessionRequestSchema, { sessionId: this.id }), options);
    const generation = this.dataPlaneGeneration;
    let resp = await get();
    // A PAUSED read that crossed a reset may predate a resume, so confirm it before retiring the live host.
    if (resp.session?.state === ProtoSessionState.PAUSED && generation !== this.dataPlaneGeneration) resp = await get();
    if (resp.session) this.applyProto(resp.session);
  }

  async refresh(): Promise<void> {
    try {
      await this.refetch();
    } catch (err) {
      throw mapError(err);
    }
  }

  async metrics(windowMs?: number): Promise<SessionMetrics> {
    const req = create(GetSessionMetricsRequestSchema, { sessionId: this.id });
    if (windowMs !== undefined && windowMs !== 0) req.window = durationFromMs(windowMs);
    try {
      return sessionMetricsFromProto(await this.rpcClient.getSessionMetrics(req));
    } catch (err) {
      throw mapError(err);
    }
  }

  async cost(): Promise<SessionCost> {
    try {
      const resp = await this.rpcClient.getSessionCost(create(GetSessionCostRequestSchema, { sessionId: this.id }));
      return sessionCostFromProto(resp.cost, this.id);
    } catch (err) {
      throw mapError(err);
    }
  }

  async exposePort(port: number, options?: ExposePortOptions): Promise<ExposedPort> {
    const req = create(ExposePortRequestSchema, {
      sessionId: this.id,
      port,
    });
    if (options?.ttlMs && options.ttlMs > 0) {
      req.expiresAt = timestampFromDate(new Date(Date.now() + options.ttlMs));
    }
    if (options?.slug?.trim()) {
      req.slug = options.slug.trim();
    }
    try {
      const resp = await this.rpcClient.exposePort(req);
      return {
        port: resp.port,
        previewUrl: resp.previewUrl,
        expiresAt: resp.expiresAt ? timestampDate(resp.expiresAt) : undefined,
        previewUrlId: resp.previewUrlId,
        slug: resp.slug,
        wildcard: resp.wildcard ?? false,
        wildcardStatus: wildcardStatusFromProto(resp.wildcardStatus),
        wildcardStatusReason: resp.wildcardStatusReason ?? "",
      };
    } catch (err) {
      throw mapError(err);
    }
  }

  async unexposePort(port: number): Promise<void> {
    try {
      await this.rpcClient.unexposePort(create(UnexposePortRequestSchema, { sessionId: this.id, port }));
    } catch (err) {
      throw mapError(err);
    }
  }

  async listExposedPorts(): Promise<ExposedPort[]> {
    try {
      const resp = await this.rpcClient.listExposedPorts(create(ListExposedPortsRequestSchema, { sessionId: this.id }));
      return (resp.ports ?? []).map((p) => ({
        port: p.port,
        previewUrl: p.previewUrl,
        expiresAt: p.expiresAt ? timestampDate(p.expiresAt) : undefined,
        previewUrlId: p.previewUrlId,
        slug: p.slug,
        wildcard: p.wildcard ?? false,
        wildcardStatus: wildcardStatusFromProto(p.wildcardStatus),
        wildcardStatusReason: p.wildcardStatusReason ?? "",
      }));
    } catch (err) {
      throw mapError(err);
    }
  }

  async updateSshAuthorizedKeys(keys: string[]): Promise<void> {
    try {
      await this.rpcClient.updateSSHAuthorizedKeys(
        create(UpdateSSHAuthorizedKeysRequestSchema, {
          sessionId: this.id,
          sshAuthorizedKeys: [...keys],
        }),
      );
    } catch (err) {
      throw mapError(err);
    }
  }

  /** Updates API then Git credentials sequentially; errors identify partial completion. */
  async rotateGitHubToken(token: string): Promise<void> {
    const inputs = githubInjectionCredentials(token);
    for (const [i, input] of inputs.entries()) {
      try {
        await this.setInjectionCredential(input);
      } catch (err) {
        if (err instanceof Error) {
          const partial = i > 0 ? ` (${inputs[0]!.name} already rotated)` : "";
          err.message = `rotate ${input.name} failed${partial}: ${err.message}`;
        }
        throw err;
      }
    }
  }

  /** Creates or rotates a session injection credential. */
  async setInjectionCredential(
    input: InjectionCredentialInput,
    expectedRevision?: number,
  ): Promise<InjectionCredentialMetadata> {
    const req = create(SetSessionInjectionCredentialRequestSchema, {
      sessionId: this.id,
      credential: injectionInput(input),
      expectedRevision: injectionRevision(expectedRevision),
    });
    try {
      return injectionMetadata((await this.rpcClient.setSessionInjectionCredential(req)).credential);
    } catch (err) {
      const safe = safeInjectionError(err);
      const failure = ConnectError.from(safe.cause).findDetails(TemplateRuntimeFailureSchema)[0];
      if (failure?.session) {
        const session = this.childSession(failure.session);
        throw new TemplateRuntimeFailedError("template runtime failed", session, { cause: safe });
      }
      throw safe;
    }
  }

  /** Revokes a session injection credential by name. */
  async revokeInjectionCredential(name: string, expectedRevision?: number): Promise<InjectionCredentialMetadata> {
    const req = create(RevokeSessionInjectionCredentialRequestSchema, {
      sessionId: this.id,
      name,
      expectedRevision: injectionRevision(expectedRevision),
    });
    try {
      return injectionMetadata((await this.rpcClient.revokeSessionInjectionCredential(req)).credential);
    } catch (err) {
      const safe = safeInjectionError(err);
      const failure = ConnectError.from(safe.cause).findDetails(TemplateRuntimeFailureSchema)[0];
      if (failure?.session) {
        const session = this.childSession(failure.session);
        throw new TemplateRuntimeFailedError("template runtime failed", session, { cause: safe });
      }
      throw safe;
    }
  }

  /**
   * Re-delivers the session's secret bindings at the workspace's current versions and restarts its
   * managed runtime. Processes started before the refresh keep their old values.
   */
  async refreshSecrets(): Promise<SecretsRefresh> {
    try {
      const response = await this.rpcClient.refreshSessionSecrets(
        create(RefreshSessionSecretsRequestSchema, { sessionId: this.id }),
      );
      return {
        changed: response.changed,
        workflowId: response.workflowId,
        versions: response.versions.map((version) => ({
          secretName: version.secretName,
          version: version.version,
          environmentKey: version.environmentKey,
          filePath: version.filePath,
        })),
      };
    } catch (err) {
      throw mapError(err);
    }
  }

  async updateTags(tags: string[]): Promise<void> {
    await this.update({ tags });
  }

  async update(options: UpdateSessionOptions): Promise<void> {
    validateUpdateMaxDurationMs(options.maxDurationMs, options.sticky);
    const updateReq: Record<string, unknown> = { sessionId: this.id };
    if (options.name !== undefined) updateReq.name = options.name;
    if (options.tags !== undefined) {
      const normalized = normalizeTags(options.tags);
      if (normalized.length === 0) {
        updateReq.clearTags = true;
      } else {
        updateReq.tags = normalized;
      }
    }
    if (options.sticky !== undefined) updateReq.sticky = options.sticky;
    if (options.maxDurationMs !== undefined) {
      updateReq.maxDuration = durationFromMs(options.maxDurationMs);
    }

    const generation = this.dataPlaneGeneration;
    let resp;
    try {
      resp = await this.rpcClient.updateSession(create(UpdateSessionRequestSchema, updateReq));
    } catch (err) {
      throw mapError(err);
    }
    if (resp.session) await this.applyUpdate(resp.session, generation);
    const warnings = sandboxWarningsFromProto(resp.warnings);
    this.warnings.splice(0, this.warnings.length, ...warnings);
    emitWarnings(this.warningHandler, warnings);
  }

  async attachVolume(volumeId: string, mountPath: string, options?: { readOnly?: boolean }): Promise<void> {
    try {
      const resp = await this.rpcClient.attachVolume(
        create(AttachVolumeRequestSchema, {
          sessionId: this.id,
          volume: create(VolumeMountSchema, {
            volumeId,
            mountPath,
            readonly: options?.readOnly ?? false,
          }),
        }),
      );
      if (resp.attachment) {
        this.volumeMounts.push({
          volumeId: resp.attachment.volumeId,
          mountPath: resp.attachment.mountPath,
          readOnly: resp.attachment.readonly,
          state: resp.attachment.state,
        });
      }
    } catch (err) {
      throw mapError(err);
    }
  }

  async detachVolume(volumeId: string, options?: DetachVolumeOptions): Promise<void> {
    try {
      await this.rpcClient.detachVolume(
        create(DetachVolumeRequestSchema, {
          sessionId: this.id,
          volumeId,
          forceDetach: options?.force ?? false,
        }),
      );
    } catch (err) {
      throw mapError(err);
    }

    const waitTimeout = options?.waitTimeoutMs ?? DEFAULT_VOLUME_DETACH_TIMEOUT_MS;
    if (waitTimeout > 0) {
      const deadline = Date.now() + waitTimeout;
      let attempt = 0;
      for (;;) {
        options?.signal?.throwIfAborted();
        await this.refresh();
        options?.signal?.throwIfAborted();
        if (this.isVolumeDetached(volumeId)) break;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new VolumeDetachWaitTimeoutError(
            `timeout waiting for volume ${volumeId} to detach from session ${this.id}; the detach is still in progress, call refresh() to see when it finishes`,
          );
        }
        await sleep(Math.min(pollBackoffMs(attempt), remaining), options?.signal);
        attempt++;
      }
    }

    this.volumeMounts = this.volumeMounts.filter((v) => v.volumeId !== volumeId);
  }

  async listStorageMounts(): Promise<StorageMount[]> {
    try {
      const response = await this.rpcClient.listStorageMounts(
        create(ListStorageMountsRequestSchema, { sessionId: this.id }),
      );
      return (response.mounts ?? []).map(storageMountFromProto);
    } catch (err) {
      throw mapError(err);
    }
  }

  async attachStorageMount(mount: StorageMountConfig): Promise<StorageMount> {
    try {
      const response = await this.rpcClient.attachStorageMount(
        create(AttachStorageMountRequestSchema, {
          sessionId: this.id,
          mount: storageMountSpecToProto(mount),
        }),
      );
      return storageMountFromProto(response.mount!);
    } catch (err) {
      throw mapError(err);
    }
  }

  async detachStorageMount(mountId: string): Promise<void> {
    try {
      await this.rpcClient.detachStorageMount(create(DetachStorageMountRequestSchema, { sessionId: this.id, mountId }));
    } catch (err) {
      throw mapError(err);
    }
  }

  private isVolumeDetached(volumeId: string): boolean {
    const attachments = this.volumeMounts.filter((mount) => mount.volumeId === volumeId);
    return attachments.length === 0 || attachments.every((attachment) => attachment.state === "DETACHED");
  }

  /** @deprecated Use `session.git.clone`, `checkout`, `diff` or `log`. */
  async gitOperation(operation: string, args: Record<string, string>): Promise<string> {
    try {
      const resp = await this.rpcClient.gitOperation(
        create(GitOperationRequestSchema, {
          sessionId: this.id,
          operation,
          args,
        }),
      );
      return resp.output;
    } catch (err) {
      throw mapError(err);
    }
  }

  async ssh(signal?: AbortSignal): Promise<SSHConnection> {
    return connectSSH(this.gatewayAddress, this.id, this.#authToken, this.sshOptions);
  }

  /** Pauses the sandbox. Its paused state is deleted, even for sticky sandboxes, at `pauseExpiresAt`; take a snapshot while it runs to keep it longer. */
  async pause(): Promise<void> {
    // Submit asynchronously so a slow pause cannot outlive a gateway timeout.
    await this.pauseAsync();
    if (this.state !== "PAUSED") await this.waitPaused();
  }

  async pauseAsync(): Promise<void> {
    try {
      const resp = await this.rpcClient.pauseSession(
        create(PauseSessionRequestSchema, { sessionId: this.id, async: true }),
      );
      if (resp.session) this.applyProto(resp.session);
      this.resetDataPlane();
    } catch (err) {
      throw mapError(err);
    }
  }

  /**
   * Resume and resolve once the session is RUNNING; joins a resume already in flight.
   * Throws ResumeWaitTimeoutError if the call deadline passes first; the resume may still land.
   * Retries UnavailableError, such as a paused source still being torn down, for up to 60s.
   */
  async resume(): Promise<void> {
    return this.resumeWithAsync(false);
  }

  /** Resolve once the resume is accepted; call waitResumed to observe RUNNING. */
  async resumeAsync(): Promise<void> {
    return this.resumeWithAsync(true);
  }

  private async resumeWithAsync(async: boolean, callers?: (AbortSignal | undefined)[]): Promise<void> {
    const deadline = Date.now() + RESUME_RETRY_BUDGET_MS;
    let backoff = RESUME_RETRY_INITIAL_BACKOFF_MS;
    for (;;) {
      if (callers && this.dataPlaneClosed) throw new Error("sandbox: session handle closed or released");
      throwIfAllAborted(callers);
      try {
        const resp = await this.rpcClient.resumeSession(
          create(ResumeSessionRequestSchema, { sessionId: this.id, async }),
        );
        if (callers && this.dataPlaneClosed) throw new Error("sandbox: session handle closed or released");
        if (resp.session) this.applyProto(resp.session);
        this.resetDataPlane();
        return;
      } catch (err) {
        // The deadline ends the wait for RUNNING, not necessarily the resume.
        if (!async && err instanceof ConnectError && err.code === Code.DeadlineExceeded) {
          throw new ResumeWaitTimeoutError(
            `session ${this.id} did not resume before the deadline; it may still be resuming, call waitResumed to keep waiting`,
            { cause: err },
          );
        }
        const mapped = mapError(err);
        const remaining = deadline - Date.now();
        if (!(mapped instanceof UnavailableError) || remaining <= 0) throw mapped;
        await sleep(Math.min(backoff, remaining));
        backoff = Math.min(backoff * 2, RESUME_RETRY_MAX_BACKOFF_MS);
      }
    }
  }

  /** Snapshot this session and, unless wait is false, resolve once the snapshot is READY. */
  async snapshot(options?: SessionSnapshotOptions): Promise<Snapshot> {
    const wait = options?.wait ?? true;
    const signal = options?.signal;
    signal?.throwIfAborted();
    // Always submit asynchronously so a slow capture cannot outlive a gateway timeout.
    const req = create(CreateSnapshotRequestSchema, { sessionId: this.id, async: true });
    if (options?.name?.trim()) req.name = options.name.trim();
    let created: Snapshot;
    try {
      created = snapshotFromProto((await this.rpcClient.createSnapshot(req, { signal })).snapshot!);
    } catch (err) {
      signal?.throwIfAborted();
      throw mapError(err);
    }
    if (!wait) return created;
    return pollSnapshotReady(
      async (snapshotId) => {
        try {
          const resp = await this.rpcClient.getSnapshot(create(GetSnapshotRequestSchema, { snapshotId }), { signal });
          return snapshotFromProto(resp.snapshot!);
        } catch (err) {
          signal?.throwIfAborted();
          throw mapError(err);
        }
      },
      created.id,
      options?.waitTimeoutMs,
      signal,
    );
  }

  /**
   * Snapshot this RUNNING session and start children that continue from its
   * memory and disk while it keeps running. Each child carries
   * `fork_of_session_id` and `fork_snapshot_id` metadata. A failure after the
   * snapshot exists throws ForkFailedError with the children already created.
   */
  async fork(options?: ForkOptions): Promise<Session[]> {
    const req = create(ForkSessionRequestSchema, {
      sessionId: this.id,
      count: options?.count ?? 0,
      namePrefix: options?.namePrefix ?? "",
      wait: options?.wait ?? false,
    });
    try {
      const resp = await this.rpcClient.forkSession(req);
      return resp.sessions.map((proto) => this.childSession(proto));
    } catch (err) {
      const mapped = mapError(err);
      const partial = ConnectError.from(err).findDetails(ForkSessionResponseSchema)[0];
      if (!partial) throw mapped;
      const children = partial.sessions.map((proto) => this.childSession(proto));
      throw new ForkFailedError(mapped.message, partial.snapshotId, children, { cause: mapped });
    }
  }

  private childSession(proto: SandboxSession): Session {
    return new Session(
      this.rpcClient,
      proto,
      this.#authToken,
      this.gatewayAddress,
      this.sshOptions,
      this.dataPlaneReadyTimeoutMs,
      undefined,
      [],
      this.warningHandler,
      this.uploadOptions,
      this.autoResume,
    );
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (this.released) return;
    await this.closeIfOpen();
  }
}

function sessionStateFromProto(state: ProtoSessionState): SessionState {
  switch (state) {
    case ProtoSessionState.CREATING:
      return "CREATING";
    case ProtoSessionState.RUNNING:
      return "RUNNING";
    case ProtoSessionState.PAUSED:
      return "PAUSED";
    case ProtoSessionState.USER_SHUTDOWN:
      return "USER_SHUTDOWN";
    case ProtoSessionState.PAUSING:
      return "PAUSING";
    case ProtoSessionState.RESUMING:
      return "RESUMING";
    case ProtoSessionState.TERMINATING:
      return "TERMINATING";
    case ProtoSessionState.TERMINATED:
      return "TERMINATED";
    default:
      return "UNSPECIFIED";
  }
}

// Unset maps to "UNSPECIFIED" rather than undefined so the same response
// produces the same value in every SDK — Go and Python both report UNSPECIFIED
// for an omitted status.
export function wildcardStatusFromProto(status: ProtoWildcardStatus | undefined): WildcardStatus {
  switch (status) {
    case ProtoWildcardStatus.PENDING:
      return "PENDING";
    case ProtoWildcardStatus.READY:
      return "READY";
    case ProtoWildcardStatus.FAILED:
      return "FAILED";
    case ProtoWildcardStatus.DISABLED:
      return "DISABLED";
    default:
      return "UNSPECIFIED";
  }
}

function networkModeFromProto(mode: ProtoSessionNetworkMode): NetworkMode {
  switch (mode) {
    case ProtoSessionNetworkMode.FULL:
      return "FULL";
    case ProtoSessionNetworkMode.RESTRICTED:
      return "RESTRICTED";
    default:
      return "UNSPECIFIED";
  }
}

function networkRestrictionReasonFromProto(reason: ProtoSessionNetworkRestrictionReason): NetworkRestrictionReason {
  return reason === ProtoSessionNetworkRestrictionReason.NEVER_PURCHASED ? "NEVER_PURCHASED" : "UNSPECIFIED";
}

function templateRuntimeStateFromProto(state: ProtoTemplateRuntimeState): RuntimeState {
  switch (state) {
    case ProtoTemplateRuntimeState.STARTING:
      return "STARTING";
    case ProtoTemplateRuntimeState.READY:
      return "READY";
    case ProtoTemplateRuntimeState.FAILED:
      return "FAILED";
    case ProtoTemplateRuntimeState.STOPPED:
      return "STOPPED";
    default:
      return "UNSPECIFIED";
  }
}

/** Returns true if the session can accept commands. */
export function isReady(state: SessionState): boolean {
  return state === "RUNNING";
}

export function isTerminal(state: SessionState): boolean {
  return state === "TERMINATED" || state === "TERMINATING";
}

function streamFromRunHandle(
  sessionId: string,
  command: string,
  args: string[],
  proc: ProcessRunHandle,
  maxOutputBytes: number,
): Stream {
  const controller = new AbortController();
  const stream = new Stream(controller);
  const stdoutCap = new OutputCap(maxOutputBytes);
  const stderrCap = new OutputCap(maxOutputBytes);
  const stdoutChunks: Uint8Array[] = [];
  const stderrChunks: Uint8Array[] = [];

  const pumps = Promise.all([
    pumpRunReadable(stream, proc.stdout, false, stdoutCap, stdoutChunks),
    pumpRunReadable(stream, proc.stderr, true, stderrCap, stderrChunks),
  ]);
  void (async () => {
    try {
      const [result] = await Promise.all([proc, pumps]);
      stream.finish({
        sessionId,
        command,
        args,
        status: commandStatusFromResult(result),
        exitCode: result.exitCode,
        durationMs: result.durationMs ?? 0,
        reason: result.reason,
        disk: result.disk,
        outputs: [],
        stdout: concatUint8Arrays(stdoutChunks),
        stderr: concatUint8Arrays(stderrChunks),
        stdoutTruncated: stdoutCap.truncated,
        stderrTruncated: stderrCap.truncated,
      });
    } catch (err) {
      stream.fail(err);
    }
  })();
  controller.signal.addEventListener("abort", () => {
    void proc.kill();
  });
  return stream;
}

/** Pushes every chunk to `stream` and keeps what fits under `cap` in `retained`. */
async function pumpRunReadable(
  stream: Stream,
  readable: ReadableStream<Uint8Array>,
  isStderr: boolean,
  cap: OutputCap,
  retained: Uint8Array[],
): Promise<void> {
  const reader = readable.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    stream.push({ data: value, isStderr, isFinal: false });
    const kept = cap.retain(value);
    if (kept) retained.push(kept);
  }
}

async function* streamReadableOutputs(readable: ReadableStream<Uint8Array>, isStderr: boolean) {
  const reader = readable.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield { data: value, isStderr, isFinal: false };
    }
  } finally {
    reader.releaseLock();
  }
}

/** Collects one stream, retaining at most `maxBytes` (0 = unlimited); resolves true if bytes were dropped. */
async function collectReadableOutputs(
  readable: ReadableStream<Uint8Array>,
  isStderr: boolean,
  chunks: Uint8Array[],
  outputs: Output[],
  maxBytes: number,
  onOutput?: (output: Output) => void,
): Promise<boolean> {
  const cap = new OutputCap(maxBytes);
  try {
    for await (const output of streamReadableOutputs(readable, isStderr)) {
      onOutput?.(output);
      const data = cap.retain(output.data);
      if (!data) continue;
      const kept = data === output.data ? output : { ...output, data };
      outputs.push(kept);
      chunks.push(new Uint8Array(kept.data));
    }
  } catch (err) {
    // Cancel so a stream-only run never stalls on output nobody will read.
    void readable.cancel(err).catch(() => {});
    throw err;
  }
  return cap.truncated;
}

/** OutputCap retains the first `maxBytes` of one output stream (0 = unlimited) and records any drop. */
class OutputCap {
  truncated = false;
  private retained = 0;

  constructor(private readonly maxBytes: number) {}

  /** Returns the part of `data` that still fits, or undefined once the cap is full. */
  retain(data: Uint8Array): Uint8Array | undefined {
    if (this.maxBytes <= 0) return data;
    const room = this.maxBytes - this.retained;
    if (data.byteLength <= room) {
      this.retained += data.byteLength;
      return data;
    }
    this.truncated = true;
    if (room <= 0) return undefined;
    this.retained = this.maxBytes;
    // slice copies, so the retained bytes do not pin the whole chunk.
    return data.slice(0, room);
  }
}

/** Returns the validated `maxOutputBytes`, 0 when unset. */
function maxOutputBytesFrom(options?: ExecOptions): number {
  const maxOutputBytes = options?.maxOutputBytes ?? 0;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0) {
    throw new InvalidArgumentError(`maxOutputBytes must be a non-negative integer, got ${maxOutputBytes}`);
  }
  return maxOutputBytes;
}

/** Work shared by several callers stops only when none of them is left. */
function throwIfAllAborted(callers?: (AbortSignal | undefined)[]): void {
  if (callers?.every((signal) => signal?.aborted)) throw callers[0]?.reason;
}

/** A timed-out run can arrive as exitCode 0, so timedOut outranks the exit code. */
function commandStatusFromResult(result: { exitCode: number; signal?: string; timedOut?: boolean }): CommandStatus {
  if (result.timedOut) return "TIMED_OUT";
  return result.exitCode === 0 && !result.signal ? "SUCCEEDED" : "FAILED";
}

function concatUint8Arrays(arrays: Uint8Array[]): Uint8Array {
  if (arrays.length === 0) return new Uint8Array();
  if (arrays.length === 1) return arrays[0];
  const totalLength = arrays.reduce((sum, a) => sum + a.length, 0);
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const a of arrays) {
    result.set(a, offset);
    offset += a.length;
  }
  return result;
}

function normalizeTags(tags: string[]): string[] {
  return tags.map((tag) => tag.trim().toLowerCase()).filter((tag) => tag.length > 0);
}
