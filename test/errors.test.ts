import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  CapabilityUnavailableError,
  CapacityUnavailableError,
  CommandTimeoutError,
  ContainerImageError,
  ContainerImagePullFailedError,
  ContainerImageTooLargeError,
  ContainerImageUnsupportedError,
  DataPlaneNotReadyError,
  FileNotFoundError,
  FileTooLargeError,
  GitOperationFailedError,
  InboundDisabledError,
  IncompleteWriteError,
  InvalidArgumentError,
  InvalidStateError,
  InvalidTemplateSpecError,
  mapError,
  mapTemplateSpecError,
  mapWriteError,
  PermissionDeniedError,
  PortLimitExceededError,
  QuotaExceededError,
  RateLimitedError,
  RegistryCredentialNotFoundError,
  RegistryCredentialRoleUnavailableError,
  RegistryImageNotFoundError,
  ResumeFailedError,
  SandboxError,
  SessionExpiredError,
  SessionNotFoundError,
  SessionTerminatedError,
  sessionTerminationCause,
  SnapshotNotDurableError,
  SnapshotNotFoundError,
  SSHUnavailableError,
  StorageConnectionDisabledError,
  StorageConnectionNotFoundError,
  StorageMountAttachCancelledError,
  StorageMountNotFoundError,
  templateBuildFailedError,
  TemplateBuildFailedError,
  TemplateBuildInProgressError,
  TemplateBuildNotFoundError,
  TemplateExistsError,
  TemplateNotFoundError,
  TemplateSpecValidationError,
  UnauthorizedError,
  UnavailableError,
  VolumeInUseError,
  VolumeLimitExceededError,
  VolumeNotFoundError,
  VolumeSyncPendingError,
} from "../src/errors.js";
import {
  CapacityUnavailableError as PublicCapacityUnavailableError,
  DataPlaneNotReadyError as PublicDataPlaneNotReadyError,
  FileTooLargeError as PublicFileTooLargeError,
  InvalidArgumentError as PublicInvalidArgumentError,
  RegistryImageNotFoundError as PublicRegistryImageNotFoundError,
  ResumeFailedError as PublicResumeFailedError,
  SnapshotNotDurableError as PublicSnapshotNotDurableError,
  StorageConnectionDisabledError as PublicStorageConnectionDisabledError,
  StorageConnectionNotFoundError as PublicStorageConnectionNotFoundError,
  StorageMountAttachCancelledError as PublicStorageMountAttachCancelledError,
  StorageMountNotFoundError as PublicStorageMountNotFoundError,
  UnavailableError as PublicUnavailableError,
} from "../src/index.js";
import {
  FieldPathElementSchema,
  FieldPathSchema,
  ViolationSchema,
  ViolationsSchema,
} from "../src/internal/proto/buf/validate/validate_pb.js";
import { parityVectors } from "./parity-vectors.js";

