import { BinaryReader, WireType } from "@bufbuild/protobuf/wire";
import { Code, ConnectError } from "@connectrpc/connect";

import { ViolationsSchema } from "./internal/proto/buf/validate/validate_pb.js";
import type { TemplateSpecViolation } from "./template-spec.js";

export class SandboxError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SandboxError";
  }
}

export class PaginationStalledError extends SandboxError {
  name = "PaginationStalledError";
}

export class MissingAuthTokenError extends SandboxError {
  constructor() {
    super(
      "missing auth token - set LUXOR_AUTH_TOKEN or LUXOR_API_KEY (or TENKI_AUTH_TOKEN or TENKI_API_KEY) or use authToken option",
    );
    this.name = "MissingAuthTokenError";
  }
}

export class InvalidAuthTokenError extends SandboxError {
  constructor() {
    super("invalid auth token - API keys and service tokens must start with lx_ or tk_");
    this.name = "InvalidAuthTokenError";
  }
}

export class SessionNotFoundError extends SandboxError {
  name = "SessionNotFoundError";
}
export class SessionExpiredError extends SandboxError {
  name = "SessionExpiredError";
}
export class UploadSessionExpiredError extends SessionExpiredError {
  name = "UploadSessionExpiredError";
}
export class UploadStalledError extends SandboxError {
  name = "UploadStalledError";
}
export class SessionTerminatedError extends SandboxError {
  name = "SessionTerminatedError";
  readonly retryable = true;
  readonly terminationCause?: string;

