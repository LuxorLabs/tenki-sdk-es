import type { Buffer } from "node:buffer";
import type { Transport } from "@connectrpc/connect";

import type { RegistryImageKind, RegistrySortBy, RegistryVisibility } from "./registry.js";
import type { RuntimeSecretFile } from "./secret-files.js";
import type { StorageMountConfig } from "./storage.js";
import type { TailnetAttachmentOptions } from "./tailnet.js";
import type { SandboxBaseImageVersion, TemplateSpec } from "./template-spec.js";
import type { Template, TemplateBuildEvent, TemplateImageRef } from "./template.js";
import type { WarningHandler } from "./warning.js";

export type RootCertificates = string | Buffer | Array<string | Buffer>;

export interface ClientOptions {
  authToken?: string;
  /** Alias for authToken. Pass one or the other, not both. */
  apiKey?: string;
  baseUrl?: string;
  /** Optional SSH gateway address override. Most users should omit it. */
  gatewayAddress?: string;
  rootCertificates?: RootCertificates;
  timeoutMs?: number;
  dataPlaneReadyTimeoutMs?: number;
  /** Resume paused sessions before file operations and commands. Defaults to true. */
  autoResume?: boolean;
  /**
   * Maximum time without upload progress while data is sent or the sandbox is awaited, in milliseconds; time spent
   * waiting for the caller's next bytes does not count. Defaults to 30,000.
   */
  uploadIdleTimeoutMs?: number;
  /** Retries per resumable upload part after a transient failure. Defaults to 2. Set to 0 to disable. */
  uploadRetries?: number;
  /** Receives each warning returned by create(). Pass null to suppress emission. */
  warningHandler?: WarningHandler | null;
  transport?: Transport;
}

export interface VolumeMountConfig {
  volumeId: string;
  mountPath: string;
  readOnly?: boolean;
  /** Attachment state returned for existing sessions; ignored when creating a session. */
  state?: string;
}

/**
 * Admits matching HTTP requests on an intercepting session. Domains take the allowDomains grammar plus "*",
 * empty methods match any method, and at most one path field may be set; pathRegex is RE2 and must match the whole path.
 */
export interface EgressHttpRule {
  domains: string[];
  methods?: string[];
  pathExact?: string;
  pathPrefix?: string;
  pathRegex?: string;
}

export interface CreateOptions {
  /** Explicit scope for trusted service credentials; Workspace API keys infer it. */
  workspaceId?: string;
  name?: string;
  allowInbound?: boolean;
  allowOutbound?: boolean;
  /** Restricts outbound access to these domains (exact host, "*." for one subdomain label, or "**." for any depth). No effect if allowOutbound is false. */
  allowDomains?: string[];
  /** Restricts outbound access to these IPv4 CIDRs. No effect if allowOutbound is false. */
  allowCidrs?: string[];
  /**
   * Terminates the session's port-443 TLS at the egress proxy with a managed CA the guest trusts,
   * so each request's Host must match the TLS server name. Requires allowDomains.
   */
  interceptHttps?: boolean;
  /** Extra public TCP ports bypass HTTP inspection and still require an allowed destination. */
  allowedPorts?: number[];
  publicEgress?: { tcpPorts?: number[]; udpPorts?: number[] };
  /** Refuses with 403 every HTTP request on ports 80 and 443 that matches none of these rules. Requires interceptHttps. */
  httpRules?: EgressHttpRule[];
  /**
   * Named workspace egress policies, merged with the other egress options at create.
   * Later edits or deletes of a named policy do not change the session.
   */
  egressPolicies?: string[];
  maxDurationMs?: number;
  /**
   * Ignored: sandboxes do not auto-pause on idle.
   * @deprecated Removed in the next major release; use maxDurationMs instead.
   */
  idleTimeoutMinutes?: number;
  /**
   * How long a paused session is kept resumable. At most the workspace's pause
   * retention limit, which is also the default when unset or not positive; a larger value is rejected.
   */
  pauseRetentionMs?: number;
  cpuCores?: number;
  memoryMb?: number;
  /**
   * Ephemeral root disk in GiB, 5-100. A create with no image, snapshot or template
   * spec defaults to 5; one with a source inherits that source's disk unless set.
   */
  diskSizeGb?: number;
  metadata?: Record<string, string>;
  /**
   * At most 20 tags. Each is trimmed and lowercased, then must be at most 32 characters of
   * a-z, 0-9, `_`, `:`, `.` or `-`, starting with a letter or digit.
   */
  tags?: string[];
  env?: Record<string, string>;
  /** Public keys installed in the sandbox; Luxor gateway auth also requires issueSandboxSSHCert. */
  sshAuthorizedKeys?: string[];
  /** Registry ref string, or an image object (e.g. build.image); digestRef wins over ref. */
  image?: string | TemplateImageRef;
  /**
   * A container image such as "python:3.12-slim" or "ghcr.io/acme/env:v3". The first create for an image and size
   * waits while Luxor prepares it, even with waitReady false; later creates restore it in seconds.
   */
  containerImage?: string | CreateContainerImageOptions;
  snapshotId?: string;
  /** Execute the current typed template spec directly without publishing an image. */
  fromTemplateSpec?: string | Template;
  /** Boot from a base such as "v2", exclusive with image, snapshotId and fromTemplateSpec. */
  fromBaseImage?: SandboxBaseImageVersion | (string & {});
  /** Non-secret environment used only during template checkout/setup. */
  setupEnv?: Record<string, string>;
  /** Secret environment used only during template checkout/setup. */
  setupSecrets?: Record<string, string>;
  /** Managed boot runtime authored with TemplateSpec.start/processCompose. */
  directRuntime?: TemplateSpec;
  /** Declared secret names mapped to replacement names in the launching workspace. */
  secretOverrides?: Record<string, string>;
  /** Unresolved file contents or raw references for this launch. */
  secretFiles?: RuntimeSecretFile[];
  secretPolicies?: string[];
  enableOpenCode?: boolean;
  cloneRepoUrl?: string;
  volumes?: VolumeMountConfig[];
  /** Added to the workspace's default mounts; set defaultMountId to change a default. */
  storageMounts?: StorageMountConfig[];
  /** Skips the workspace's default storage mounts. */
  disableStorageDefaults?: boolean;
  /** Workspace default mounts to leave out of this sandbox. */
  excludedDefaultMountIds?: string[];
  openCodeProvider?: OpenCodeProviderConfig;
  githubToken?: string;
  /** Deliver githubToken through session injection credentials instead of guest secrets. */
  githubTokenInjection?: boolean;
  sticky?: boolean;
  /** Wait until RUNNING with data-plane fields primed before returning. Defaults to true. */
  waitReady?: boolean;
  /** Overrides readiness (default 2 hours for direct template specs, otherwise 3 minutes). A positive value also bounds image preparation. */
  waitTimeoutMs?: number;
  /** Wait until an image boot runtime is READY or FAILED. */
  waitForRuntime?: boolean;
  /** Join the sandbox to a tailnet with a write-only direct auth key. */
  tailnet?: TailnetAttachmentOptions;
  /** Skip the workspace default for this sandbox. */
  disableTailnet?: boolean;
}