describe("container image errors", () => {
  const rpcError = (code: Code, message: string) => mapError(new ConnectError(message, code));

  it("maps BuildTemplate image rejections by failure code", () => {
    const cause = new ConnectError(
      "IMAGE_NOT_FOUND: index.docker.io/library/nope:1 was not found",
      Code.FailedPrecondition,
    );
    const pull = mapError(cause);
    expect(pull.cause).toBe(cause);
    expect(pull).toBeInstanceOf(ContainerImagePullFailedError);
    expect(pull).toBeInstanceOf(TemplateBuildFailedError);
    expect((pull as ContainerImageError).code).toBe("IMAGE_NOT_FOUND");
    expect((pull as ContainerImageError).build).toBeUndefined();
    expect(rpcError(Code.FailedPrecondition, "IMAGE_PLATFORM_UNSUPPORTED: no linux/amd64 image")).toBeInstanceOf(
      ContainerImageUnsupportedError,
    );
    expect(rpcError(Code.FailedPrecondition, "IMAGE_REGISTRY_BLOCKED: blocked")).toBeInstanceOf(
      ContainerImagePullFailedError,
    );
    expect(rpcError(Code.FailedPrecondition, "IMAGE_REGISTRY_AUTH_FAILED: the registry rejected it")).toBeInstanceOf(
      ContainerImagePullFailedError,
    );
    expect(rpcError(Code.Unavailable, "IMAGE_REGISTRY_UNAVAILABLE: could not resolve x")).toBeInstanceOf(
      UnavailableError,
    );
    expect(rpcError(Code.FailedPrecondition, "IMAGE_SOMETHING_NEW: x")).toBeInstanceOf(InvalidStateError);
  });

  it("maps failed builds by failure code and keeps TemplateBuildFailedError", () => {
    const failedBuild = (code: string, message: string) =>
      templateBuildFailedError({ state: "FAILED", error: "", failure: { code, message } } as never);

    const tooLarge = failedBuild("IMAGE_TOO_LARGE", "the image is larger than the 10 GiB limit");
    expect(tooLarge).toBeInstanceOf(ContainerImageTooLargeError);
    expect(tooLarge).toBeInstanceOf(TemplateBuildFailedError);
    expect(tooLarge.message).toBe("the image is larger than the 10 GiB limit");
    expect((tooLarge as ContainerImageError).code).toBe("IMAGE_TOO_LARGE");
    expect(tooLarge.build?.failure?.code).toBe("IMAGE_TOO_LARGE");
    expect(failedBuild("IMAGE_DISK_TOO_SMALL", "x")).toBeInstanceOf(ContainerImageTooLargeError);
    expect(failedBuild("IMAGE_NO_SHELL", "x")).toBeInstanceOf(ContainerImageUnsupportedError);
    expect(failedBuild("IMAGE_PULL_FAILED", "x")).toBeInstanceOf(ContainerImagePullFailedError);

    const other = failedBuild("IMAGE_USER_UNKNOWN", "user app does not exist");
    expect(other).toBeInstanceOf(TemplateBuildFailedError);
    expect(other).not.toBeInstanceOf(ContainerImageError);
  });
});