  constructor(message: string, options?: ErrorOptions & { terminationCause?: string }) {
    super(message, options);
    this.terminationCause = options?.terminationCause;
  }
}
export class FileNotFoundError extends SandboxError {
  name = "FileNotFoundError";
}
// FileTooLargeError means a unary readFile or writeFile refused a file above maxBytes; use readFileStream
// or writeFileStream instead. operation is "ReadFile" or "WriteFile". sizeBytes is a lower bound when the
// guest could not stat the file's size.
export class FileTooLargeError extends SandboxError {
  name = "FileTooLargeError";
  constructor(
    message: string,
    readonly operation: "ReadFile" | "WriteFile",
    readonly sizeBytes: bigint,
    readonly maxBytes: bigint,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
export class InvalidStateError extends SandboxError {
  name = "InvalidStateError";
}
export class InvalidArgumentError extends SandboxError {
  name = "InvalidArgumentError";
}
export class UnavailableError extends SandboxError {
  name = "UnavailableError";
  readonly retryable = true;
}
export class CommandTimeoutError extends SandboxError {
  name = "CommandTimeoutError";
}
export class UnauthorizedError extends SandboxError {
  name = "UnauthorizedError";
}
export class PermissionDeniedError extends SandboxError {
  name = "PermissionDeniedError";
}
export class QuotaExceededError extends SandboxError {
  name = "QuotaExceededError";
}
export class CapacityUnavailableError extends SandboxError {
  name = "CapacityUnavailableError";
}
export class PortLimitExceededError extends SandboxError {
  name = "PortLimitExceededError";
}
export class InboundDisabledError extends SandboxError {
  name = "InboundDisabledError";
}
export class SSHUnavailableError extends SandboxError {
  name = "SSHUnavailableError";
}
export class RateLimitedError extends SandboxError {
  name = "RateLimitedError";
}
export class VolumeNotFoundError extends SandboxError {
  name = "VolumeNotFoundError";
}
export class VolumeInUseError extends SandboxError {
  name = "VolumeInUseError";
}
export class VolumeSyncPendingError extends SandboxError {
  name = "VolumeSyncPendingError";
}
export class VolumeLimitExceededError extends SandboxError {
  name = "VolumeLimitExceededError";
}
// GitOperationFailedError classifies an in-guest git failure surfaced by
// node-agent as FailedPrecondition.
export class GitOperationFailedError extends SandboxError {
  name = "GitOperationFailedError";
  constructor(
    message: string,
    readonly stderr: string = "",
    readonly exitCode: number | undefined = undefined,
    readonly retryable: boolean = false,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
export class StreamClosedError extends SandboxError {
  name = "StreamClosedError";
}
export class InvalidResourceConfigError extends SandboxError {
  name = "InvalidResourceConfigError";
}
export class SnapshotNotFoundError extends SandboxError {
  name = "SnapshotNotFoundError";
}
export class SnapshotFailedError extends SandboxError {
  name = "SnapshotFailedError";
  readonly failureReason?: string;

  constructor(message: string, options?: ErrorOptions & { failureReason?: string }) {
    super(message, options);
    this.failureReason = options?.failureReason;
  }
}
export class SnapshotWaitTimeoutError extends SandboxError {
  name = "SnapshotWaitTimeoutError";
}
export class SnapshotNotDurableError extends SandboxError {
  name = "SnapshotNotDurableError";
}
export class ResumeFailedError extends SandboxError {
  name = "ResumeFailedError";
}
export class ResumeWaitTimeoutError extends SandboxError {
  name = "ResumeWaitTimeoutError";
}
/** The detach is still in progress; refresh the session to see when the volume is DETACHED. */
export class VolumeDetachWaitTimeoutError extends SandboxError {
  name = "VolumeDetachWaitTimeoutError";
}
export class PauseFailedError extends SandboxError {
  name = "PauseFailedError";
}
export class TemplateNotFoundError extends SandboxError {
  name = "TemplateNotFoundError";
}
export class EgressPolicyNotFoundError extends SandboxError {
  name = "EgressPolicyNotFoundError";
}
export class StorageConnectionNotFoundError extends SandboxError {
  name = "StorageConnectionNotFoundError";
}
export class StorageMountNotFoundError extends SandboxError {
  name = "StorageMountNotFoundError";
}
/** A detach of the same mount landed before the attach finished. */
export class StorageMountAttachCancelledError extends SandboxError {
  name = "StorageMountAttachCancelledError";
}
/** Luxor disabled the storage connection; contact support to restore it. */
export class StorageConnectionDisabledError extends SandboxError {
  name = "StorageConnectionDisabledError";
}
export class RegistryCredentialNotFoundError extends SandboxError {
  name = "RegistryCredentialNotFoundError";
}
/** This deployment does not support AWS role registry credentials; use AWS access keys. */
export class RegistryCredentialRoleUnavailableError extends SandboxError {
  name = "RegistryCredentialRoleUnavailableError";
}
export class RegistryImageNotFoundError extends SandboxError {
  name = "RegistryImageNotFoundError";
}
export class TemplateExistsError extends SandboxError {
  name = "TemplateExistsError";
}
export class TemplateBuildNotFoundError extends SandboxError {
  name = "TemplateBuildNotFoundError";
}
export class TemplateBuildFailedError extends SandboxError {
  name = "TemplateBuildFailedError";
  readonly build?: import("./template.js").TemplateBuild;

  constructor(message: string, options?: ErrorOptions);
  constructor(message: string, build?: import("./template.js").TemplateBuild, options?: ErrorOptions);
  constructor(
    message: string,
    buildOrOptions?: import("./template.js").TemplateBuild | ErrorOptions,
    options?: ErrorOptions,
  ) {
    const build = buildOrOptions && "state" in buildOrOptions ? buildOrOptions : undefined;
    const errorOptions = options ?? (build ? undefined : (buildOrOptions as ErrorOptions | undefined));
    super(message, errorOptions);
    this.build = build;
  }
}
/** The container image base failed to resolve, pull or convert; `code` is the server's IMAGE_* failure code. */
export class ContainerImageError extends TemplateBuildFailedError {
  name = "ContainerImageError";
  readonly code: string;

  constructor(message: string, code: string, build?: import("./template.js").TemplateBuild, options?: ErrorOptions) {
    super(message, build, options);
    this.code = code;
  }
}
/** The image cannot boot as a sandbox: no shell, not linux/amd64, or an unsupported manifest or layer. */
export class ContainerImageUnsupportedError extends ContainerImageError {
  name = "ContainerImageUnsupportedError";
}
/** The image exceeds the image size limit or the template's disk. */
export class ContainerImageTooLargeError extends ContainerImageError {
  name = "ContainerImageTooLargeError";
}
/** The registry refused, could not find, or failed to serve the image. */
export class ContainerImagePullFailedError extends ContainerImageError {
  name = "ContainerImagePullFailedError";
}

// Same table as containerImageErrorKinds in errors.go and _CONTAINER_IMAGE_ERRORS in errors.py.
const CONTAINER_IMAGE_ERRORS: Record<string, typeof ContainerImageError> = {
  IMAGE_NO_SHELL: ContainerImageUnsupportedError,
  IMAGE_PLATFORM_UNSUPPORTED: ContainerImageUnsupportedError,
  IMAGE_MANIFEST_UNSUPPORTED: ContainerImageUnsupportedError,
  IMAGE_LAYER_INVALID: ContainerImageUnsupportedError,
  IMAGE_TOO_LARGE: ContainerImageTooLargeError,
  IMAGE_DISK_TOO_SMALL: ContainerImageTooLargeError,
  IMAGE_PULL_FAILED: ContainerImagePullFailedError,
  IMAGE_NOT_FOUND: ContainerImagePullFailedError,
  IMAGE_UNAUTHORIZED: ContainerImagePullFailedError,
  IMAGE_REGISTRY_CREDENTIAL_MISSING: ContainerImagePullFailedError,
  IMAGE_REGISTRY_CREDENTIAL_AMBIGUOUS: ContainerImagePullFailedError,
  IMAGE_REGISTRY_AUTH_FAILED: ContainerImagePullFailedError,
  IMAGE_REGISTRY_BLOCKED: ContainerImagePullFailedError,
  IMAGE_DIGEST_MISMATCH: ContainerImagePullFailedError,
};

const CONTAINER_IMAGE_CODE = /^(IMAGE_[A-Z_]+): /;

/** The error a FAILED build throws: a ContainerImageError subclass for container image failures. */
export function templateBuildFailedError(build: import("./template.js").TemplateBuild): TemplateBuildFailedError {
  const message = build.failure?.message || build.error || "template build failed";
  const kind = build.failure ? CONTAINER_IMAGE_ERRORS[build.failure.code] : undefined;
  return kind ? new kind(message, build.failure!.code, build) : new TemplateBuildFailedError(message, build);
}

function containerImageRpcError(err: ConnectError): ContainerImageError | undefined {
  const code = CONTAINER_IMAGE_CODE.exec(err.rawMessage)?.[1];
  const kind = code ? CONTAINER_IMAGE_ERRORS[code] : undefined;
  return kind ? new kind(err.rawMessage, code!, undefined, { cause: err }) : undefined;
}

/** The container image is still being prepared; `buildId` is the template build to follow before retrying the create. */
export class ContainerImageNotReadyError extends SandboxError {
  name = "ContainerImageNotReadyError";
  readonly retryable = true;

  constructor(
    message: string,
    public readonly buildId: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

// Same pattern as imageNotReadyRe in errors.go and _IMAGE_NOT_READY in errors.py.
const IMAGE_NOT_READY = /^IMAGE_NOT_READY: .*template build ([0-9a-f-]{36})/;

/** The build a create that returned IMAGE_NOT_READY is waiting on, or "". */
export function imageNotReadyBuildId(err: unknown): string {
  return IMAGE_NOT_READY.exec(ConnectError.from(err).rawMessage)?.[1] ?? "";
}

export class TemplateBuildInProgressError extends SandboxError {
  name = "TemplateBuildInProgressError";
}
/** No host offers the requested base image version yet; also an InvalidStateError, which older SDK versions raised here. */
export class BaseImageUnavailableError extends InvalidStateError {
  name = "BaseImageUnavailableError";
}

export class InvalidTemplateSpecError extends InvalidArgumentError {
  name = "InvalidTemplateSpecError";
}

/**
 * Every violation in a template spec, found locally or by the server, with field paths spelled as in the spec JSON
 * (`base.containerImage.ref`). Also an InvalidTemplateSpecError and an InvalidArgumentError, which older SDK versions
 * threw here.
 */
export class TemplateSpecValidationError extends InvalidTemplateSpecError {
  name = "TemplateSpecValidationError";

  constructor(
    public readonly violations: TemplateSpecViolation[],
    options?: ErrorOptions,
  ) {
    super(`invalid template spec: ${violations.map(formatViolation).join("; ")}`, options);
  }
}

function formatViolation(violation: TemplateSpecViolation): string {
  return violation.field ? `${violation.field}: ${violation.message}` : violation.message;
}

const TEMPLATE_SPEC_ROOTS = new Set([
  "builder_spec",
  "builderSpec",
  "base",
  "container_image",
  "containerImage",
  "spec_version",
  "specVersion",
  "workdir",
  "context",
  "build",
  "steps",
  "runtime",
  "user",
]);

/** Server-side protovalidate violations, only when every violation belongs to the spec. */
function templateSpecViolations(err: ConnectError): TemplateSpecViolation[] | undefined {
  if (err.code !== Code.InvalidArgument) return undefined;
  const violations: TemplateSpecViolation[] = [];
  for (const violation of err.findDetails(ViolationsSchema).flatMap((detail) => detail.violations)) {
    const elements = violation.field?.elements;
    if (!elements?.length) return undefined;
    const root = elements[0];
    // TemplateBuildSpec.resources is field 8. Legacy create/update resources is field 7.
    const specResources = root.fieldName === "resources" && root.fieldNumber === 8;
    if (!TEMPLATE_SPEC_ROOTS.has(root.fieldName) && !specResources) return undefined;
    violations.push({
      field: elements
        .map((element) => {
          const name = element.fieldName.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
          switch (element.subscript.case) {
            case "index":
            case "intKey":
            case "uintKey":
            case "boolKey":
              return `${name}[${String(element.subscript.value)}]`;
            case "stringKey":
              return `${name}[${JSON.stringify(element.subscript.value)}]`;
            default:
              return name;
          }
        })
        .join(".")
        .replace(/\.\[/g, "["),
      message: violation.message ?? "",
    });
  }
  return violations.length > 0 ? violations : undefined;
}

/** Maps errors from template create, update and build, whose spec violations come back as one typed error. */
export function mapTemplateSpecError(err: unknown): SandboxError {
  if (err instanceof ConnectError) {
    const violations = templateSpecViolations(err);
    if (violations) return new TemplateSpecValidationError(violations, { cause: err });
  }
  return mapError(err);
}

export class TemplateRuntimeFailedError extends SandboxError {
  name = "TemplateRuntimeFailedError";

  constructor(
    message: string,
    public readonly session: import("./session.js").Session,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** A readiness wait failed after the server admitted the session. */
export class WaitReadyFailedError extends SandboxError {
  name = "WaitReadyFailedError";

  constructor(
    message: string,
    public readonly session: import("./session.js").Session,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** A fork failed after its snapshot was created; `sessions` were created before the failure and keep running. */
export class ForkFailedError extends SandboxError {
  name = "ForkFailedError";

  constructor(
    message: string,
    public readonly snapshotId: string,
    public readonly sessions: import("./session.js").Session[],
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** The sandbox acknowledged a write without saving every byte sent. */
export class IncompleteWriteError extends SandboxError {
  name = "IncompleteWriteError";
}

export function ensureFullWrite(path: string, sent: bigint, written: bigint | undefined): void {
  const saved = written ?? 0n;
  if (saved !== sent) {
    throw new IncompleteWriteError(`write incomplete: ${path}: sent ${sent} bytes, sandbox wrote ${saved}`);
  }
}

/** A host that would ignore a named exec user and run the command as the session user. */
export const RUN_AS_USER_UNSUPPORTED = "this sandbox's host does not support running commands as a user";
export const FILE_USER_UNSUPPORTED = "this sandbox's host does not support file calls as a user";

export class CapabilityUnavailableError extends SandboxError {
  name = "CapabilityUnavailableError";

  constructor(
    public readonly primitive: string,
    message = `sandbox capability unavailable: ${primitive}`,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export class DataPlaneNotReadyError extends SandboxError {
  name = "DataPlaneNotReadyError";
  readonly retryable: boolean;

  constructor(message = "sandbox: data-plane edge route not ready", options?: ErrorOptions & { terminal?: boolean }) {
    super(message, options);
    this.terminal = options?.terminal ?? false;
    this.retryable = !this.terminal;
  }

  readonly terminal: boolean;
}

export function isDataPlaneEdgeNotReady(err: unknown): boolean {
  return err instanceof ConnectError && err.code === Code.Unimplemented && /\b404\b/.test(err.message ?? "");
}

export function isPausedSessionStateError(err: unknown): boolean {
  if (!(err instanceof InvalidStateError)) return false;
  return /\bstate\s*=\s*PAUSED(?=[\s)]|$)/i.test(err.message);
}

/** Whether the session stays stopped until something resumes it. */
export function isStoppedSessionStateError(err: unknown): boolean {
  if (!(err instanceof InvalidStateError)) return false;
  return /\bstate\s*=\s*(PAUSED|USER_SHUTDOWN)(?=[\s)]|$)/i.test(err.message);
}

export function dataPlaneNotReadyError(err: unknown): DataPlaneNotReadyError {
  return new DataPlaneNotReadyError("sandbox: data-plane edge route not ready", {
    cause: err instanceof Error ? err : undefined,
  });
}

export function terminalDataPlaneNotReadyError(err?: unknown): DataPlaneNotReadyError {
  return new DataPlaneNotReadyError("sandbox: data-plane route verification failed", {
    cause: err instanceof Error ? err : undefined,
    terminal: true,
  });
}

export class PrimitiveTimeoutError extends CapabilityUnavailableError {
  name = "PrimitiveTimeoutError";

  constructor(
    primitive: string,
    message = `sandbox ${primitive} timed out waiting for guest-agent reply`,
    options?: ErrorOptions,
  ) {
    super(primitive, message, options);
  }
}

// Platform-teardown exit reasons, formatted `session_terminated:<cause>[: detail]`
// by node-agent — see the matching block in errors.py / run.go.
export const SESSION_TERMINATED_REASON_PREFIX = "session_terminated";

export function isSessionTerminatedReason(reason: string): boolean {
  return reason.startsWith(SESSION_TERMINATED_REASON_PREFIX);
}

/** Extracts the cause token from a `session_terminated:<cause>[: detail]` reason. */
export function sessionTerminationCause(reason: string): string {
  if (!reason.startsWith(`${SESSION_TERMINATED_REASON_PREFIX}:`)) return "";
  return reason
    .slice(SESSION_TERMINATED_REASON_PREFIX.length + 1)
    .split(":", 1)[0]!
    .trim();
}

// Same pattern as fileTooLargeRe in errors.go and _FILE_TOO_LARGE in errors.py.
const FILE_TOO_LARGE = /file too large for (ReadFile|WriteFile): size_bytes=(\d{1,18}) max_bytes=(\d{1,18})/;

function fileTooLargeError(err: ConnectError): FileTooLargeError | undefined {
  const message = err.rawMessage || err.message;
  const match = FILE_TOO_LARGE.exec(message);
  if (!match) return undefined;
  const operation = match[1] as "ReadFile" | "WriteFile";
  return new FileTooLargeError(message, operation, BigInt(match[2]!), BigInt(match[3]!), { cause: err });
}

// A guest agent without a primitive answers with this text; older node agents relay it as Internal, newer as Unimplemented.
// Same pattern as legacyGuestUnknownRequestRe in errors.go and _LEGACY_GUEST_UNKNOWN_REQUEST in errors.py.
const LEGACY_GUEST_UNKNOWN_REQUEST = /unknown request type: \*sandboxv1\.GuestRequest_(\w+)/;

// Git failure classification — see the matching block in errors.go / errors.py.
const GIT_FAILURE = /git .*failed \(exit_code=/i;
const GIT_EXIT_CODE = /\(exit_code=(\d+)\)/;
const GIT_STDERR = /; check the repository, ref and access token: ([\s\S]+)/;
const TRANSIENT_GIT =
  /Recv failure|Connection reset by peer|Could not resolve host|Failed to connect|Connection timed out|TLS|gnutls_handshake|SSL_ERROR|RPC failed|HTTP 5\d\d|\b(429|503)\b|early EOF|remote end hung up unexpectedly|unexpected disconnect/i;
const TERMINAL_GIT =
  /Authentication failed|could not read Username|terminal prompts disabled|Repository not found|fatal: repository .* not found|Permission denied|\b403\b|invalid credentials|pathspec|did not match any/i;

export function mapError(err: unknown): SandboxError {
  if (err instanceof SandboxError) return err;

  const connectErr =
    err instanceof ConnectError ? err : ConnectError.from(err) instanceof ConnectError ? ConnectError.from(err) : null;

  if (!connectErr || !(connectErr instanceof ConnectError)) {
    return new SandboxError(err instanceof Error ? err.message : String(err), {
      cause: err instanceof Error ? err : undefined,
    });
  }
  if (isDataPlaneEdgeNotReady(connectErr)) {
    return dataPlaneNotReadyError(connectErr);
  }
  const message = connectErr.rawMessage || connectErr.message;
  const legacyGuest = LEGACY_GUEST_UNKNOWN_REQUEST.exec(message);
  if (legacyGuest) {
    return new CapabilityUnavailableError(legacyGuest[1]!, message, { cause: connectErr });
  }

  if (connectErr.code === Code.FailedPrecondition) {
    const notReadyBuildId = imageNotReadyBuildId(connectErr);
    if (notReadyBuildId)
      return new ContainerImageNotReadyError(connectErr.rawMessage, notReadyBuildId, { cause: connectErr });
    const imageErr = containerImageRpcError(connectErr);
    if (imageErr) return imageErr;
  }

  const msg = message.toLowerCase();
  const cause = connectErr;

  switch (connectErr.code) {
    case Code.InvalidArgument:
      // connect codes a GOAWAY-cut stream ("protocol error: incomplete envelope") as InvalidArgument.
      if (msg.includes("protocol error")) return new SandboxError(message, { cause });
      return new InvalidArgumentError(message, { cause });
    case Code.Unauthenticated:
      return new UnauthorizedError(message, { cause });
    case Code.PermissionDenied:
      return new PermissionDeniedError(message, { cause });
    case Code.NotFound:
      // Matched as a prefix first: the message ends with caller-chosen policy names.
      if (msg.startsWith("egress polic")) return new EgressPolicyNotFoundError(message, { cause });
      if (msg.includes("storage connection")) return new StorageConnectionNotFoundError(message, { cause });
      if (msg.includes("storage mount")) return new StorageMountNotFoundError(message, { cause });
      if (msg.includes("template build")) return new TemplateBuildNotFoundError(message, { cause });
      if (msg.includes("template")) return new TemplateNotFoundError(message, { cause });
      if (msg.includes("registry image")) return new RegistryImageNotFoundError(message, { cause });
      if (msg.includes("registry credential")) return new RegistryCredentialNotFoundError(message, { cause });
      if (msg.includes("no such file or directory")) return new FileNotFoundError(message, { cause });
      if (msg.includes("session")) return new SessionNotFoundError(message, { cause });
      if (msg.includes("snapshot")) return new SnapshotNotFoundError(message, { cause });
      if (msg.includes("volume")) return new VolumeNotFoundError(message, { cause });
      if (msg.includes("artifact")) return new SessionExpiredError(message, { cause });
      return new SessionNotFoundError(message, { cause });
    case Code.AlreadyExists:
      if (msg.includes("template")) return new TemplateExistsError(message, { cause });
      return new SandboxError(message, { cause });
    case Code.DeadlineExceeded:
      return new CommandTimeoutError(message, { cause });
    case Code.ResourceExhausted: {
      const tooLarge = fileTooLargeError(connectErr);
      if (tooLarge) return tooLarge;
      if (msg.includes("maximum exposed ports")) return new PortLimitExceededError(message, { cause });
      if (msg.includes("volume")) return new VolumeLimitExceededError(message, { cause });
      if (msg.includes("rate limit")) return new RateLimitedError(message, { cause });
      if (msg.includes("capacity")) return new CapacityUnavailableError(message, { cause });
      return new QuotaExceededError(message, { cause });
    }
    case Code.FailedPrecondition:
      if (errorInfoReason(connectErr) === BASE_IMAGE_UNAVAILABLE_REASON)
        return new BaseImageUnavailableError(message, { cause });
      if (msg.includes("disabled by luxor") || msg.includes("disabled by tenki"))
        return new StorageConnectionDisabledError(message, { cause });
      if (msg.includes("snapshot not yet durable")) {
        return new SnapshotNotDurableError(message, { cause });
      }
      // Engines that predate the BASE_IMAGE_UNAVAILABLE reason.
      if (msg.includes("host advertises")) return new BaseImageUnavailableError(message, { cause });
      if (msg.includes("template build already in progress") || msg.includes("build in progress"))
        return new TemplateBuildInProgressError(message, { cause });
      if (msg.includes("terminated")) return new SessionTerminatedError(message, { cause });
      if (GIT_FAILURE.test(message)) {
        const exitMatch = GIT_EXIT_CODE.exec(message);
        const exitCode = exitMatch ? Number.parseInt(exitMatch[1], 10) : undefined;
        const stderrMatch = GIT_STDERR.exec(message);
        const stderr = stderrMatch ? stderrMatch[1] : "";
        const retryable = TRANSIENT_GIT.test(message) && !TERMINAL_GIT.test(message);
        return new GitOperationFailedError(message, stderr, exitCode, retryable, { cause });
      }
      if (msg.includes("sync_pending") || msg.includes("sync pending"))
        return new VolumeSyncPendingError(message, { cause });
      if (msg.includes("volume is attached") || msg.includes("volume is in use"))
        return new VolumeInUseError(message, { cause });
      if (msg.includes("inbound access is disabled")) return new InboundDisabledError(message, { cause });
      if (msg.includes("role registry credentials are not available"))
        return new RegistryCredentialRoleUnavailableError(message, { cause });
      if (msg.includes("ssh")) return new SSHUnavailableError(message, { cause });
      return new InvalidStateError(message, { cause });
    case Code.Aborted:
      if (msg.includes("cancelled by a detach")) return new StorageMountAttachCancelledError(message, { cause });
      if (msg.startsWith("resume failed")) return new ResumeFailedError(message, { cause });
      return new SandboxError(message, { cause });
    case Code.Unavailable:
      if (msg.includes("ssh")) return new SSHUnavailableError(message, { cause });
      return new UnavailableError(message, { cause });
    default:
      return new SandboxError(message, { cause });
  }
}

const ERROR_INFO_TYPE = "google.rpc.ErrorInfo";
const BASE_IMAGE_UNAVAILABLE_REASON = "BASE_IMAGE_UNAVAILABLE";

// A detail type may keep its type.googleapis.com/ prefix, as the Go and Python SDKs also accept.
function isErrorInfoType(type: string): boolean {
  return type === ERROR_INFO_TYPE || type.endsWith(`/${ERROR_INFO_TYPE}`);
}

/** Reads the reason of a google.rpc.ErrorInfo detail, or "" when the error carries none. */
export function errorInfoReason(err: ConnectError): string {
  for (const detail of err.details) {
    if (!("type" in detail) || !isErrorInfoType(detail.type)) continue;
    try {
      const reader = new BinaryReader(detail.value);
      while (reader.pos < reader.len) {
        const [field, wireType] = reader.tag();
        if (field === 1 && wireType === WireType.LengthDelimited) return reader.string();
        reader.skip(wireType);
      }
    } catch {
      continue;
    }
  }
  return "";
}

/** Maps errors from write RPCs, the only RPCs whose data_loss means an incomplete write. */
export function mapWriteError(err: unknown): SandboxError {
  if (err instanceof ConnectError && err.code === Code.DataLoss) {
    return new IncompleteWriteError(err.rawMessage || err.message, { cause: err });
  }
  return mapError(err);
}