export interface CreateContainerImageOptions {
  ref: string;
  /** Registry credential (or its ID) to pull a private image with; omitted uses the workspace's credential for the image's registry, if any. */
  credential?: string | { id: string };
  /** Throw ContainerImageNotReadyError instead of waiting while the image is prepared; the create still starts preparing it. */
  failIfNotReady?: boolean;
  /** Receives the preparation build's events while the create waits for the image. */
  onBuildEvent?: (event: TemplateBuildEvent) => void | Promise<void>;
}

export interface OpenCodeProviderConfig {
  apiKey?: string;
  baseUrl?: string;
  npm?: string;
}

export interface ExecOptions {
  args?: string[];
  /** Guest working directory. Relative paths resolve under the sandbox guest workdir; absolute paths pass through. */
  cwd?: string;
  /**
   * Wall-clock budget for the command; omitted or `0` means unbounded. Enforced
   * by the guest-agent, which caps it at its own maximum and resolves a spent
   * budget with `status: "TIMED_OUT"` rather than rejecting.
   */
  timeoutMs?: number;
  env?: Record<string, string>;
  /** Adds the secrets delivered to the session to the command environment; `env` still wins. */
  withSecrets?: boolean;
  /**
   * Guest account to run as, such as `"root"`, with that account's groups, `HOME`, `USER` and
   * `LOGNAME`. Omitted runs as the session user. With `privileged` it must be `"root"`.
   */
  user?: string;
  /**
   * Runs as root but keeps the session user's environment (`HOME` and the rest).
   * Prefer `user: "root"`, which also sets root's `HOME`, `USER` and `LOGNAME`.
   */
  privileged?: boolean;
  onOutput?: (output: Output) => void;
  /** Signals the guest process and rejects the call with the signal's reason. */
  signal?: AbortSignal;
  /**
   * Keep at most this many bytes of each of stdout and stderr in the result; the rest is read and dropped.
   * Omitted or `0` means unlimited. `onOutput` and `stream()` still receive every chunk.
   */
  maxOutputBytes?: number;
}

/** One secret binding of a session and the version it now carries; values never leave the engine. */
export interface SecretVersion {
  secretName: string;
  version: number;
  environmentKey: string;
  filePath: string;
}

export interface SecretsRefresh {
  /** False when every binding already used the current version; the secrets are re-delivered either way. */
  changed: boolean;
  versions: SecretVersion[];
  workflowId: string;
}

export interface Output {
  data: Uint8Array;
  isStderr: boolean;
  isFinal: boolean;
}

export interface ExposePortOptions {
  ttlMs?: number;
  slug?: string;
}