describe("mapError", () => {
  it("exports InvalidArgumentError and UnavailableError from the package entrypoint", () => {
    expect(PublicInvalidArgumentError).toBe(InvalidArgumentError);
    expect(PublicUnavailableError).toBe(UnavailableError);
  });

  it("preserves the TemplateBuildFailedError ErrorOptions constructor", () => {
    const cause = new Error("remote failure");
    expect(new TemplateBuildFailedError("build failed", { cause }).cause).toBe(cause);
  });

  it.each([
    ["SnapshotNotDurableError", PublicSnapshotNotDurableError, SnapshotNotDurableError],
    ["ResumeFailedError", PublicResumeFailedError, ResumeFailedError],
    ["CapacityUnavailableError", PublicCapacityUnavailableError, CapacityUnavailableError],
    ["DataPlaneNotReadyError", PublicDataPlaneNotReadyError, DataPlaneNotReadyError],
    ["RegistryImageNotFoundError", PublicRegistryImageNotFoundError, RegistryImageNotFoundError],
  ] as const)("exports %s from the package entrypoint", (_, actual, expected) => {
    expect(actual).toBe(expected);
  });

  it("passes through SandboxError instances", () => {
    const err = new SessionNotFoundError("already mapped");
    expect(mapError(err)).toBe(err);
  });

  it("wraps plain Error as SandboxError", () => {
    const err = new Error("boom");
    const mapped = mapError(err);
    expect(mapped).toBeInstanceOf(SandboxError);
    expect(mapped.message).toContain("boom");
    expect(mapped.cause).toBeInstanceOf(ConnectError);
  });

  it("wraps non-Error values", () => {
    const mapped = mapError("string error");
    expect(mapped).toBeInstanceOf(SandboxError);
    expect(mapped.message).toContain("string error");
  });

  describe("ConnectError mapping", () => {
    function connectErr(code: Code, message: string): ConnectError {
      return new ConnectError(message, code);
    }

    it("maps Unauthenticated to UnauthorizedError", () => {
      expect(mapError(connectErr(Code.Unauthenticated, "bad token"))).toBeInstanceOf(UnauthorizedError);
    });

    it("maps PermissionDenied", () => {
      expect(mapError(connectErr(Code.PermissionDenied, "nope"))).toBeInstanceOf(PermissionDeniedError);
    });

    it("maps Aborted resume failure to ResumeFailedError", () => {
      expect(mapError(connectErr(Code.Aborted, "resume failed, session is PAUSED: restore timed out"))).toBeInstanceOf(
        ResumeFailedError,
      );
    });

    it("keeps other Aborted errors generic", () => {
      const mapped = mapError(connectErr(Code.Aborted, "volume attachment changed during detach"));
      expect(mapped).not.toBeInstanceOf(ResumeFailedError);
      expect(mapped).toBeInstanceOf(SandboxError);
    });

    it("maps NotFound to SessionNotFoundError by default", () => {
      expect(mapError(connectErr(Code.NotFound, "session not found"))).toBeInstanceOf(SessionNotFoundError);
      expect(mapError(connectErr(Code.NotFound, ""))).toBeInstanceOf(SessionNotFoundError);
    });

    it("maps a missing storage connection or mount to its own error, not SessionNotFoundError", () => {
      const connection = mapError(connectErr(Code.NotFound, "storage connection not found"));
      expect(connection).toBeInstanceOf(StorageConnectionNotFoundError);
      expect(connection).not.toBeInstanceOf(SessionNotFoundError);
      expect(mapError(connectErr(Code.NotFound, "storage mount not found"))).toBeInstanceOf(StorageMountNotFoundError);
      expect(PublicStorageConnectionNotFoundError).toBe(StorageConnectionNotFoundError);
      expect(PublicStorageMountNotFoundError).toBe(StorageMountNotFoundError);
    });

    it("maps an attach that the caller's own detach cancelled to StorageMountAttachCancelledError", () => {
      const cancelled = mapError(connectErr(Code.Aborted, "storage mount attach was cancelled by a detach"));
      expect(cancelled).toBeInstanceOf(StorageMountAttachCancelledError);
      expect(cancelled).not.toBeInstanceOf(InvalidStateError);
      expect(PublicStorageMountAttachCancelledError).toBe(StorageMountAttachCancelledError);
      expect(mapError(connectErr(Code.Aborted, "read ECONNRESET"))).not.toBeInstanceOf(
        StorageMountAttachCancelledError,
      );
    });

    it("maps a connection Tenki disabled to StorageConnectionDisabledError", () => {
      const disabled = mapError(
        connectErr(Code.FailedPrecondition, 'storage connection "Build cache" was disabled by Tenki; contact support'),
      );
      expect(disabled).toBeInstanceOf(StorageConnectionDisabledError);
      expect(disabled).not.toBeInstanceOf(InvalidStateError);
      expect(
        mapError(
          connectErr(
            Code.FailedPrecondition,
            'storage connection "Build cache" was disabled by Luxor; contact support',
          ),
        ),
      ).toBeInstanceOf(StorageConnectionDisabledError);
      expect(PublicStorageConnectionDisabledError).toBe(StorageConnectionDisabledError);
    });

    it("maps NotFound with 'template build' to TemplateBuildNotFoundError", () => {
      expect(mapError(connectErr(Code.NotFound, "template build xyz not found"))).toBeInstanceOf(
        TemplateBuildNotFoundError,
      );
    });

    it("maps NotFound with 'template' to TemplateNotFoundError", () => {
      expect(mapError(connectErr(Code.NotFound, "template not found"))).toBeInstanceOf(TemplateNotFoundError);
    });

    it("maps NotFound with 'registry image' to RegistryImageNotFoundError", () => {
      expect(mapError(connectErr(Code.NotFound, "registry image version not found"))).toBeInstanceOf(
        RegistryImageNotFoundError,
      );
    });

    it.each([
      ["registry image for snapshot abc not found", RegistryImageNotFoundError],
      ["open /mnt/volume/a.txt: no such file or directory", FileNotFoundError],
      ["stat /data/snapshot/x: no such file or directory", FileNotFoundError],
      ["snapshot not found for session abc", SessionNotFoundError],
      ["volume not found for session abc", SessionNotFoundError],
      ["volume for snapshot abc not found", SnapshotNotFoundError],
    ])("classifies multi-keyword NotFound %j like the Go SDK", (message, want) => {
      expect(mapError(connectErr(Code.NotFound, message))).toBeInstanceOf(want);
    });

    it("maps NotFound with 'snapshot' to SnapshotNotFoundError", () => {
      expect(mapError(connectErr(Code.NotFound, "snapshot not found"))).toBeInstanceOf(SnapshotNotFoundError);
    });

    it("maps NotFound with 'volume' to VolumeNotFoundError", () => {
      expect(mapError(connectErr(Code.NotFound, "volume not found"))).toBeInstanceOf(VolumeNotFoundError);
    });

    it("maps NotFound with 'artifact' to SessionExpiredError", () => {
      expect(mapError(connectErr(Code.NotFound, "artifact not found"))).toBeInstanceOf(SessionExpiredError);
    });

    it("maps AlreadyExists with 'template' to TemplateExistsError", () => {
      expect(mapError(connectErr(Code.AlreadyExists, "template already exists"))).toBeInstanceOf(TemplateExistsError);
    });

    it("maps DeadlineExceeded to CommandTimeoutError", () => {
      expect(mapError(connectErr(Code.DeadlineExceeded, "timed out"))).toBeInstanceOf(CommandTimeoutError);
    });

    it("maps edge 404 Unimplemented to DataPlaneNotReadyError", () => {
      const mapped = mapError(connectErr(Code.Unimplemented, "HTTP status 404 Not Found"));
      expect(mapped).toBeInstanceOf(DataPlaneNotReadyError);
      expect((mapped as DataPlaneNotReadyError).retryable).toBe(true);
    });

    it("maps ResourceExhausted with 'maximum exposed ports'", () => {
      expect(mapError(connectErr(Code.ResourceExhausted, "maximum exposed ports reached"))).toBeInstanceOf(
        PortLimitExceededError,
      );
    });

    it("maps ResourceExhausted with 'volume'", () => {
      expect(mapError(connectErr(Code.ResourceExhausted, "volume limit reached"))).toBeInstanceOf(
        VolumeLimitExceededError,
      );
    });

    it("maps ResourceExhausted with 'rate limit'", () => {
      expect(mapError(connectErr(Code.ResourceExhausted, "rate limit exceeded"))).toBeInstanceOf(RateLimitedError);
    });

    it("maps ResourceExhausted with 'capacity'", () => {
      expect(mapError(connectErr(Code.ResourceExhausted, "sandbox capacity unavailable"))).toBeInstanceOf(
        CapacityUnavailableError,
      );
    });

    it("maps ResourceExhausted default to QuotaExceededError", () => {
      expect(mapError(connectErr(Code.ResourceExhausted, "out of resources"))).toBeInstanceOf(QuotaExceededError);
    });

    it("prioritizes session termination over Git failure hints", () => {
      expect(
        mapError(
          connectErr(
            Code.FailedPrecondition,
            "git clone failed (exit_code=128); TLS session terminated Permission denied",
          ),
        ),
      ).toBeInstanceOf(SessionTerminatedError);
    });

    it("maps FailedPrecondition with 'terminated'", () => {
      expect(mapError(connectErr(Code.FailedPrecondition, "session terminated"))).toBeInstanceOf(
        SessionTerminatedError,
      );
    });

    it("maps FailedPrecondition with 'build in progress'", () => {
      expect(mapError(connectErr(Code.FailedPrecondition, "template build already in progress"))).toBeInstanceOf(
        TemplateBuildInProgressError,
      );
      expect(
        mapError(connectErr(Code.FailedPrecondition, "template build already in progress; session terminated")),
      ).toBeInstanceOf(TemplateBuildInProgressError);
    });

    it("maps FailedPrecondition with 'sync_pending'", () => {
      expect(mapError(connectErr(Code.FailedPrecondition, "sync_pending"))).toBeInstanceOf(VolumeSyncPendingError);
    });

    it("maps FailedPrecondition with 'volume is attached'", () => {
      expect(mapError(connectErr(Code.FailedPrecondition, "volume is attached"))).toBeInstanceOf(VolumeInUseError);
    });

    it("maps FailedPrecondition with 'inbound access is disabled'", () => {
      expect(mapError(connectErr(Code.FailedPrecondition, "inbound access is disabled"))).toBeInstanceOf(
        InboundDisabledError,
      );
    });

    it("maps FailedPrecondition with 'ssh'", () => {
      expect(mapError(connectErr(Code.FailedPrecondition, "ssh unavailable"))).toBeInstanceOf(SSHUnavailableError);
    });

    it("maps FailedPrecondition with snapshot not durable", () => {
      expect(
        mapError(connectErr(Code.FailedPrecondition, "snapshot not yet durable on a reachable host")),
      ).toBeInstanceOf(SnapshotNotDurableError);
    });

    it("maps FailedPrecondition default to InvalidStateError", () => {
      expect(mapError(connectErr(Code.FailedPrecondition, "some other precondition"))).toBeInstanceOf(
        InvalidStateError,
      );
    });

    it("maps unconfigured session metrics to InvalidStateError", () => {
      expect(
        mapError(connectErr(Code.FailedPrecondition, "sandbox session metrics are not configured")),
      ).toBeInstanceOf(InvalidStateError);
    });

    it("maps a transient git failure to a retryable GitOperationFailedError", () => {
      const mapped = mapError(
        connectErr(
          Code.FailedPrecondition,
          "git clone failed (exit_code=128); check the repository, ref and access token: fatal: unable to access 'https://github.com/x/y': Recv failure: Connection reset by peer",
        ),
      );
      expect(mapped).toBeInstanceOf(GitOperationFailedError);
      expect((mapped as GitOperationFailedError).retryable).toBe(true);
      expect((mapped as GitOperationFailedError).exitCode).toBe(128);
      // stderr is just the git output, not the engine wrapper prefix.
      expect((mapped as GitOperationFailedError).stderr).toBe(
        "fatal: unable to access 'https://github.com/x/y': Recv failure: Connection reset by peer",
      );
      // Not the un-actionable InvalidStateError.
      expect(mapped).not.toBeInstanceOf(InvalidStateError);
    });

    it("maps an auth git failure to a non-retryable GitOperationFailedError", () => {
      const mapped = mapError(
        connectErr(
          Code.FailedPrecondition,
          "git fetch PR failed (exit_code=128); check the repository, ref and access token: fatal: Authentication failed for 'https://github.com/x/y'",
        ),
      );
      expect(mapped).toBeInstanceOf(GitOperationFailedError);
      expect((mapped as GitOperationFailedError).retryable).toBe(false);
      expect((mapped as GitOperationFailedError).stderr).toBe(
        "fatal: Authentication failed for 'https://github.com/x/y'",
      );
    });

    it("maps a repo-not-found git failure to a non-retryable GitOperationFailedError", () => {
      const mapped = mapError(
        connectErr(
          Code.FailedPrecondition,
          "git clone failed (exit_code=128); check the repository, ref and access token: fatal: repository 'https://github.com/x/y' not found",
        ),
      );
      expect(mapped).toBeInstanceOf(GitOperationFailedError);
      expect((mapped as GitOperationFailedError).retryable).toBe(false);
      expect((mapped as GitOperationFailedError).stderr).toBe("fatal: repository 'https://github.com/x/y' not found");
    });

    it("does not treat a terminal fetch-pack data-corruption error as retryable", () => {
      const mapped = mapError(
        connectErr(
          Code.FailedPrecondition,
          "git fetch PR failed (exit_code=128); check the repository, ref and access token: fatal: fetch-pack: invalid index-pack output",
        ),
      );
      expect(mapped).toBeInstanceOf(GitOperationFailedError);
      expect((mapped as GitOperationFailedError).retryable).toBe(false);
      expect((mapped as GitOperationFailedError).stderr).toBe("fatal: fetch-pack: invalid index-pack output");
    });

    it("treats a git failure with neither transient nor terminal markers as non-retryable", () => {
      const mapped = mapError(
        connectErr(
          Code.FailedPrecondition,
          "git clone failed (exit_code=128); check the repository, ref and access token: something unexpected",
        ),
      );
      expect(mapped).toBeInstanceOf(GitOperationFailedError);
      expect((mapped as GitOperationFailedError).retryable).toBe(false);
      expect((mapped as GitOperationFailedError).stderr).toBe("something unexpected");
    });

    it("maps Unavailable with 'ssh'", () => {
      expect(mapError(connectErr(Code.Unavailable, "ssh not ready"))).toBeInstanceOf(SSHUnavailableError);
    });

    it("maps other Unavailable to a retryable UnavailableError", () => {
      const mapped = mapError(connectErr(Code.Unavailable, "paused source is still being torn down, retry shortly"));
      expect(mapped).toBeInstanceOf(UnavailableError);
      expect(mapped).toBeInstanceOf(SandboxError);
      expect((mapped as UnavailableError).retryable).toBe(true);
      expect(mapped.message).toContain("still being torn down");
    });

    it("maps InvalidArgument to InvalidArgumentError", () => {
      const mapped = mapError(connectErr(Code.InvalidArgument, "cwd ../outside: invalid argument"));
      expect(mapped).toBeInstanceOf(InvalidArgumentError);
      expect(mapped).toBeInstanceOf(SandboxError);
      expect(mapped.name).toBe("InvalidArgumentError");
    });

    it("omits the Connect code prefix from mapped error messages while preserving cause", () => {
      const wire = "tags[0]: must be at most 32 characters [string.max_len]";
      const raw = connectErr(Code.InvalidArgument, wire);
      const mapped = mapError(raw);
      expect(mapped).toBeInstanceOf(InvalidArgumentError);
      expect(mapped.message).toBe(wire);
      expect(mapped.cause).toBe(raw);
    });

    it("falls back to ConnectError.message when rawMessage is empty", () => {
      const raw = connectErr(Code.InvalidArgument, "");
      const mapped = mapError(raw);
      expect(mapped).toBeInstanceOf(InvalidArgumentError);
      expect(mapped.message).toBe(raw.message);
      expect(mapped.message).not.toBe("");
      expect(mapped.cause).toBe(raw);
    });

    it("omits the Connect code prefix in mapWriteError for DataLoss", () => {
      const wire = "incomplete write: sandbox wrote 2 of 4 bytes";
      const raw = connectErr(Code.DataLoss, wire);
      const mapped = mapWriteError(raw);
      expect(mapped).toBeInstanceOf(IncompleteWriteError);
      expect(mapped.message).toBe(wire);
      expect(mapped.cause).toBe(raw);
    });

    it("keeps a GOAWAY-cut stream's InvalidArgument 'protocol error' a plain SandboxError", () => {
      const mapped = mapError(connectErr(Code.InvalidArgument, "protocol error: incomplete envelope: unexpected EOF"));
      expect(mapped).not.toBeInstanceOf(InvalidArgumentError);
      expect(mapped.constructor).toBe(SandboxError);
      expect(mapped.message).toContain("protocol error");
    });

    it("keeps the data-plane-not-ready mapping ahead of the new codes", () => {
      expect(mapError(connectErr(Code.Unimplemented, "HTTP 404"))).toBeInstanceOf(DataPlaneNotReadyError);
    });

    it("maps registry credential errors to their own classes", () => {
      const missing = mapError(connectErr(Code.NotFound, "registry credential not found"));
      expect(missing).toBeInstanceOf(RegistryCredentialNotFoundError);
      expect(missing).not.toBeInstanceOf(SessionNotFoundError);
      const role = mapError(
        connectErr(
          Code.FailedPrecondition,
          "AWS role registry credentials are not available; use AWS access keys instead",
        ),
      );
      expect(role).toBeInstanceOf(RegistryCredentialRoleUnavailableError);
      expect(role).not.toBeInstanceOf(InvalidStateError);
    });

    it.each([
      { roots: ["name"] },
      { roots: ["workspace_id"] },
      { roots: ["tags"] },
      { roots: ["parent_template_id"] },
      { roots: ["build_env"] },
      { roots: ["base_image_id"] },
      { roots: ["resources"], fieldNumber: 7 },
      { roots: ["builder_spec", "tags"] },
      { roots: [""] },
    ])("keeps non-spec violations as invalid arguments for $roots", ({ roots, fieldNumber }) => {
      const details = roots.map((fieldName) => ({
        desc: ViolationsSchema,
        value: create(ViolationsSchema, {
          violations: [{ field: { elements: fieldName ? [{ fieldName, fieldNumber }] : [] } }],
        }),
      }));
      const err = new ConnectError("validation failed", Code.InvalidArgument, undefined, details);
      const mapped = mapTemplateSpecError(err);
      expect(mapped.constructor).toBe(InvalidArgumentError);
      expect(mapped.message).toContain("validation failed");
      expect(mapped.cause).toBe(err);
    });

    it("maps server template spec violations with spec JSON field paths", () => {
      const err = new ConnectError("validation failed", Code.InvalidArgument, undefined, [
        {
          desc: ViolationsSchema,
          value: create(ViolationsSchema, {
            violations: [
              create(ViolationSchema, {
                field: create(FieldPathSchema, {
                  elements: [
                    create(FieldPathElementSchema, { fieldName: "builder_spec" }),
                    create(FieldPathElementSchema, { fieldName: "steps", subscript: { case: "index", value: 0n } }),
                    create(FieldPathElementSchema, { fieldName: "run" }),
                  ],
                }),
                message: "exactly one of command or argv is required",
              }),
              create(ViolationSchema, {
                field: create(FieldPathSchema, {
                  elements: [
                    create(FieldPathElementSchema, { fieldName: "base" }),
                    create(FieldPathElementSchema, { fieldName: "container_image" }),
                    create(FieldPathElementSchema, { fieldName: "credential_id" }),
                  ],
                }),
                message: "value must be a valid UUID",
              }),
              create(ViolationSchema, {
                field: { elements: [{ fieldName: "resources", fieldNumber: 8 }, { fieldName: "cpu_cores" }] },
                message: "out of range",
              }),
            ],
          }),
        },
      ]);
      const mapped = mapTemplateSpecError(err);
      expect(mapped).toBeInstanceOf(TemplateSpecValidationError);
      expect(mapped).toBeInstanceOf(InvalidTemplateSpecError);
      expect(mapped).toBeInstanceOf(InvalidArgumentError);
      expect((mapped as TemplateSpecValidationError).violations.map((v) => v.field)).toEqual([
        "builderSpec.steps[0].run",
        "base.containerImage.credentialId",
        "resources.cpuCores",
      ]);
      expect(mapTemplateSpecError(connectErr(Code.InvalidArgument, "bad"))).not.toBeInstanceOf(
        TemplateSpecValidationError,
      );
    });

    it("maps unknown code to SandboxError", () => {
      expect(mapError(connectErr(Code.Internal, "internal error"))).toBeInstanceOf(SandboxError);
    });
  });
});

