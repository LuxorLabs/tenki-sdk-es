import { create } from "@bufbuild/protobuf";
import { durationFromMs, timestampDate, timestampFromDate } from "@bufbuild/protobuf/wkt";
import { ConnectError, createClient, type Client } from "@connectrpc/connect";
import { createGrpcTransport, type Http2SessionManager } from "@connectrpc/connect-node";

import { createAuthInterceptor, resolveAuthToken } from "./auth.js";
import { baseImageDefaultsFromProto, type BaseImageDefaults } from "./base-image-defaults.js";
import type { CIRunnerSizes } from "./ci-runner-sizes.js";
import {
  BASE_URL_ENVS,
  DEFAULT_BASE_URL,
  DEFAULT_CPU_CORES,
  DEFAULT_DATA_PLANE_READY_TIMEOUT_MS,
  DEFAULT_DISK_SIZE_GB,
  DEFAULT_MEMORY_MB,
  DEFAULT_SESSION_CREATE_TIMEOUT_MS,
  DEFAULT_SNAPSHOT_CREATE_TIMEOUT_MS,
  DEFAULT_TEMPLATE_SPEC_CREATE_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  GATEWAY_URL_ENVS,
  pollBackoffMs,
  SNAPSHOT_DURABLE_POLL_INTERVAL_MS,
  SNAPSHOT_NOT_FOUND_GRACE_MS,
} from "./constants.js";
import type { SessionCost, SessionCostBatch } from "./cost.js";
import { sessionCostBatchFromProto, sessionCostFromProto } from "./cost.js";
import { warmDataPlaneEndpoints } from "./data-plane.js";
import {
  egressPolicyFromMessage,
  egressPolicySpecToProto,
  publicEgressAcknowledged,
  workspaceScope,
  type EgressPolicy,
  type EgressPolicySpec,
} from "./egress-policies.js";
import { readEnv } from "./env.js";
import {
  imageNotReadyBuildId,
  InvalidTemplateSpecError,
  mapError,
  mapTemplateSpecError,
  SessionTerminatedError,
  SnapshotNotFoundError,
  SnapshotWaitTimeoutError,
  templateBuildFailedError,
  TemplateRuntimeFailedError,
  TemplateSpecValidationError,
  VolumeSyncPendingError,
  WaitReadyFailedError,
} from "./errors.js";
import { githubInjectionCredentials, githubInjectionEnv } from "./github-token.js";
import { DrainingHttp2SessionManager, KEEPALIVE_PING_OPTIONS } from "./http2-drain.js";
import {
  InjectionCredentialInput,
  injectionInput,
  injectionMetadata,
  safeInjectionError,
  type InjectionCredentialMetadata,
} from "./injection-credentials.js";
import {
  DeleteRegistryImageRequestSchema,
  DeleteRegistryImageVersionRequestSchema,
  GetRegistryImageRequestSchema,
  ListRegistryImagesRequestSchema,
  ListRegistryShareGrantsRequestSchema,
  PublishRegistryImageRequestSchema,
  ResolveRegistryRefRequestSchema,
  RevokeRegistryShareGrantRequestSchema,
  SetRegistryImageVisibilityRequestSchema,
  ShareImageRequestSchema,
  UnshareRegistryImageRequestSchema,
} from "./internal/proto/tenki/sandbox/v1/registry_pb.js";
import {
  BatchGetSessionCostsRequestSchema,
  CreateEgressPolicyRequestSchema,
  CreateEgressPolicyWithPublicEgressRequestSchema,
  CreateSessionContainerImageSchema,
  CreateSessionRequestSchema,
  CreateSessionWithInjectionCredentialsRequestSchema,
  CreateSessionWithPublicEgressRequestSchema,
  CreateSnapshotRequestSchema,
  CreateStorageConnectionRequestSchema,
  CreateVolumeRequestSchema,
  DataPlaneRouteStatus,
  DeleteEgressPolicyRequestSchema,
  DeleteSnapshotRequestSchema,
  DeleteStorageConnectionRequestSchema,
  DeleteVolumeRequestSchema,
  GetBaseImageDefaultsRequestSchema,
  GetEgressPolicyRequestSchema,
  GetSessionCostRequestSchema,
  GetSessionMetricsRequestSchema,
  GetSessionRequestSchema,
  GetSnapshotDownloadURLRequestSchema,
  GetSnapshotRequestSchema,
  GetStorageDefaultsRequestSchema,
  GetVolumeRequestSchema,
  GetWorkspaceSandboxUsageRequestSchema,
  ListCIRunnerSizesRequestSchema,
  ListDanglingSnapshotsRequestSchema,
  ListEgressPoliciesRequestSchema,
  ListSessionSnapshotsRequestSchema,
  ListStorageConnectionsRequestSchema,
  ListVolumesRequestSchema,
  ListWorkspaceSandboxesRequestSchema,
  ListWorkspaceSnapshotsRequestSchema,
  ResizeVolumeRequestSchema,
  SandboxService,
  SaveStorageDefaultsRequestSchema,
  SessionEgressPolicySchema,
  StorageDefaultsSchema,
  TemplateRuntimeFailureSchema,
  TerminateSessionRequestSchema,
  TestStorageConnectionRequestSchema,
  UpdateEgressPolicyRequestSchema,
  UpdateEgressPolicyWithPublicEgressRequestSchema,
  UpdateSessionRequestSchema,
  UpdateSnapshotRequestSchema,
  UpdateStorageConnectionRequestSchema,
  UpdateVolumeRequestSchema,
  VolumeMountSchema,
  WhoAmIRequestSchema,
  type CreateSessionRequest,
  type CreateSessionResponse,
} from "./internal/proto/tenki/sandbox/v1/sandbox_pb.js";
import { SSHGatewayClientService } from "./internal/proto/tenki/sandbox/v1/ssh_gateway_client_pb.js";
import {
  BuildTemplateRequestSchema,
  CancelTemplateBuildRequestSchema,
  CreateTemplateRequestSchema,
  DeleteTemplateRequestSchema,
  GetTemplateBuildRequestSchema,
  GetTemplateRequestSchema,
  ListActiveTemplateBuildsRequestSchema,
  ListTemplatesRequestSchema,
  TemplateResourcesSchema,
  UpdateTemplateRequestSchema,
} from "./internal/proto/tenki/sandbox/v1/template_pb.js";
import type { SessionMetrics } from "./metrics.js";
import { sessionMetricsFromProto } from "./metrics.js";
import type {
  ClientOptions,
  CreateContainerImageOptions,
  CreateOptions,
  CreateSnapshotOptions,
  CreateTemplateOptions,
  CreateVolumeOptions,
  ListOptions,
  RegistryListOptions,
  RegistryLookupOptions,
  RegistryPublishOptions,
  RegistryShareOptions,
  UpdateSessionOptions,
  UpdateSnapshotOptions,
  UpdateTemplateOptions,
  UpdateVolumeOptions,
  WorkspaceScopeOptions,
} from "./options.js";
import { validateUpdateMaxDurationMs } from "./options.js";
import { advancePageToken, automaticPageSize } from "./pagination.js";
import { PreviewUrlClient } from "./preview-url.js";
import { RegistryCredentialClient } from "./registry-credentials.js";
import type {
  RegistryDeleteResult,
  RegistryImage,
  RegistryImageDetail,
  RegistryListResult,
  RegistryPublishResult,
  RegistryShareGrant,
  RegistryShareResult,
  RegistryUnshareResult,
  RegistryVersionDeleteResult,
  ResolvedRegistryRef,
} from "./registry.js";
import {
  registryImageDetailFromProto,
  registryImageFromProto,
  registryImageSummaryFromProto,
  registryKindToProto,
  registryShareGrantFromProto,
  registrySortToProto,
  registryTagFromProto,
  registryVisibilityToProto,
  resolvedRegistryRefFromProto,
} from "./registry.js";
import { validateCreateResources, validateTemplateResources } from "./resources.js";
import { secretFileToProto, validSecretFiles } from "./secret-files.js";
import { egressHttpRuleToProto, isReady, isTerminal, Session } from "./session.js";
import { sleep } from "./sleep.js";
import type { Snapshot, SnapshotDownloadURL } from "./snapshot.js";
import { pollSnapshotReady, snapshotFromProto, snapshotIsDurable } from "./snapshot.js";
import type { SSHCert } from "./ssh-cert.js";
import { issueSandboxSSHCert } from "./ssh-cert.js";
import type { SSHConnection, SSHConnectOptions } from "./ssh.js";
import { connectSSH, deriveGatewayAddress, discoverSSHGatewayUrl } from "./ssh.js";
import type {
  StorageAccess,
  StorageAuthMethod,
  StorageConnection,
  StorageConnectionCredentials,
  StorageConnectionList,
  StorageConnectionTest,
  StorageDefaults,
  StorageProvider,
} from "./storage.js";
import {
  storageAccessToProto,
  storageAuthMethodToProto,
  storageConnectionFromProto,
  storageCredentialsToProto,
  storageDefaultMountToProto,
  storageDefaultsFromProto,
  storageMountSpecToProto,
  storageProviderToProto,
  storageTestReasonFromProto,
} from "./storage.js";
import { tailnetAttachmentToProto } from "./tailnet.js";
import type { LocalContext, TemplateContextArchive } from "./template-context.js";
import { uploadTemplateContext } from "./template-context.js";
import { dockerfileReadsContext, isWellFormedBase } from "./template-spec.js";
import type { TemplateSpec, TemplateSpecViolation } from "./template-spec.js";
import type {
  Template,
  TemplateBuild,
  TemplateBuildOptions,
  TemplateBuildWaitOptions,
  TemplateImageRef,
} from "./template.js";
import { templateBuildFromProto, templateFromProto } from "./template.js";
import { resolveUploadOptions, type UploadOptions } from "./upload.js";
import type { WorkspaceUsageLimit } from "./usage.js";
import { workspaceUsageLimitFromProto } from "./usage.js";
import type { Volume } from "./volume.js";
import { volumeFromProto, volumeIsReady, volumeIsTerminal } from "./volume.js";
import {
  defaultWarningHandler,
  emitWarnings,
  sandboxWarningsFromProto,
  templateWarningsFromProto,
  type WarningHandler,
} from "./warning.js";
import type { Identity } from "./whoami.js";