export interface DetachVolumeOptions {
  /** Unplug an attached volume even if the guest cannot unmount it (writes it has not flushed are lost).
   * Never releases a SYNC_PENDING attachment: wait for sync back to finish or request operator recovery. */
  force?: boolean;
  /** How long to wait for the detach to finish (default 2 minutes); detachVolume rejects with
   * VolumeDetachWaitTimeoutError when it runs out. 0 returns as soon as the detach is accepted. */
  waitTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface CreateSnapshotOptions {
  name?: string;
  expiresAt?: Date;
  /** Return as soon as the snapshot is accepted. Without it the call returns once the snapshot is READY; its upload
   * to durable storage continues, so call waitForSnapshotDurable before publishing it to the registry. */
  async?: boolean;
}

export interface SessionSnapshotOptions {
  name?: string;
  /** Resolve once the snapshot is READY (default true); false returns it once the create is accepted, still CREATING. */
  wait?: boolean;
  waitTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface UpdateSessionOptions {
  name?: string;
  tags?: string[];
  sticky?: boolean;
  // Desired lifetime when setting sticky to false. Requires an explicit sticky
  // value; sticky true discards this duration and returns a warning.
  maxDurationMs?: number;
}

export interface ForkOptions {
  // Children to create, subject to the workspace limit (default 10). The server defaults to 1.
  count?: number;
  // Children are named <namePrefix>-1 .. <namePrefix>-N; unset derives it from the source name.
  namePrefix?: string;
  // Resolve only once every child is RUNNING or terminal.
  wait?: boolean;
}

export function validateUpdateMaxDurationMs(maxDurationMs: number | undefined, sticky: boolean | undefined): void {
  if (maxDurationMs !== undefined && (!Number.isFinite(maxDurationMs) || maxDurationMs <= 0)) {
    throw new RangeError("maxDurationMs must be a positive finite number");
  }
  if (maxDurationMs !== undefined && sticky === undefined) {
    throw new TypeError("sticky must be set when maxDurationMs is provided");
  }
}

export interface UpdateSnapshotOptions {
  name?: string;
  expiresAt?: Date;
  clearExpiresAt?: boolean;
  tags?: string[];
}

export interface CreateVolumeOptions {
  workspaceId?: string;
  name: string;
  sizeBytes: number;
}

export interface UpdateVolumeOptions {
  name?: string;
  tags?: string[];
}

export interface CreateTemplateOptions {
  workspaceId?: string;
  name: string;
  /** Typed v1 recipe; cannot be combined with the legacy fields below. */
  spec?: TemplateSpec;
  baseImageId?: string;
  setupScript?: string;
  startCmd?: string;
  env?: Record<string, string>;
  tags?: string[];
  /** Template defaults. `memoryMb` is in MiB; `diskSizeGb` must be 0 or 5-100 GiB, where 0 leaves no disk default. */
  resources?: { cpuCores?: number; memoryMb?: number; diskSizeGb?: number };
  parentTemplateId?: string;
  parentImage?: string;
}

export interface UpdateTemplateOptions {
  /** @deprecated Ignored on update. Local contexts always upload to the template's workspace. */
  workspaceId?: string;
  name?: string;
  /** Atomic full replacement of the typed recipe; cannot be combined with legacy fields. */
  spec?: TemplateSpec;
  baseImageId?: string;
  setupScript?: string;
  startCmd?: string;
  env?: Record<string, string>;
  tags?: string[];
  /** Template defaults. `memoryMb` is in MiB; `diskSizeGb` must be 0 or 5-100 GiB, where 0 leaves no disk default. */
  resources?: { cpuCores?: number; memoryMb?: number; diskSizeGb?: number };
}

export interface ListOptions {
  /** Explicit workspace scope for service-token callers. Workspace API keys infer this server-side. */
  workspaceId?: string;
  tags?: string[];
  sticky?: boolean;
  /** Include terminated sessions in results; the server omits them by default. */
  includeTerminated?: boolean;
}

export interface WorkspaceScopeOptions {
  /** Explicit workspace scope for service-token callers. Workspace API keys infer this server-side. */
  workspaceId?: string;
}

export interface RegistryListOptions {
  workspace?: string;
  labels?: string[];
  kind?: RegistryImageKind;
  nameSubstring?: string;
  sort?: RegistrySortBy;
  pageSize?: number;
  cursor?: string;
}

export interface RegistryLookupOptions {
  workspaceId?: string;
}

export interface RegistryPublishOptions {
  image?: string;
  imageId?: string;
  workspaceId?: string;
  name?: string;
  fromTemplateId?: string;
  fromSnapshotId?: string;
  tag?: string;
  visibility?: RegistryVisibility;
  labels?: string[];
  title?: string;
  description?: string;
}

export interface RegistryShareOptions {
  targetWorkspaceId?: string;
  tag?: string;
  snapshotId?: string;
}