it.each(parityVectors.reasons)("extracts the cause of $reason", ({ reason, cause }) => {
  expect(sessionTerminationCause(reason)).toBe(cause);
});
it("keeps termination detail out of the cause", () => {
  fc.assert(
    fc.property(fc.stringMatching(/^[a-z_]{1,32}$/), fc.string(), (cause, detail) => {
      expect(sessionTerminationCause(`session_terminated: ${cause} :${detail}`)).toBe(cause);
    }),
  );
});
function gitFailure(stderr: string) {
  return mapError(
    new ConnectError(
      `git clone failed (exit_code=128); check the repository, ref and access token: ${stderr}`,
      Code.FailedPrecondition,
    ),
  );
}
it.each(parityVectors.git_failures)("classifies $stderr", ({ stderr, retryable }) => {
  expect(gitFailure(stderr)).toMatchObject({ stderr, retryable, exitCode: 128 });
});
it("terminal git failures outrank transient hints", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("TLS", "HTTP 503", "early EOF"),
      fc.stringMatching(/^[0-9a-f]{7,40}$/),
      fc.constantFrom("Permission denied", "Authentication failed", "Repository not found"),
      (retry, ref, terminal) => {
        const error = gitFailure(`${retry} ${ref} ${terminal}`);
        expect(error).toBeInstanceOf(GitOperationFailedError);
        expect(error).toMatchObject({ retryable: false });
      },
    ),
  );
});