const inspectCustom = Symbol.for("nodejs.util.inspect.custom");

/** @deprecated Use {@link LuxorSandbox}; `TenkiSandbox` remains a supported alias of the same class. */
export class TenkiSandbox implements AsyncDisposable {
  private rpcClient: Client<typeof SandboxService>;
  private sshGatewayClient: Client<typeof SSHGatewayClientService>;
  #authToken: string;
  private readonly baseUrl: string;
  private gatewayAddress: string;
  private sshOptions?: SSHConnectOptions;
  private dataPlaneReadyTimeoutMs: number;
  private readonly autoResume: boolean;
  private readonly uploadOptions: UploadOptions;
  private readonly warningHandler?: WarningHandler;
  private sessionManager?: Http2SessionManager;
  readonly previewUrls: PreviewUrlClient;
  /** Registry credentials container image builds pull private images with. */
  readonly registryCredentials: RegistryCredentialClient;

  constructor(options?: ClientOptions) {
    this.uploadOptions = resolveUploadOptions(options);
    this.warningHandler =
      options?.warningHandler === undefined ? defaultWarningHandler : (options.warningHandler ?? undefined);
    this.#authToken = resolveAuthToken(options?.authToken, options?.apiKey);

    const baseUrl = options?.baseUrl?.trim() || readEnv(BASE_URL_ENVS) || DEFAULT_BASE_URL;
    this.baseUrl = baseUrl;

    // Explicit SSH gateway overrides disable automatic gateway discovery.
    const pinnedGateway = options?.gatewayAddress?.trim() || readEnv(GATEWAY_URL_ENVS) || "";
    this.gatewayAddress = pinnedGateway || deriveGatewayAddress(baseUrl);

    this.autoResume = options?.autoResume ?? true;
    this.dataPlaneReadyTimeoutMs =
      options?.dataPlaneReadyTimeoutMs && options.dataPlaneReadyTimeoutMs > 0
        ? options.dataPlaneReadyTimeoutMs
        : DEFAULT_DATA_PLANE_READY_TIMEOUT_MS;

    const sessionManager = options?.transport
      ? undefined
      : new DrainingHttp2SessionManager(
          baseUrl,
          KEEPALIVE_PING_OPTIONS,
          options?.rootCertificates !== undefined ? { ca: options.rootCertificates } : undefined,
        );
    this.sessionManager = sessionManager;
    void sessionManager?.connect().catch(() => {});
    const transport =
      options?.transport ??
      createGrpcTransport({
        baseUrl,
        interceptors: [createAuthInterceptor(this.#authToken)],
        sessionManager,
      });

    this.rpcClient = createClient(SandboxService, transport);
    this.sshGatewayClient = createClient(SSHGatewayClientService, transport);
    this.previewUrls = new PreviewUrlClient(this.rpcClient);
    this.registryCredentials = new RegistryCredentialClient(this.rpcClient);

    const sshOptions: SSHConnectOptions = {
      ...(options?.rootCertificates !== undefined ? { rootCertificates: options.rootCertificates } : {}),
      ...(pinnedGateway ? {} : { discoverGateway: (sid: string) => discoverSSHGatewayUrl(this.sshGatewayClient, sid) }),
    };
    this.sshOptions = Object.keys(sshOptions).length > 0 ? sshOptions : undefined;
  }

  toJSON(): { baseUrl: string; authToken: string } {
    return { baseUrl: this.baseUrl, authToken: "[REDACTED]" };
  }

  [inspectCustom](): string {
    return `TenkiSandbox { baseUrl: ${JSON.stringify(this.baseUrl)}, authToken: [REDACTED] }`;
  }

  // -- Sessions --

  private async verifyTailnetExposure(request: CreateSessionRequest, response: CreateSessionResponse): Promise<void> {
    if (
      request.tailnet?.exposedPorts.some(
        (port) =>
          !response.session?.tailnetStatus?.exposedPorts.some(
            (accepted) => accepted.port === port.port && accepted.protocol === port.protocol,
          ),
      )
    ) {
      try {
        await this.rpcClient.terminateSession(
          create(TerminateSessionRequestSchema, { sessionId: response.session!.id }),
          {
            timeoutMs: 10000,
          },
        );
      } catch (cause) {
        throw new Error(
          `session ${response.session!.id}: server did not acknowledge tailnet exposed ports; cleanup failed`,
          { cause },
        );
      }
      throw new Error("server does not support requested tailnet exposed ports; session terminated");
    }
  }

  // Unsupported APIs must release their allocation before exposing a handle.
  private async verifyPublicEgress(
    session: Session,
    requested: EgressPolicySpec["publicEgress"],
    credentials: InjectionCredentialMetadata[] | undefined,
    runtimeFailure: TemplateRuntimeFailedError | undefined,
  ): Promise<void> {
    if (publicEgressAcknowledged(requested, session.egress.publicEgress)) return;
    try {
      await session.close();
    } catch (error) {
      throw Object.assign(
        new Error("Server does not support public egress restrictions; session cleanup failed", {
          cause: error,
        }),
        credentials === undefined ? {} : { credentials },
        runtimeFailure === undefined ? {} : { runtimeFailure },
      );
    }
    throw Object.assign(
      new Error("Server does not support public egress restrictions", { cause: runtimeFailure }),
      credentials === undefined ? {} : { credentials },
      runtimeFailure === undefined ? {} : { runtimeFailure },
    );
  }

  private async verifyTailnetDNS(requested: boolean | undefined, response: CreateSessionResponse): Promise<void> {
    if (requested === undefined || response.session?.tailnetStatus?.acceptDns === requested) return;
    const error = new Error("API did not acknowledge managed tailnet DNS configuration");
    const sessionId = response.session?.id;
    if (!sessionId) throw error;
    try {
      await this.rpcClient.terminateSession(create(TerminateSessionRequestSchema, { sessionId }), {
        timeoutMs: 10000,
      });
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Managed tailnet DNS is unsupported and session cleanup failed");
    }
    throw error;
  }

  /**
   * cpuCores is 1-128 and memoryMb 256-524288 MiB (even); the workspace's size limit may be lower.
   * pauseRetentionMs must be at most the workspace's pause retention limit, which applies when it is unset or
   * not positive; a larger value is rejected.
   */
  async create(options?: CreateOptions): Promise<Session> {
    return (await this.createSession(undefined, options)).session;
  }

  async createWithInjectionCredentials(
    credentials: InjectionCredentialInput[],
    options?: CreateOptions,
  ): Promise<{ session: Session; credentials: InjectionCredentialMetadata[] }> {
    if (!Array.isArray(credentials)) throw new TypeError("credentials must be an array");
    return this.createSession(credentials, options);
  }

  private async createSession(
    credentials: InjectionCredentialInput[] | undefined,
    options?: CreateOptions,
  ): Promise<{ session: Session; credentials: InjectionCredentialMetadata[] }> {
    const req = create(CreateSessionRequestSchema, {
      ownerType: "SERVICE",
      ownerId: "self",
      name: options?.name ?? "",
      allowInbound: options?.allowInbound ?? true,
      allowOutbound: options?.allowOutbound ?? true,
      metadata: options?.metadata ?? {},
      tags: normalizeTags(options?.tags ?? []),
      env: { ...(options?.env ?? {}) },
      sshAuthorizedKeys: options?.sshAuthorizedKeys ?? [],
      enableOpencode: options?.enableOpenCode ?? false,
      cloneRepoUrl: options?.cloneRepoUrl ?? "",
      setupEnv: { ...(options?.setupEnv ?? {}) },
      setupSecrets: { ...(options?.setupSecrets ?? {}) },
      runtime: options?.directRuntime?.toDirectRuntimeProto(),
      secretOverrides: { ...(options?.secretOverrides ?? {}) },
      secretFiles: (options?.secretFiles ?? []).map(secretFileToProto),
      secretPolicies: [...(options?.secretPolicies ?? [])],
      egressPolicies: [...(options?.egressPolicies ?? [])],
    });

    if (!validSecretFiles(req.secretFiles, 0) || req.secretFiles.some((file) => file.format.case === "source")) {
      throw new Error("Invalid direct secret files; image source paths require a template build");
    }
    req.egress = sessionEgressPolicy(options ?? {});

    const image = registryRefOf(options?.image);
    const templateSpecId = options?.fromTemplateSpec ? resourceIdOf(options.fromTemplateSpec) : "";
    const snapshotId = options?.snapshotId?.trim() ?? "";
    const containerImage = containerImageOf(options?.containerImage);
    if ([image, snapshotId, templateSpecId, containerImage?.ref].filter(Boolean).length > 1) {
      throw new Error("Only one of image, containerImage, snapshotId, or fromTemplateSpec may be set");
    }
    const fromBaseImageSet = options?.fromBaseImage !== undefined;
    const fromBaseImage = typeof options?.fromBaseImage === "string" ? options.fromBaseImage.trim() : "";
    if (fromBaseImageSet && !isWellFormedBase(fromBaseImage)) {
      throw new Error("Not a valid sandbox base version");
    }
    if (fromBaseImageSet && (image || snapshotId || templateSpecId || containerImage)) {
      throw new Error("fromBaseImage cannot be combined with image, containerImage, snapshotId, or fromTemplateSpec");
    }
    const hasSource = Boolean(image || snapshotId || templateSpecId || containerImage);
    const cpuCores = options?.cpuCores ?? (hasSource ? undefined : DEFAULT_CPU_CORES);
    const memoryMb = options?.memoryMb ?? (hasSource ? undefined : DEFAULT_MEMORY_MB);
    const diskSizeGb = options?.diskSizeGb ?? (hasSource ? undefined : DEFAULT_DISK_SIZE_GB);
    validateCreateResources({ cpuCores, memoryMb, diskSizeGb });
    if (cpuCores != null) req.cpuCores = cpuCores;
    if (memoryMb != null) req.memoryMb = memoryMb;
    if (diskSizeGb != null) req.diskSizeGb = diskSizeGb;

    if (options?.maxDurationMs && options.maxDurationMs > 0) {
      req.maxDuration = durationFromMs(options.maxDurationMs);
    }
    if (options?.idleTimeoutMinutes != null) {
      warnIdleTimeoutDeprecated();
    }
    if (options?.pauseRetentionMs && options.pauseRetentionMs > 0) {
      req.pauseRetention = durationFromMs(options.pauseRetentionMs);
    }
    if (options?.sticky) {
      req.sticky = true;
    }
    const waitReady = options?.waitReady !== false;
    if (req.runtime && options?.fromTemplateSpec)
      throw new InvalidTemplateSpecError("directRuntime conflicts with fromTemplateSpec");
    const waitForRuntime = options?.waitForRuntime ?? false;
    // Wait client-side so WaitSession can expose the endpoint and prewarm the data plane during provision.
    req.waitReady = waitReady && waitForRuntime;
    req.waitForRuntime = waitForRuntime;

    if (image) {
      req.registryRef = image;
    } else if (snapshotId) {
      req.snapshotId = snapshotId;
    } else if (templateSpecId) {
      req.templateSpecId = templateSpecId;
    } else if (containerImage) {
      // The SDK waits on the build itself, so the create RPC never stays open for the whole build.
      req.containerImage = create(CreateSessionContainerImageSchema, {
        ref: containerImage.ref,
        credentialId: containerImage.credentialId,
        failIfNotReady: true,
      });
    }
    if (fromBaseImageSet) req.baseImageVersion = fromBaseImage;

    const workspaceId = options?.workspaceId?.trim();
    if (workspaceId) req.workspaceId = workspaceId;
    if (options?.disableTailnet && options?.tailnet)
      throw new TypeError("choose a Tailscale connection or disable Tailscale");
    req.disableTailnet = options?.disableTailnet ?? false;
    if (options?.tailnet) req.tailnet = tailnetAttachmentToProto(options.tailnet);

    if (options?.volumes?.length) {
      req.volumes = options.volumes.map((v) =>
        create(VolumeMountSchema, {
          volumeId: v.volumeId,
          mountPath: v.mountPath,
          readonly: v.readOnly ?? false,
        }),
      );
    }
    if (options?.storageMounts?.length) {
      req.storageMounts = options.storageMounts.map((mount) => storageMountSpecToProto(mount));
    }
    if (options?.disableStorageDefaults) {
      req.disableStorageDefaults = true;
    }
    if (options?.excludedDefaultMountIds?.length) {
      req.excludedDefaultMountIds = options.excludedDefaultMountIds.map((id) => id.trim());
    }

    if (options?.openCodeProvider) {
      if (options.openCodeProvider.apiKey) req.env["OPENCODE_API_KEY"] = options.openCodeProvider.apiKey;
      if (options.openCodeProvider.baseUrl) req.env["OPENCODE_PROVIDER_BASE_URL"] = options.openCodeProvider.baseUrl;
      if (options.openCodeProvider.npm) req.env["OPENCODE_PROVIDER_NPM"] = options.openCodeProvider.npm;
    }
    if (options?.githubToken?.trim()) {
      req.env["GH_TOKEN"] = options.githubToken.trim();
      req.env["GIT_TOKEN"] = options.githubToken.trim();
    }

    if (options?.githubTokenInjection) {
      const inputs = githubInjectionCredentials(options.githubToken ?? "");
      if (options.cloneRepoUrl) throw new Error("GitHub token injection requires cloning after creation");
      githubInjectionEnv(req.env);
      credentials = [...(credentials ?? []), ...inputs];
    }

    for (const target of Object.keys(req.runtime?.secretEnv ?? {})) {
      if (Object.hasOwn(req.env, target))
        throw new InvalidTemplateSpecError("secret target conflicts with session environment");
    }
    for (const target of Object.keys(req.runtime?.variableEnv ?? {})) {
      if (Object.hasOwn(req.env, target))
        throw new InvalidTemplateSpecError("variable target conflicts with session environment");
    }

    const credentialRequest =
      credentials === undefined
        ? undefined
        : create(CreateSessionWithInjectionCredentialsRequestSchema, {
            session: req,
            credentials: credentials.map(injectionInput),
          });
    let resp;
    let metadata: InjectionCredentialMetadata[] = [];
    const budget = options?.waitTimeoutMs;
    const imageDeadline = containerImage && budget !== undefined && budget > 0 ? Date.now() + budget : undefined;
    for (let attempt = 1; ; attempt++) {
      try {
        if (credentials === undefined) {
          resp =
            options?.publicEgress !== undefined
              ? (
                  await this.rpcClient.createSessionWithPublicEgress(
                    create(CreateSessionWithPublicEgressRequestSchema, { request: req }),
                  )
                ).response!
              : await this.rpcClient.createSession(req);
        } else {
          const result = await this.rpcClient.createSessionWithInjectionCredentials(credentialRequest!);
          resp = result.created!;
          metadata = result.credentials.map(injectionMetadata);
        }
        break;
      } catch (caught) {
        const pendingBuildId =
          containerImage && !containerImage.failIfNotReady && attempt < CONTAINER_IMAGE_CREATE_ATTEMPTS
            ? imageNotReadyBuildId(caught)
            : "";
        if (pendingBuildId) {
          const remaining =
            imageDeadline === undefined ? CONTAINER_IMAGE_BUILD_WAIT_TIMEOUT_MS : imageDeadline - Date.now();
          if (remaining <= 0) throw new DOMException("Image preparation timed out", "TimeoutError");
          await this.waitForTemplateBuild(pendingBuildId, {
            onEvent: containerImage?.onBuildEvent,
            signal: AbortSignal.timeout(Math.min(CONTAINER_IMAGE_BUILD_WAIT_TIMEOUT_MS, Math.ceil(remaining))),
          });
          continue;
        }
        const err = credentials === undefined ? caught : safeInjectionError(caught);
        const runtimeFailure = ConnectError.from(credentials === undefined ? err : (err as Error).cause).findDetails(
          TemplateRuntimeFailureSchema,
        )[0];
        if (runtimeFailure?.session) {
          const session = new Session(
            this.rpcClient,
            runtimeFailure.session,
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
          const failure = Object.assign(
            new TemplateRuntimeFailedError(runtimeFailure.reason || "template runtime failed", session, {
              cause: err instanceof Error ? err : undefined,
            }),
            credentials === undefined ? {} : { credentials: metadata },
          );
          await this.verifyPublicEgress(
            session,
            options?.publicEgress,
            credentials === undefined ? undefined : metadata,
            failure,
          );
          throw failure;
        }
        if (credentials !== undefined) throw err;
        throw mapError(err);
      }
    }

    await this.verifyTailnetExposure(req, resp);
    await this.verifyTailnetDNS(options?.tailnet?.acceptDns, resp);
    warmDataPlaneEndpoints(resp.dataPlaneWarmEndpoints);
    const warnings = sandboxWarningsFromProto(resp.warnings);
    // Match the Go SDK: skip data-plane config on terminal route failure so the first op fails fast instead of retrying a dead route for the whole readiness budget.
    const dataPlane =
      resp.routeStatus === DataPlaneRouteStatus.FAILED
        ? undefined
        : { endpoint: resp.dataPlaneEndpoint, credential: resp.credential, routeStatus: resp.routeStatus };
    const session = new Session(
      this.rpcClient,
      resp.session!,
      this.#authToken,
      this.gatewayAddress,
      this.sshOptions,
      this.dataPlaneReadyTimeoutMs,
      dataPlane,
      warnings,
      this.warningHandler,
      this.uploadOptions,
      this.autoResume,
    );
    await this.verifyPublicEgress(
      session,
      options?.publicEgress,
      credentials === undefined ? undefined : metadata,
      undefined,
    );
    emitWarnings(this.warningHandler, warnings);
    if (!waitReady) return { session, credentials: metadata };
    if (isReady(session.state)) return { session, credentials: metadata };
    if (isTerminal(session.state)) {
      const suffix = session.terminalError ? `: ${session.terminalError}` : "";
      throw new SessionTerminatedError(`session entered terminal state: ${session.state}${suffix}`);
    }
    try {
      await session.waitReady(
        options?.waitTimeoutMs ??
          (templateSpecId ? DEFAULT_TEMPLATE_SPEC_CREATE_TIMEOUT_MS : DEFAULT_SESSION_CREATE_TIMEOUT_MS),
      );
    } catch (waitErr) {
      if (isTerminal(session.state)) throw mapError(waitErr);
      throw Object.assign(
        new WaitReadyFailedError(`session ${session.id} created but not ready within wait budget`, session, {
          cause: waitErr instanceof Error ? waitErr : undefined,
        }),
        credentials === undefined ? {} : { credentials: metadata },
      );
    }
    return { session, credentials: metadata };
  }

  /** @deprecated Use {@link create}, which already waits for the session to be ready. */
  async createAndWait(options?: CreateOptions & { timeoutMs?: number }): Promise<Session> {
    const waitTimeoutMs =
      options?.timeoutMs ??
      options?.waitTimeoutMs ??
      (options?.fromTemplateSpec ? DEFAULT_TEMPLATE_SPEC_CREATE_TIMEOUT_MS : DEFAULT_SESSION_CREATE_TIMEOUT_MS);
    const session = await this.create({
      ...options,
      waitReady: true,
      waitTimeoutMs,
    });
    if (session.state !== "RUNNING") {
      try {
        await session.waitReady(waitTimeoutMs);
      } catch (waitErr) {
        if (isTerminal(session.state)) throw waitErr;
        throw new WaitReadyFailedError(`session ${session.id} created but not ready within wait budget`, session, {
          cause: waitErr instanceof Error ? waitErr : undefined,
        });
      }
    }
    return session;
  }

  async get(sessionId: string): Promise<Session> {
    try {
      const resp = await this.rpcClient.getSession(create(GetSessionRequestSchema, { sessionId }));
      return new Session(
        this.rpcClient,
        resp.session!,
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
    } catch (err) {
      throw mapError(err);
    }
  }

  async getSessionMetrics(sessionId: string, windowMs?: number): Promise<SessionMetrics> {
    const req = create(GetSessionMetricsRequestSchema, { sessionId: sessionId.trim() });
    if (windowMs !== undefined && windowMs !== 0) req.window = durationFromMs(windowMs);
    try {
      return sessionMetricsFromProto(await this.rpcClient.getSessionMetrics(req));
    } catch (err) {
      throw mapError(err);
    }
  }

  async getSessionCost(sessionId: string): Promise<SessionCost> {
    const id = sessionId.trim();
    try {
      const resp = await this.rpcClient.getSessionCost(create(GetSessionCostRequestSchema, { sessionId: id }));
      return sessionCostFromProto(resp.cost, id);
    } catch (err) {
      throw mapError(err);
    }
  }

  /** Returns the costs of up to 100 sessions in `options.workspaceId`, or in the API key's workspace when omitted. */
  async batchGetSessionCosts(sessionIds: string[], options?: WorkspaceScopeOptions): Promise<SessionCostBatch> {
    const req = create(BatchGetSessionCostsRequestSchema, {
      workspaceId: workspaceScope(options),
      sessionIds: sessionIds.map((id) => id.trim()),
    });
    try {
      return sessionCostBatchFromProto(await this.rpcClient.batchGetSessionCosts(req));
    } catch (err) {
      throw mapError(err);
    }
  }

  async list(options?: ListOptions): Promise<Session[]> {
    try {
      const sessions: Session[] = [];
      let pageToken = "";
      do {
        const req = create(ListWorkspaceSandboxesRequestSchema, {
          workspaceId: options?.workspaceId,
          pageSize: automaticPageSize(),
          pageToken,
          tags: normalizeTags(options?.tags ?? []),
          includeTerminated: options?.includeTerminated ?? false,
        });
        if (options?.sticky !== undefined) req.sticky = options.sticky;
        const resp = await this.rpcClient.listWorkspaceSandboxes(req);
        sessions.push(
          ...(resp.sessions ?? []).map(
            (s) =>
              new Session(
                this.rpcClient,
                s,
                this.#authToken,
                this.gatewayAddress,
                this.sshOptions,
                this.dataPlaneReadyTimeoutMs,
                undefined,
                [],
                this.warningHandler,
                this.uploadOptions,
                this.autoResume,
              ),
          ),
        );
        pageToken = advancePageToken(pageToken, resp.nextPageToken);
      } while (pageToken);
      return sessions;
    } catch (err) {
      throw mapError(err);
    }
  }

  /**
   * Current usage vs. limits for a workspace — concurrent vCPUs and memory,
   * storage, etc. Each entry carries `current` and an optional `max`. Look up
   * the `"max_concurrent_vcpus"` and `"max_concurrent_memory"` keys to check the
   * shared compute quota before creating a session, so the UI can surface a
   * "limit reached" state up front instead of letting the create fail.
   * `"max_concurrent_jobs"` is still returned for older clients.
   */
  async getUsage(): Promise<WorkspaceUsageLimit[]> {
    try {
      const req = create(GetWorkspaceSandboxUsageRequestSchema, {});
      const resp = await this.rpcClient.getWorkspaceSandboxUsage(req);
      return (resp.limits ?? []).map(workspaceUsageLimitFromProto);
    } catch (err) {
      throw mapError(err);
    }
  }

  async updateSession(sessionId: string, options: UpdateSessionOptions): Promise<Session> {
    validateUpdateMaxDurationMs(options.maxDurationMs, options.sticky);
    const req = create(UpdateSessionRequestSchema, { sessionId: sessionId.trim() });
    if (options.name !== undefined) req.name = options.name;
    if (options.tags !== undefined) {
      const normalized = normalizeTags(options.tags);
      if (normalized.length === 0) {
        req.clearTags = true;
      } else {
        req.tags = normalized;
      }
    }
    if (options.sticky !== undefined) req.sticky = options.sticky;
    if (options.maxDurationMs !== undefined) {
      req.maxDuration = durationFromMs(options.maxDurationMs);
    }
    let resp;
    try {
      resp = await this.rpcClient.updateSession(req);
    } catch (err) {
      throw mapError(err);
    }
    const warnings = sandboxWarningsFromProto(resp.warnings);
    const session = new Session(
      this.rpcClient,
      resp.session!,
      this.#authToken,
      this.gatewayAddress,
      this.sshOptions,
      this.dataPlaneReadyTimeoutMs,
      undefined,
      warnings,
      this.warningHandler,
      this.uploadOptions,
      this.autoResume,
    );
    emitWarnings(this.warningHandler, warnings);
    return session;
  }

  // -- Snapshots --

  async createSnapshot(sessionId: string, options?: CreateSnapshotOptions): Promise<Snapshot> {
    const req = create(CreateSnapshotRequestSchema, { sessionId });
    if (options?.name?.trim()) req.name = options.name.trim();
    if (options?.expiresAt) {
      req.expiresAt = timestampFromDate(options.expiresAt);
    }
    req.async = options?.async ?? false;
    try {
      const resp = await this.rpcClient.createSnapshot(req);
      return snapshotFromProto(resp.snapshot!);
    } catch (err) {
      throw mapError(err);
    }
  }

  async createSnapshotAsync(sessionId: string, options?: CreateSnapshotOptions): Promise<Snapshot> {
    return this.createSnapshot(sessionId, { ...options, async: true });
  }

  async createSnapshotAndWait(
    sessionId: string,
    options?: CreateSnapshotOptions & { timeoutMs?: number },
  ): Promise<Snapshot> {
    // Submit asynchronously so a slow capture cannot outlive a gateway timeout.
    const snap = await this.createSnapshot(sessionId, { ...options, async: true });
    return this.waitSnapshotReady(snap.id, options?.timeoutMs ?? DEFAULT_SNAPSHOT_CREATE_TIMEOUT_MS);
  }

  async getSnapshot(snapshotId: string): Promise<Snapshot> {
    try {
      const resp = await this.rpcClient.getSnapshot(
        create(GetSnapshotRequestSchema, { snapshotId: snapshotId.trim() }),
      );
      return snapshotFromProto(resp.snapshot!);
    } catch (err) {
      throw mapError(err);
    }
  }

  async getSnapshotDownloadURL(snapshotId: string): Promise<SnapshotDownloadURL> {
    try {
      const resp = await this.rpcClient.getSnapshotDownloadURL(
        create(GetSnapshotDownloadURLRequestSchema, {
          snapshotId: snapshotId.trim(),
        }),
      );
      return {
        url: resp.url,
        expiresAt: resp.expiresAt ? timestampDate(resp.expiresAt) : undefined,
      };
    } catch (err) {
      throw mapError(err);
    }
  }

  async listSnapshots(options?: WorkspaceScopeOptions): Promise<Snapshot[]> {
    try {
      const snapshots: Snapshot[] = [];
      let pageToken = "";
      do {
        const resp = await this.rpcClient.listWorkspaceSnapshots(
          create(ListWorkspaceSnapshotsRequestSchema, {
            workspaceId: options?.workspaceId,
            pageSize: automaticPageSize(),
            pageToken,
          }),
        );
        snapshots.push(...(resp.snapshots ?? []).map(snapshotFromProto));
        pageToken = advancePageToken(pageToken, resp.nextPageToken);
      } while (pageToken);
      return snapshots;
    } catch (err) {
      throw mapError(err);
    }
  }

  async listSessionSnapshots(sessionId: string): Promise<Snapshot[]> {
    try {
      const snapshots: Snapshot[] = [];
      let pageToken = "";
      do {
        const resp = await this.rpcClient.listSessionSnapshots(
          create(ListSessionSnapshotsRequestSchema, {
            sessionId: sessionId.trim(),
            pageSize: automaticPageSize(),
            pageToken,
          }),
        );
        snapshots.push(...(resp.snapshots ?? []).map(snapshotFromProto));
        pageToken = advancePageToken(pageToken, resp.nextPageToken);
      } while (pageToken);
      return snapshots;
    } catch (err) {
      throw mapError(err);
    }
  }

  async listDanglingSnapshots(): Promise<Snapshot[]> {
    try {
      const snapshots: Snapshot[] = [];
      let pageToken = "";
      do {
        const resp = await this.rpcClient.listDanglingSnapshots(
          create(ListDanglingSnapshotsRequestSchema, { pageSize: automaticPageSize(), pageToken }),
        );
        snapshots.push(...(resp.snapshots ?? []).map(snapshotFromProto));
        pageToken = advancePageToken(pageToken, resp.nextPageToken);
      } while (pageToken);
      return snapshots;
    } catch (err) {
      throw mapError(err);
    }
  }

  async deleteSnapshot(snapshotId: string): Promise<Snapshot> {
    try {
      const resp = await this.rpcClient.deleteSnapshot(create(DeleteSnapshotRequestSchema, { snapshotId }));
      return snapshotFromProto(resp.snapshot!);
    } catch (err) {
      throw mapError(err);
    }
  }

  async updateSnapshot(snapshotId: string, options: UpdateSnapshotOptions): Promise<Snapshot> {
    const req = create(UpdateSnapshotRequestSchema, { snapshotId: snapshotId.trim() });
    if (options.name !== undefined) req.name = options.name;
    if (options.clearExpiresAt) req.clearExpiresAt = true;
    if (options.expiresAt) req.expiresAt = timestampFromDate(options.expiresAt);
    if (options.tags !== undefined) {
      const normalized = normalizeTags(options.tags);
      if (normalized.length === 0) {
        req.clearTags = true;
      } else {
        req.tags = normalized;
      }
    }
    try {
      const resp = await this.rpcClient.updateSnapshot(req);
      return snapshotFromProto(resp.snapshot!);
    } catch (err) {
      throw mapError(err);
    }
  }

  async waitSnapshotReady(snapshotId: string, timeoutMs?: number, signal?: AbortSignal): Promise<Snapshot> {
    return pollSnapshotReady((id) => this.getSnapshot(id), snapshotId, timeoutMs, signal);
  }

  /** Resolves once the snapshot's upload to durable storage is complete; a registry publish needs that. */
  async waitForSnapshotDurable(snapshotId: string, timeoutMs?: number, signal?: AbortSignal): Promise<Snapshot> {
    const started = Date.now();
    const deadline = started + (timeoutMs ?? DEFAULT_SNAPSHOT_CREATE_TIMEOUT_MS);
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      const snap = await this.getSnapshot(snapshotId).catch((err: unknown) => {
        const retryable = err instanceof SnapshotNotFoundError && Date.now() - started < SNAPSHOT_NOT_FOUND_GRACE_MS;
        if (!retryable) throw err;
        return undefined;
      });
      if (snap && snapshotIsDurable(snap)) return snap;
      await sleep(SNAPSHOT_DURABLE_POLL_INTERVAL_MS, signal);
    }
    throw new SnapshotWaitTimeoutError(
      `timeout waiting for snapshot ${snapshotId} to become durable; call waitForSnapshotDurable("${snapshotId}") to keep waiting`,
    );
  }

  /** Credentials go to Luxor Secrets (s3_storage scope); the connection keeps only their names. */
  async createStorageConnection(options: {
    /** Defaults to the workspace of a workspace API key. */
    workspaceId?: string;
    name: string;
    provider: StorageProvider;
    /** May be empty for AWS_S3 (derived from region) and GCS. */
    endpoint?: string;
    bucket: string;
    region?: string;
    authMethod: StorageAuthMethod;
    defaultAccess: StorageAccess;
    credentials: StorageConnectionCredentials;
  }): Promise<StorageConnection> {
    try {
      const resp = await this.rpcClient.createStorageConnection(
        create(CreateStorageConnectionRequestSchema, {
          workspaceId: options.workspaceId?.trim() ?? "",
          name: options.name.trim(),
          provider: storageProviderToProto(options.provider),
          endpoint: options.endpoint?.trim() ?? "",
          bucket: options.bucket.trim(),
          region: options.region?.trim() ?? "",
          authMethod: storageAuthMethodToProto(options.authMethod),
          defaultAccess: storageAccessToProto(options.defaultAccess),
          credentials: storageCredentialsToProto(options.credentials),
        }),
      );
      return storageConnectionFromProto(resp.connection!);
    } catch (err) {
      throw mapError(err);
    }
  }

  /** Lists the connections of `workspaceId`, or of the API key's workspace when omitted. */
  async listStorageConnections(workspaceId = ""): Promise<StorageConnectionList> {
    try {
      const resp = await this.rpcClient.listStorageConnections(
        create(ListStorageConnectionsRequestSchema, { workspaceId: workspaceId.trim() }),
      );
      return {
        connections: (resp.connections ?? []).map(storageConnectionFromProto),
        oidcIssuer: resp.oidcIssuer,
        oidcAudience: resp.oidcAudience,
      };
    } catch (err) {
      throw mapError(err);
    }
  }

  async updateStorageConnection(
    connectionId: string,
    options: {
      expectedRevision: bigint;
      name?: string;
      endpoint?: string;
      region?: string;
      defaultAccess?: StorageAccess;
      credentials?: StorageConnectionCredentials;
    },
  ): Promise<StorageConnection> {
    try {
      const resp = await this.rpcClient.updateStorageConnection(
        create(UpdateStorageConnectionRequestSchema, {
          connectionId,
          name: options.name?.trim(),
          endpoint: options.endpoint?.trim(),
          region: options.region?.trim(),
          defaultAccess: options.defaultAccess ? storageAccessToProto(options.defaultAccess) : undefined,
          credentials: storageCredentialsToProto(options.credentials),
          expectedRevision: options.expectedRevision,
        }),
      );
      return storageConnectionFromProto(resp.connection!);
    } catch (err) {
      throw mapError(err);
    }
  }

  async deleteStorageConnection(connectionId: string, expectedRevision: bigint): Promise<void> {
    try {
      await this.rpcClient.deleteStorageConnection(
        create(DeleteStorageConnectionRequestSchema, { connectionId, expectedRevision }),
      );
    } catch (err) {
      throw mapError(err);
    }
  }

  async testStorageConnection(connectionId: string): Promise<StorageConnectionTest> {
    try {
      const resp = await this.rpcClient.testStorageConnection(
        create(TestStorageConnectionRequestSchema, { connectionId }),
      );
      return {
        reachable: resp.reachable,
        reason: storageTestReasonFromProto(resp.reason),
        message: resp.errorMessage,
      };
    } catch (err) {
      throw mapError(err);
    }
  }

  /** The workspace's default base; an empty workspaceId uses the API key's workspace. */
  async getBaseImageDefaults(workspaceId = ""): Promise<BaseImageDefaults> {
    try {
      const resp = await this.rpcClient.getBaseImageDefaults(
        create(GetBaseImageDefaultsRequestSchema, { workspaceId: workspaceId.trim() }),
      );
      return baseImageDefaultsFromProto(resp.defaults, resp.warnings);
    } catch (err) {
      throw mapError(err);
    }
  }

  async getStorageDefaults(workspaceId = ""): Promise<StorageDefaults> {
    try {
      const resp = await this.rpcClient.getStorageDefaults(
        create(GetStorageDefaultsRequestSchema, { workspaceId: workspaceId.trim() }),
      );
      return storageDefaultsFromProto(resp.defaults);
    } catch (err) {
      throw mapError(err);
    }
  }

  /** Replaces the workspace's default mounts; pass the revision you read (0 before the first save). */
  async saveStorageDefaults(defaults: StorageDefaults, expectedRevision: number): Promise<StorageDefaults> {
    try {
      const resp = await this.rpcClient.saveStorageDefaults(
        create(SaveStorageDefaultsRequestSchema, {
          defaults: create(StorageDefaultsSchema, {
            workspaceId: defaults.workspaceId.trim(),
            mounts: defaults.mounts.map(storageDefaultMountToProto),
          }),
          expectedRevision,
        }),
      );
      return storageDefaultsFromProto(resp.defaults);
    } catch (err) {
      throw mapError(err);
    }
  }

  // -- Egress policies --

  /** Saves spec under name in the workspace; the server checks it like an inline session policy. */
  async createEgressPolicy(
    name: string,
    spec: EgressPolicySpec,
    options?: WorkspaceScopeOptions,
  ): Promise<EgressPolicy> {
    const egress = egressPolicySpecToProto(spec);
    try {
      const request = create(CreateEgressPolicyRequestSchema, { workspaceId: workspaceScope(options), name, egress });
      const resp =
        spec.publicEgress !== undefined
          ? (
              await this.rpcClient.createEgressPolicyWithPublicEgress(
                create(CreateEgressPolicyWithPublicEgressRequestSchema, { request }),
              )
            ).response!
          : await this.rpcClient.createEgressPolicy(request);
      const policy = egressPolicyFromMessage(resp.policy);
      if (!publicEgressAcknowledged(spec.publicEgress, policy.egress.publicEgress))
        throw new Error("Server does not support public egress restrictions");
      return policy;
    } catch (err) {
      throw mapError(err);
    }
  }

  /** Replaces the policy body when expectedRevision is current; existing sessions keep the policy they were created with. */
  async updateEgressPolicy(
    nameOrId: string,
    expectedRevision: number,
    spec: EgressPolicySpec,
    options?: WorkspaceScopeOptions,
  ): Promise<EgressPolicy> {
    const egress = egressPolicySpecToProto(spec);
    try {
      const request = create(UpdateEgressPolicyRequestSchema, {
        workspaceId: workspaceScope(options),
        policyId: nameOrId,
        expectedRevision,
        egress,
      });
      const resp =
        spec.publicEgress !== undefined
          ? (
              await this.rpcClient.updateEgressPolicyWithPublicEgress(
                create(UpdateEgressPolicyWithPublicEgressRequestSchema, { request }),
              )
            ).response!
          : await this.rpcClient.updateEgressPolicy(request);
      const policy = egressPolicyFromMessage(resp.policy);
      if (!publicEgressAcknowledged(spec.publicEgress, policy.egress.publicEgress))
        throw new Error("Server does not support public egress restrictions");
      return policy;
    } catch (err) {
      throw mapError(err);
    }
  }

  async getEgressPolicy(nameOrId: string, options?: WorkspaceScopeOptions): Promise<EgressPolicy> {
    try {
      const resp = await this.rpcClient.getEgressPolicy(
        create(GetEgressPolicyRequestSchema, { workspaceId: workspaceScope(options), policyId: nameOrId }),
      );
      return egressPolicyFromMessage(resp.policy);
    } catch (err) {
      throw mapError(err);
    }
  }

  /** Returns every live policy in the workspace, ordered by name. */
  async listEgressPolicies(options?: WorkspaceScopeOptions): Promise<EgressPolicy[]> {
    try {
      const policies: EgressPolicy[] = [];
      let cursor = "";
      do {
        const resp = await this.rpcClient.listEgressPolicies(
          create(ListEgressPoliciesRequestSchema, {
            workspaceId: workspaceScope(options),
            pageSize: automaticPageSize(),
            cursor,
          }),
        );
        policies.push(...resp.policies.map(egressPolicyFromMessage));
        cursor = advancePageToken(cursor, resp.nextCursor);
      } while (cursor);
      return policies;
    } catch (err) {
      throw mapError(err);
    }
  }

  /** Soft-deletes the policy when expectedRevision is current; sessions that pinned it keep their merged policy. */
  async deleteEgressPolicy(
    nameOrId: string,
    expectedRevision: number,
    options?: WorkspaceScopeOptions,
  ): Promise<EgressPolicy> {
    try {
      const resp = await this.rpcClient.deleteEgressPolicy(
        create(DeleteEgressPolicyRequestSchema, {
          workspaceId: workspaceScope(options),
          policyId: nameOrId,
          expectedRevision,
        }),
      );
      return egressPolicyFromMessage(resp.policy);
    } catch (err) {
      throw mapError(err);
    }
  }

  // -- Volumes --

  async createVolume(options: CreateVolumeOptions): Promise<Volume> {
    const req = create(CreateVolumeRequestSchema, {
      name: options.name,
      sizeBytes: BigInt(options.sizeBytes),
    });
    if (options.workspaceId?.trim()) req.workspaceId = options.workspaceId.trim();
    try {
      const resp = await this.rpcClient.createVolume(req);
      return volumeFromProto(resp.volume!);
    } catch (err) {
      throw mapError(err);
    }
  }

  async getVolume(volumeId: string): Promise<Volume> {
    try {
      const resp = await this.rpcClient.getVolume(create(GetVolumeRequestSchema, { volumeId }));
      return volumeFromProto(resp.volume!, resp.activeAttachments);
    } catch (err) {
      throw mapError(err);
    }
  }

  async listVolumes(options?: WorkspaceScopeOptions): Promise<Volume[]> {
    try {
      const volumes: Volume[] = [];
      let pageToken = "";
      do {
        const resp = await this.rpcClient.listVolumes(
          create(ListVolumesRequestSchema, {
            workspaceId: options?.workspaceId,
            pageSize: automaticPageSize(),
            pageToken,
          }),
        );
        volumes.push(...(resp.volumes ?? []).map((v) => volumeFromProto(v)));
        pageToken = advancePageToken(pageToken, resp.nextPageToken);
      } while (pageToken);
      return volumes;
    } catch (err) {
      throw mapError(err);
    }
  }

  async deleteVolume(volumeId: string, signal?: AbortSignal): Promise<void> {
    const maxElapsedMs = 60_000;
    const start = Date.now();
    let backoffMs = 1_000;

    for (;;) {
      signal?.throwIfAborted();
      try {
        await this.rpcClient.deleteVolume(create(DeleteVolumeRequestSchema, { volumeId }));
        return;
      } catch (err) {
        const mapped = mapError(err);
        if (!(mapped instanceof VolumeSyncPendingError) || Date.now() - start >= maxElapsedMs) {
          throw mapped;
        }
        await sleep(backoffMs, signal);
        if (backoffMs < 10_000) backoffMs *= 2;
      }
    }
  }

  async resizeVolume(volumeId: string, newSizeBytes: number): Promise<Volume> {
    try {
      const resp = await this.rpcClient.resizeVolume(
        create(ResizeVolumeRequestSchema, {
          volumeId,
          newSizeBytes: BigInt(newSizeBytes),
        }),
      );
      return volumeFromProto(resp.volume!);
    } catch (err) {
      throw mapError(err);
    }
  }

  async updateVolume(volumeId: string, options: UpdateVolumeOptions): Promise<Volume> {
    const req = create(UpdateVolumeRequestSchema, { volumeId: volumeId.trim() });
    if (options.name !== undefined) req.name = options.name;
    if (options.tags !== undefined) {
      const normalized = normalizeTags(options.tags);
      if (normalized.length === 0) {
        req.clearTags = true;
      } else {
        req.tags = normalized;
      }
    }
    try {
      const resp = await this.rpcClient.updateVolume(req);
      return volumeFromProto(resp.volume!);
    } catch (err) {
      throw mapError(err);
    }
  }

  async waitVolumeReady(volumeId: string, timeoutMs?: number, signal?: AbortSignal): Promise<Volume> {
    const deadline = Date.now() + (timeoutMs ?? 60_000);
    let attempt = 0;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      const vol = await this.getVolume(volumeId);
      if (volumeIsReady(vol.state)) return vol;
      if (volumeIsTerminal(vol.state)) {
        throw new Error(`volume entered terminal state: ${vol.state}`);
      }
      await sleep(pollBackoffMs(attempt), signal);
      attempt++;
    }
    throw new Error(`timeout waiting for volume ${volumeId} to become ready`);
  }

  // -- Registry --

  async listRegistryImages(options?: RegistryListOptions): Promise<RegistryListResult> {
    const req = create(ListRegistryImagesRequestSchema, {
      labels: cleanStrings(options?.labels ?? []),
    });
    if (options?.workspace?.trim()) req.workspaceSlug = options.workspace.trim();
    if (options?.nameSubstring?.trim()) req.nameSubstring = options.nameSubstring.trim();
    if (options?.kind) req.kind = registryKindToProto(options.kind);
    if (options?.sort) req.sortBy = registrySortToProto(options.sort);
    if (options?.pageSize && options.pageSize > 0) req.pageSize = options.pageSize;
    if (options?.cursor?.trim()) req.cursor = options.cursor.trim();

    try {
      const resp = await this.rpcClient.listRegistryImages(req);
      return {
        images: (resp.images ?? []).map(registryImageSummaryFromProto),
        nextCursor: resp.nextCursor,
      };
    } catch (err) {
      throw mapError(err);
    }
  }

  async getRegistryImage(imageOrId: string, options?: RegistryLookupOptions): Promise<RegistryImageDetail> {
    const value = imageOrId.trim();
    const req = create(GetRegistryImageRequestSchema, {});
    if (options?.workspaceId?.trim()) req.workspaceId = options.workspaceId.trim();
    if (looksLikeUUID(value)) {
      req.imageId = value;
    } else {
      req.ref = value;
    }

    try {
      const resp = await this.rpcClient.getRegistryImage(req);
      return registryImageDetailFromProto(resp.detail);
    } catch (err) {
      throw mapError(err);
    }
  }

  async resolveRegistryRef(image: string, options?: RegistryLookupOptions): Promise<ResolvedRegistryRef> {
    const ref = image.trim();
    try {
      const resp = await this.rpcClient.resolveRegistryRef(
        create(ResolveRegistryRefRequestSchema, { ref, workspaceId: options?.workspaceId?.trim() }),
      );
      return resolvedRegistryRefFromProto(resp.resolved);
    } catch (err) {
      throw mapError(err);
    }
  }

  async publishRegistryImage(options: RegistryPublishOptions): Promise<RegistryPublishResult> {
    const req = create(PublishRegistryImageRequestSchema, {
      labels: cleanStrings(options.labels ?? []),
    });
    if (options.imageId?.trim()) req.imageId = options.imageId.trim();
    if (options.image?.trim()) req.ref = options.image.trim();
    if (options.workspaceId?.trim()) req.workspaceId = options.workspaceId.trim();
    if (options.name?.trim()) req.name = options.name.trim();
    if (options.fromTemplateId?.trim()) {
      req.kind = registryKindToProto("template");
      req.sourceTemplateId = options.fromTemplateId.trim();
    } else if (options.fromSnapshotId?.trim()) {
      req.kind = registryKindToProto("snapshot");
      req.snapshotId = options.fromSnapshotId.trim();
    }
    if (options.tag?.trim()) req.tag = options.tag.trim();
    if (options.visibility) req.visibility = registryVisibilityToProto(options.visibility);
    if (options.title?.trim()) req.title = options.title.trim();
    if (options.description?.trim()) req.description = options.description.trim();

    try {
      const resp = await this.rpcClient.publishRegistryImage(req);
      return {
        image: resp.image ? registryImageFromProto(resp.image) : undefined,
        tag: registryTagFromProto(resp.tag),
        snapshotId: resp.snapshotId,
        digestRef: resp.digestRef,
      };
    } catch (err) {
      throw mapError(err);
    }
  }

  async unpublishRegistryImage(imageOrId: string): Promise<RegistryImage> {
    const value = stripRegistryTag(imageOrId.trim());
    const req = create(SetRegistryImageVisibilityRequestSchema, {
      visibility: registryVisibilityToProto("private"),
    });
    if (looksLikeUUID(value)) {
      req.imageId = value;
    } else {
      req.ref = value;
    }

    try {
      const resp = await this.rpcClient.setRegistryImageVisibility(req);
      return registryImageFromProto(resp.image!);
    } catch (err) {
      throw mapError(err);
    }
  }

  async deleteRegistryImage(imageOrId: string, reason?: string): Promise<RegistryDeleteResult> {
    const value = imageOrId.trim();
    const req = create(DeleteRegistryImageRequestSchema, {});
    if (looksLikeUUID(value)) req.imageId = value;
    else req.ref = value;
    if (reason?.trim()) req.reason = reason.trim();

    try {
      const resp = await this.rpcClient.deleteRegistryImage(req);
      return {
        image: resp.image ? registryImageFromProto(resp.image) : undefined,
        revokedTokenCount: resp.revokedTokenCount,
        revokedGrantCount: resp.revokedGrantCount,
      };
    } catch (err) {
      throw mapError(err);
    }
  }

  async deleteRegistryImageVersion(imageId: string, snapshotId: string): Promise<RegistryVersionDeleteResult> {
    const req = create(DeleteRegistryImageVersionRequestSchema, {
      imageId: imageId.trim(),
      snapshotId: snapshotId.trim(),
    });

    try {
      const resp = await this.rpcClient.deleteRegistryImageVersion(req);
      return {
        imageId: resp.imageId,
        snapshotId: resp.snapshotId,
      };
    } catch (err) {
      throw mapError(err);
    }
  }

  async shareImage(imageOrId: string, options: RegistryShareOptions): Promise<RegistryShareResult> {
    const value = imageOrId.trim();
    const req = create(ShareImageRequestSchema, {
      targetWorkspaceId: options.targetWorkspaceId?.trim() ?? "",
    });
    if (looksLikeUUID(value)) req.imageId = value;
    else req.imageRef = value;
    if (options.tag?.trim()) req.tag = options.tag.trim();
    if (options.snapshotId?.trim()) req.snapshotId = options.snapshotId.trim();
    try {
      const resp = await this.rpcClient.shareImage(req);
      return {
        image: resp.image ? registryImageFromProto(resp.image) : undefined,
        currentSnapshotId: resp.currentSnapshotId,
        digestRef: resp.digestRef,
        grant: registryShareGrantFromProto(resp.grant),
      };
    } catch (err) {
      throw mapError(err);
    }
  }

  async revokeRegistryShareGrant(grantId: string, reason?: string): Promise<RegistryShareGrant | undefined> {
    const req = create(RevokeRegistryShareGrantRequestSchema, { grantId: grantId.trim() });
    if (reason?.trim()) req.reason = reason.trim();
    try {
      const resp = await this.rpcClient.revokeRegistryShareGrant(req);
      return registryShareGrantFromProto(resp.grant);
    } catch (err) {
      throw mapError(err);
    }
  }

  async listRegistryShareGrants(imageOrId: string): Promise<RegistryShareGrant[]> {
    const value = imageOrId.trim();
    const req = create(ListRegistryShareGrantsRequestSchema, {});
    if (looksLikeUUID(value)) req.imageId = value;
    else req.ref = value;
    try {
      const resp = await this.rpcClient.listRegistryShareGrants(req);
      return (resp.grants ?? []).map((grant) => registryShareGrantFromProto(grant)!);
    } catch (err) {
      throw mapError(err);
    }
  }

  async unshareRegistryImage(imageOrId: string, reason?: string): Promise<RegistryUnshareResult> {
    const value = imageOrId.trim();
    const req = create(UnshareRegistryImageRequestSchema, {});
    if (looksLikeUUID(value)) req.imageId = value;
    else req.ref = value;
    if (reason?.trim()) req.reason = reason.trim();
    try {
      const resp = await this.rpcClient.unshareRegistryImage(req);
      return {
        image: resp.image ? registryImageFromProto(resp.image) : undefined,
        revokedTokenCount: resp.revokedTokenCount,
        revokedGrantCount: resp.revokedGrantCount,
      };
    } catch (err) {
      throw mapError(err);
    }
  }

  // -- Templates --

  async createTemplate(options: CreateTemplateOptions): Promise<Template> {
    if (options.spec) {
      assertNoLegacyTemplateFields(options, [
        "baseImageId",
        "setupScript",
        "startCmd",
        "env",
        "resources",
        "parentTemplateId",
        "parentImage",
      ]);
      assertValidTemplateSpec(options.spec);
    }
    const req = create(CreateTemplateRequestSchema, {
      name: options.name,
      baseImageId: options.baseImageId ?? "",
      setupScript: options.setupScript ?? "",
      envVars: options.env ?? {},
      tags: normalizeTags(options.tags ?? []),
    });
    if (options.workspaceId?.trim()) req.workspaceId = options.workspaceId.trim();
    if (options.spec) {
      req.builderSpec = (await this.withUploadedLocalContext(options.spec, req.workspaceId)).toProto();
    }
    if (options.parentTemplateId?.trim()) {
      req.parentTemplateId = options.parentTemplateId.trim();
    }
    if (options.parentImage?.trim()) {
      req.parentImage = options.parentImage.trim();
    }
    if (options.startCmd != null) req.startCmd = options.startCmd;
    if (options.resources) {
      validateTemplateResources(options.resources);
      req.resources = create(TemplateResourcesSchema, {
        cpuCores: options.resources.cpuCores ?? 0,
        memoryMb: options.resources.memoryMb ?? 0,
        diskSizeGb: options.resources.diskSizeGb ?? 0,
      });
    }
    try {
      const resp = await this.rpcClient.createTemplate(req);
      const warnings = templateWarningsFromProto(resp.warnings);
      emitWarnings(this.warningHandler, warnings);
      return { ...templateFromProto(resp.template!), warnings };
    } catch (err) {
      throw mapTemplateSpecError(err);
    }
  }

  /**
   * Archives a local directory and uploads it as a build context, skipping the upload when the workspace already has
   * an identical archive. Omitted paths archive the whole directory.
   */
  async uploadTemplateContext(local: LocalContext, options?: WorkspaceScopeOptions): Promise<TemplateContextArchive> {
    return uploadTemplateContext(
      this.rpcClient,
      { ...local, paths: local.paths?.length ? [...local.paths] : ["."] },
      options?.workspaceId?.trim() ?? "",
    );
  }

  /** Uploads the spec's local context, if any, and points the spec at the uploaded archive. */
  private async withUploadedLocalContext(spec: TemplateSpec, workspaceId: string): Promise<TemplateSpec> {
    const local = spec.localContextToUpload();
    if (!local) return spec;
    const archive = await uploadTemplateContext(this.rpcClient, local, workspaceId, spec.toProto().dockerfile);
    return spec.withUploadedContext(archive.sha256);
  }

  async getTemplate(template: Template | string): Promise<Template> {
    try {
      const resp = await this.rpcClient.getTemplate(
        create(GetTemplateRequestSchema, { templateId: resourceIdOf(template) }),
      );
      return templateFromProto(resp.template!);
    } catch (err) {
      throw mapError(err);
    }
  }

  async listTemplates(options?: ListOptions): Promise<Template[]> {
    try {
      const templates: Template[] = [];
      let pageToken = "";
      do {
        const resp = await this.rpcClient.listTemplates(
          create(ListTemplatesRequestSchema, {
            workspaceId: options?.workspaceId,
            pageSize: automaticPageSize(),
            pageToken,
            tags: normalizeTags(options?.tags ?? []),
          }),
        );
        templates.push(...(resp.templates ?? []).map(templateFromProto));
        pageToken = advancePageToken(pageToken, resp.nextPageToken);
      } while (pageToken);
      return templates;
    } catch (err) {
      throw mapError(err);
    }
  }

  async updateTemplate(template: Template | string, options: UpdateTemplateOptions): Promise<Template> {
    if (options.spec) {
      assertNoLegacyTemplateFields(options, ["baseImageId", "setupScript", "startCmd", "env", "resources"]);
      assertValidTemplateSpec(options.spec);
    }
    const req = create(UpdateTemplateRequestSchema, {
      templateId: resourceIdOf(template),
    });
    if (options.spec) {
      let spec = options.spec;
      if (spec.localContextToUpload()) {
        const workspaceId = (await this.getTemplate(req.templateId)).workspaceId;
        spec = await this.withUploadedLocalContext(spec, workspaceId);
      }
      req.builderSpec = spec.toProto();
    }
    if (options.name != null) req.name = options.name;
    if (options.baseImageId != null) req.baseImageId = options.baseImageId;
    if (options.setupScript != null) req.setupScript = options.setupScript;
    if (options.startCmd != null) req.startCmd = options.startCmd;
    if (options.env != null) req.envVars = { ...options.env };
    if (options.tags != null) {
      const normalized = normalizeTags(options.tags);
      if (normalized.length === 0) {
        req.clearTags = true;
      } else {
        req.tags = normalized;
      }
    }
    if (options.resources) {
      validateTemplateResources(options.resources);
      req.resources = create(TemplateResourcesSchema, {
        cpuCores: options.resources.cpuCores ?? 0,
        memoryMb: options.resources.memoryMb ?? 0,
        diskSizeGb: options.resources.diskSizeGb ?? 0,
      });
    }
    try {
      const resp = await this.rpcClient.updateTemplate(req);
      const warnings = templateWarningsFromProto(resp.warnings);
      emitWarnings(this.warningHandler, warnings);
      return { ...templateFromProto(resp.template!), warnings };
    } catch (err) {
      throw mapTemplateSpecError(err);
    }
  }

  async deleteTemplate(template: Template | string): Promise<Template> {
    try {
      const resp = await this.rpcClient.deleteTemplate(
        create(DeleteTemplateRequestSchema, { templateId: resourceIdOf(template) }),
      );
      return templateFromProto(resp.template!);
    } catch (err) {
      throw mapError(err);
    }
  }

  async buildTemplate(template: Template | string, options?: TemplateBuildOptions): Promise<TemplateBuild> {
    let build: TemplateBuild;
    try {
      const resp = await this.rpcClient.buildTemplate(
        create(BuildTemplateRequestSchema, {
          templateId: resourceIdOf(template),
          ...(options?.buildEnv !== undefined ? { buildEnv: { ...options.buildEnv } } : {}),
          ...(options?.buildSecrets !== undefined ? { buildSecrets: { ...options.buildSecrets } } : {}),
          ...(options?.publishRawImage !== undefined ? { publishRawImage: options.publishRawImage } : {}),
        }),
      );
      build = { ...templateBuildFromProto(resp.build)!, warnings: templateWarningsFromProto(resp.warnings) };
    } catch (err) {
      throw mapTemplateSpecError(err);
    }
    emitWarnings(this.warningHandler, build.warnings ?? []);
    if (options?.waitForCompletion) {
      // Outside the RPC error mapping: handler or abort failures must surface as-is.
      const completed = await this.waitForTemplateBuild(build, { signal: options.signal, onEvent: options.onEvent });
      return { ...completed, warnings: build.warnings };
    }
    return build;
  }

  async getTemplateBuild(build: TemplateBuild | string): Promise<TemplateBuild> {
    try {
      const resp = await this.rpcClient.getTemplateBuild(
        create(GetTemplateBuildRequestSchema, { buildId: resourceIdOf(build) }),
      );
      return templateBuildFromProto(resp.build)!;
    } catch (err) {
      throw mapError(err);
    }
  }

  async listActiveTemplateBuilds(template: Template | string): Promise<TemplateBuild[]> {
    try {
      const resp = await this.rpcClient.listActiveTemplateBuilds(
        create(ListActiveTemplateBuildsRequestSchema, { templateId: resourceIdOf(template) }),
      );
      return resp.builds.map((build) => templateBuildFromProto(build)!);
    } catch (err) {
      throw mapError(err);
    }
  }

  /** Waits for or reconnects to a build; handler/signal failure stops local observation only. */
  async waitForTemplateBuild(
    build: TemplateBuild | string,
    signalOrOptions?: AbortSignal | TemplateBuildWaitOptions,
  ): Promise<TemplateBuild> {
    const options: TemplateBuildWaitOptions =
      signalOrOptions && "throwIfAborted" in signalOrOptions ? { signal: signalOrOptions } : (signalOrOptions ?? {});
    const buildId = resourceIdOf(build);
    const seenEvents = { count: 0 };
    let attempt = 0;
    while (true) {
      options.signal?.throwIfAborted();
      const current = await this.getTemplateBuild(buildId);
      if (options.onEvent) {
        for (; seenEvents.count < current.events.length; seenEvents.count++) {
          await options.onEvent(current.events[seenEvents.count]!);
        }
      }
      if (current.state === "READY") return current;
      if (current.state === "FAILED") {
        throw templateBuildFailedError(current);
      }
      await sleep(pollBackoffMs(attempt), options.signal);
      attempt++;
    }
  }

  /** Explicitly cancels the remote build; disconnecting an observer never does. */
  async cancelTemplateBuild(build: TemplateBuild | string): Promise<TemplateBuild> {
    try {
      const resp = await this.rpcClient.cancelTemplateBuild(
        create(CancelTemplateBuildRequestSchema, { buildId: resourceIdOf(build) }),
      );
      return templateBuildFromProto(resp.build)!;
    } catch (err) {
      throw mapError(err);
    }
  }

  // -- Identity --

  async whoAmI(): Promise<Identity> {
    try {
      const resp = await this.rpcClient.whoAmI(create(WhoAmIRequestSchema, {}));
      return {
        ownerType: resp.ownerType,
        ownerId: resp.ownerId,
        workspaces: (resp.workspaces ?? []).map((ws) => ({
          id: ws.workspaceId,
          name: ws.name,
        })),
      };
    } catch (err) {
      throw mapError(err);
    }
  }

  /** Luxor CI runner sizes for the API key's workspace, within its job-size limits, smallest first. */
  async listCIRunnerSizes(): Promise<CIRunnerSizes> {
    try {
      const resp = await this.rpcClient.listCIRunnerSizes(create(ListCIRunnerSizesRequestSchema, {}));
      return {
        sizes: (resp.sizes ?? []).map((size) => ({
          runsOnLabel: size.runsOnLabel,
          cpu: size.cpu,
          memoryGiB: size.memory,
          usdPerMinute: size.usdPerMinute,
        })),
        defaultRunsOnLabel: resp.defaultRunsOnLabel,
      };
    } catch (err) {
      throw mapError(err);
    }
  }

  // -- SSH --

  async ssh(sessionId: string): Promise<SSHConnection> {
    return connectSSH(this.gatewayAddress, sessionId, this.#authToken, this.sshOptions);
  }

  /**
   * Mint a short-lived OpenSSH user certificate for the session. Authenticate
   * an SSH implementation over the raw `ssh()` transport with the matching
   * private key and returned certificate. OpenSSH auto-loads `sshCert` when it
   * is saved beside the private key as `<key>-cert.pub`.
   */
  async issueSandboxSSHCert(sessionId: string, publicKey: string, options?: { ttlMs?: number }): Promise<SSHCert> {
    try {
      return await issueSandboxSSHCert(this.sshGatewayClient, sessionId, publicKey, options?.ttlMs);
    } catch (err) {
      throw mapError(err);
    }
  }

  // -- Cleanup --

  close(): void {
    this.sessionManager?.abort();
    this.sessionManager = undefined;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }
}

let idleTimeoutDeprecationWarned = false;

function warnIdleTimeoutDeprecated(): void {
  if (idleTimeoutDeprecationWarned) return;
  idleTimeoutDeprecationWarned = true;
  console.warn(
    "luxor sandbox: idleTimeoutMinutes is deprecated and ignored; sandboxes do not auto-pause on idle. Use maxDurationMs to bound a session's lifetime.",
  );
}

function normalizeTags(tags: string[]): string[] {
  return tags.map((tag) => tag.trim().toLowerCase()).filter((tag) => tag.length > 0);
}

function cleanStrings(values: string[]): string[] {
  return values.map((value) => value.trim()).filter((value) => value.length > 0);
}

function resourceIdOf(value: string | { id: string }): string {
  return (typeof value === "string" ? value : value.id).trim();
}

// A prepared image can expire between the build finishing and the retried create.
const CONTAINER_IMAGE_CREATE_ATTEMPTS = 3;
const CONTAINER_IMAGE_BUILD_WAIT_TIMEOUT_MS = 60 * 60_000;

function containerImageOf(
  image: string | CreateContainerImageOptions | undefined,
): (Omit<CreateContainerImageOptions, "credential"> & { credentialId: string }) | undefined {
  if (image === undefined) return undefined;
  const options = typeof image === "string" ? { ref: image } : image;
  const ref = options.ref?.trim() ?? "";
  if (!ref) throw new TypeError("containerImage.ref is required");
  const credentialId =
    (typeof options.credential === "string" ? options.credential : options.credential?.id)?.trim() ?? "";
  return { ...options, ref, credentialId };
}

function registryRefOf(image: string | TemplateImageRef | undefined): string {
  if (!image) return "";
  if (typeof image === "string") return image.trim();
  return image.digestRef?.trim() || image.ref?.trim() || "";
}

function assertNoLegacyTemplateFields<T extends object>(options: T, legacyFields: (keyof T & string)[]): void {
  const set = legacyFields.filter((field) => options[field] !== undefined);
  if (set.length > 0) {
    throw new InvalidTemplateSpecError(`spec cannot be combined with legacy template fields: ${set.join(", ")}`);
  }
}

function assertValidTemplateSpec(spec: TemplateSpec): void {
  const violations = spec.validate();
  if (violations.length) throw new TemplateSpecValidationError(violations);
  const { context, dockerfile } = spec.toProto();
  if (dockerfile && !context && !spec.localContextToUpload() && dockerfileReadsContext(dockerfile.content)) {
    throw new TemplateSpecValidationError([
      {
        field: "context",
        message:
          "Dockerfile COPY and ADD require a build context. Use withLocalContext or withUploadedContext after importing the spec.",
      },
    ]);
  }
}

// Strict, so a 36-character ref with four dashes, such as ws/image-alpine-3-19-87dddae56e14, stays a ref.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function looksLikeUUID(value: string): boolean {
  return UUID_RE.test(value);
}

function stripRegistryTag(value: string): string {
  const slash = value.lastIndexOf("/");
  const colon = value.lastIndexOf(":");
  if (slash >= 0 && colon > slash) return value.slice(0, colon);
  return value;
}

/** Luxor Sandbox client; the same class as {@link TenkiSandbox}. */
export const LuxorSandbox = TenkiSandbox;
export type LuxorSandbox = TenkiSandbox;

function sessionEgressPolicy(options: CreateOptions): CreateSessionRequest["egress"] {
  if (
    options.allowDomains?.length ||
    options.allowCidrs?.length ||
    options.interceptHttps ||
    options.allowedPorts?.length ||
    options.publicEgress !== undefined ||
    options.httpRules?.length
  ) {
    return create(SessionEgressPolicySchema, {
      allowDomains: options.allowDomains ?? [],
      allowCidrs: options.allowCidrs ?? [],
      interceptHttps: options.interceptHttps ?? false,
      allowedPorts: [...(options.allowedPorts ?? [])],
      publicEgress: options.publicEgress,
      httpRules: (options.httpRules ?? []).map(egressHttpRuleToProto),
    });
  }
  return undefined;
}