// Node-agent wire text for Stat on a guest agent that predates the fs primitives; the Go and Python SDK tests use the same string.
const legacyGuestStatWireText = "guest_error: unknown request type: *sandboxv1.GuestRequest_Stat";

describe("legacy guest without a primitive", () => {
  it.each([Code.Unimplemented, Code.Internal])("maps code %s to CapabilityUnavailableError", (code) => {
    const mapped = mapError(new ConnectError(legacyGuestStatWireText, code));

    expect(mapped).toBeInstanceOf(CapabilityUnavailableError);
    expect((mapped as CapabilityUnavailableError).primitive).toBe("Stat");
    expect(mapped.cause).toBeInstanceOf(ConnectError);
  });

  it("keeps a guest I/O error out of CapabilityUnavailableError", () => {
    const mapped = mapError(new ConnectError("guest_error: read /home/tenki/f: input/output error", Code.Internal));

    expect(mapped).not.toBeInstanceOf(CapabilityUnavailableError);
  });
});

// Node-agent wire text for a refused unary ReadFile; the Go and Python SDK tests use the same string.
const fileTooLargeWireText =
  "file too large for ReadFile: size_bytes=1100000000 max_bytes=33554432; use ReadFileStream";

describe("FileTooLargeError", () => {
  it("maps a refused unary read with its sizes", () => {
    const mapped = mapError(new ConnectError(fileTooLargeWireText, Code.ResourceExhausted));

    expect(mapped).toBeInstanceOf(FileTooLargeError);
    expect(mapped).toBeInstanceOf(PublicFileTooLargeError);
    expect(mapped).not.toBeInstanceOf(QuotaExceededError);
    const tooLarge = mapped as FileTooLargeError;
    expect(tooLarge.operation).toBe("ReadFile");
    expect(tooLarge.sizeBytes).toBe(1100000000n);
    expect(tooLarge.maxBytes).toBe(33554432n);
    expect(tooLarge.message).toBe(fileTooLargeWireText);
    expect(tooLarge.name).toBe("FileTooLargeError");
  });

  it("maps a refused unary write", () => {
    const mapped = mapError(
      new ConnectError(
        "file too large for WriteFile: size_bytes=94371840 max_bytes=33554432; use WriteFileStream",
        Code.ResourceExhausted,
      ),
    );

    expect(mapped).toBeInstanceOf(FileTooLargeError);
    expect((mapped as FileTooLargeError).operation).toBe("WriteFile");
    expect((mapped as FileTooLargeError).sizeBytes).toBe(94371840n);
  });

  it("does not type a size with more digits than an int64 holds", () => {
    const mapped = mapError(
      new ConnectError(
        "file too large for ReadFile: size_bytes=12345678901234567890 max_bytes=33554432; use ReadFileStream",
        Code.ResourceExhausted,
      ),
    );

    expect(mapped).not.toBeInstanceOf(FileTooLargeError);
  });

  it("keeps other resource exhaustion as a quota error", () => {
    const mapped = mapError(new ConnectError("workspace quota exceeded", Code.ResourceExhausted));

    expect(mapped).toBeInstanceOf(QuotaExceededError);
    expect(mapped).not.toBeInstanceOf(FileTooLargeError);
  });
});

it("keeps authentication and permission errors even when the message suggests a git retry", () => {
  fc.assert(
    fc.property(
      fc.constantFrom(
        [Code.Unauthenticated, UnauthorizedError] as const,
        [Code.PermissionDenied, PermissionDeniedError] as const,
      ),
      fc.string(),
      ([code, expected], detail) => {
        const error = mapError(new ConnectError("git clone failed (exit_code=128); HTTP 503 " + detail, code));
        expect(error).toBeInstanceOf(expected);
      },
    ),
  );
});
