import { closeSync, constants, fstatSync, openSync, readSync, statSync, type Stats } from "node:fs";
import path from "node:path";
import { clone, create, fromJson, toJson, type JsonValue } from "@bufbuild/protobuf";

import { InvalidTemplateSpecError, TemplateSpecValidationError } from "./errors.js";
import type {
  TemplateBase as ProtoTemplateBase,
  TemplateBuildSpec as ProtoTemplateBuildSpec,
  TemplateRuntime as ProtoTemplateRuntime,
  TemplateRunStep,
  TemplateSnapshotCheck,
  TemplateSnapshotWhen,
  TemplateStep,
} from "./internal/proto/tenki/sandbox/v1/template_pb.js";
import {
  TemplateBaseSchema,
  TemplateBuildConfigSchema,
  TemplateBuildSpecSchema,
  TemplateCheckoutMode,
  TemplateCheckoutSchema,
  TemplateContainerImageSchema,
  TemplateContextSchema,
  TemplateCopyStepSchema,
  TemplateDockerfileSchema,
  TemplateExecReadyCheckSchema,
  TemplateHTTPReadyCheckSchema,
  TemplateMakeDirStepSchema,
  TemplatePackageStepSchema,
  TemplateProcessComposeRuntimeSchema,
  TemplateRemoveStepSchema,
  TemplateRenameStepSchema,
  TemplateResourcesSchema,
  TemplateRestartPolicy,
  TemplateRunStepSchema,
  TemplateRuntimeRunAt,
  TemplateRuntimeSchema,
  TemplateSnapshotCheckSchema,
  TemplateSnapshotMode,
  TemplateSnapshotWhenSchema,
  TemplateStartRuntimeSchema,
  TemplateStepSchema,
  TemplateSymlinkStepSchema,
  TemplateWriteFileStepSchema,
} from "./internal/proto/tenki/sandbox/v1/template_pb.js";
import { secretFileToProto, validSecretFiles, type RuntimeSecretFile } from "./secret-files.js";
import type { LocalContext } from "./template-context.js";

/** Spec version for the v1 base image "sandbox". */
export const TEMPLATE_SPEC_VERSION = "tenki.template.v1";

/** Builds on the v2 base image "sandbox-v2", whose account is sandbox in /home/sandbox. */
export const TEMPLATE_SPEC_VERSION_SANDBOX = "sandbox.template.v1";

/** @deprecated No longer accepted by servers; use TEMPLATE_SPEC_VERSION_SANDBOX. */
export const TEMPLATE_SPEC_VERSION_LUXOR = "luxor.template.v1";

/** Base image versions; the engine decides which ones a workspace may use. */
export const BASE_IMAGE_V1 = "v1";
export const BASE_IMAGE_V2 = "v2";
export type SandboxBaseImageVersion = typeof BASE_IMAGE_V1 | typeof BASE_IMAGE_V2;

const BASE_IMAGE_SANDBOX = "sandbox";
const BASE_IMAGE_SANDBOX_V2 = "sandbox-v2";

/** @internal */
export function isSandboxBase(base: string): base is SandboxBaseImageVersion {
  return base === BASE_IMAGE_V1 || base === BASE_IMAGE_V2;
}

/** @internal The syntax of a base name; which names exist is the engine's call. */
export function isWellFormedBase(base: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,31}$/.test(base);
}

/** A passwd account name or a numeric uid. */
const TEMPLATE_USER_RE = /^[a-z_][a-z0-9_-]*$|^(0|[1-9][0-9]*)$/;

/** An account name, or a uid the guest-agent resolves (at most 2147483647), in at most 32 characters. */
function validTemplateUser(user: string): boolean {
  if (exceedsCharacterLimit(user, 32) || !TEMPLATE_USER_RE.test(user)) return false;
  return !/^[0-9]/.test(user) || Number(user) <= 2147483647;
}

/** Default readiness deadline applied when a shorthand check list omits one. */
const DEFAULT_READY_TIMEOUT_SECONDS = 60;

export interface ContainerImageOptions {
  /** Only "linux/amd64" is supported; omitted means linux/amd64. */
  platform?: string;
  /** Replaces the image's USER for exec, build steps and the start command: a name, uid, name:group or uid:gid. */
  user?: string;
  /** Added to the image's ENV, replacing variables of the same name, for build steps, the start command and every command run in the sandbox. */
  env?: Record<string, string>;
  /** Registry credential (or its ID) to pull a private image with; omitted uses the workspace's credential for the image's registry, if any. */
  credential?: string | { id: string };
}

export interface DockerfileOptions {
  /**
   * Directory COPY and ADD read, uploaded when the template is created or updated. Omitted means the Dockerfile's
   * directory, or the current directory for Dockerfile text, when the Dockerfile has COPY or ADD.
   */
  context?: string;
  /** ARG values. They are stored with the template; pass secrets as build secrets instead. */
  buildArgs?: Record<string, string>;
  /** Registry credential (or its ID) to pull a private FROM image with; omitted uses the workspace's credential for the image's registry, if any. */
  credential?: string | { id: string };
}

const MAX_DOCKERFILE_BYTES = 262144;
const BUILD_ARG_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DOCKERFILE_DIRECTIVE = /^#[ \t\f\r]*(syntax|check|escape)[ \t\f\r]*=[ \t\f\r]*(.+)$/is;
const CONTEXT_INSTRUCTION = /^(COPY|ADD)[ \t\v\f\r]/i;
const RUN_HEREDOC = /^RUN\p{White_Space}+(?:--(?:''|"")*\p{White_Space}+)?<<(-?)["']?([^<"' \t\f\r]+)["']?$/iu;

const SHELL_LITERAL = /\\.|'[^']*'|"(?:[^"\\]|\\.)*"/g;
const HEREDOC_WORD = /\p{White_Space}[0-9]*<<[^<\p{White_Space}]/u;

// BuildKit uses Unicode whitespace, which includes U+0085 and excludes a mid-file BOM.
function trimDockerfileSpace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && /\p{White_Space}/u.test(value[start])) start++;
  while (end > start && /\p{White_Space}/u.test(value[end - 1])) end--;
  return value.slice(start, end);
}

// Match logical instructions and the single whole-command RUN heredoc supported by the server.
export function dockerfileReadsContext(content: string): boolean {
  let escape = "\\";
  let directives = true;
  let instruction = "";
  let terminator = "";
  let chomp = false;
  for (const raw of content.replace(/^\uFEFF/, "").split("\n")) {
    let length = raw.length;
    while (raw[length - 1] === "\r") length--;
    const line = raw.slice(0, length);
    if (terminator) {
      if ((chomp ? line.replace(/^\t+/, "") : line) === terminator) terminator = "";
      continue;
    }

    const trimmed = trimDockerfileSpace(line);
    if (directives) {
      const directive = DOCKERFILE_DIRECTIVE.exec(trimmed);
      directives = directive !== null;
      if (directive?.[1].toLowerCase() === "escape" && directive[2] === "`") escape = "`";
    }
    if (!trimmed || trimmed.startsWith("#")) continue;
    let end = line.length;
    while (line[end - 1] === " " || line[end - 1] === "\t") end--;
    if (line[end - 1] === escape && line[end - 2] !== escape) {
      instruction += line.slice(0, end - 1);
      continue;
    }
    const command = trimDockerfileSpace(instruction + line);
    instruction = "";
    if (CONTEXT_INSTRUCTION.test(command)) return true;
    const marker = RUN_HEREDOC.exec(command);
    if (marker) {
      chomp = marker[1] === "-";
      terminator = marker[2];
    } else if (/^RUN/i.test(command) && command.includes("<<")) {
      // The server rejects embedded heredocs. Never infer an upload from their bodies.
      if (HEREDOC_WORD.test(command.replace(SHELL_LITERAL, "_"))) return false;
    }
  }
  return CONTEXT_INSTRUCTION.test(trimDockerfileSpace(instruction));
}

function credentialIdOf(credential: string | { id: string } | undefined): string {
  return (typeof credential === "string" ? credential : credential?.id)?.trim() ?? "";
}

/** Read regular files and treat missing paths and directories as inline text. */
function readDockerfile(pathOrContent: string): { content: string; dir: string | undefined } {
  if (/[\r\n]/.test(pathOrContent)) return { content: pathOrContent, dir: undefined };
  let info;
  try {
    info = statSync(pathOrContent);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { content: pathOrContent, dir: undefined };
    throw new InvalidTemplateSpecError(`read Dockerfile ${pathOrContent}: ${err instanceof Error ? err.message : err}`);
  }
  if (info.isDirectory()) return { content: pathOrContent, dir: undefined };
  const tooLarge = `Dockerfile ${pathOrContent} is larger than ${MAX_DOCKERFILE_BYTES} bytes`;
  function checkFile(info: Stats): void {
    if (!info.isFile()) {
      throw new InvalidTemplateSpecError(`Dockerfile ${pathOrContent} is not a regular file`);
    }
    if (info.size > MAX_DOCKERFILE_BYTES) {
      throw new InvalidTemplateSpecError(tooLarge);
    }
  }

  checkFile(info);
  try {
    const fd = openSync(pathOrContent, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      checkFile(fstatSync(fd));
      const data = Buffer.allocUnsafe(MAX_DOCKERFILE_BYTES + 1);
      let size = 0;
      while (size < data.length) {
        const n = readSync(fd, data, size, data.length - size, null);
        if (n === 0) break;
        size += n;
      }
      if (size > MAX_DOCKERFILE_BYTES) {
        throw new InvalidTemplateSpecError(tooLarge);
      }
      return { content: data.toString("utf8", 0, size), dir: path.dirname(pathOrContent) };
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if (err instanceof InvalidTemplateSpecError) throw err;
    throw new InvalidTemplateSpecError(`read Dockerfile ${pathOrContent}: ${err instanceof Error ? err.message : err}`);
  }
}

export interface GitContextOptions {
  repo: string;
  /** Branch, tag, or commit SHA. */
  ref: string;
  checkout?: {
    /** Absolute guest path; defaults to the template workdir. */
    dest?: string;
    /** "contents" places repository contents in dest; "directory" under a child directory. */
    mode?: "contents" | "directory";
    /** Child directory name; only valid in directory mode. */
    name?: string;
  };
  ignore?: string[];
}

export interface TemplateStepOptions {
  name?: string;
}

export interface TemplateRunOptions extends TemplateStepOptions {
  workdir?: string;
  timeoutSeconds?: number;
  /** Runs the step as this user. Only "root" is accepted; omitted runs as the image's account. */
  user?: string;
}

export interface TemplateWriteFileOptions extends TemplateStepOptions {
  mode?: number;
}

export interface TemplateMkdirOptions extends TemplateStepOptions {
  parents?: boolean;
  mode?: number;
}

export interface TemplateRemoveOptions extends TemplateStepOptions {
  recursive?: boolean;
}

export type TemplateReadyCheck =
  | { port: number }
  | { http: string | { url: string; successStatusCodes?: number[] } }
  | { exec: string | { command?: string; argv?: string[]; timeoutSeconds?: number } };

export interface TemplateReadyWhen {
  timeoutSeconds?: number;
  pollIntervalSeconds?: number;
  checks?: TemplateReadyCheck[];
}

export type TemplateRunAt = "boot" | "build" | "manual";
export type TemplateRestartPolicyOption = "never" | "on-failure" | "always";
export type TemplateSnapshotModeOption = "filesystem" | "memory";

export interface TemplateRuntimeOptions {
  secretPolicies?: string[];
  /** Environment targets mapped to secret names in the launching workspace. */
  secretEnv?: Record<string, string>;
  secretFiles?: RuntimeSecretFile[];
  /** Environment targets mapped to workspace variable names in the launching workspace. */
  variableEnv?: Record<string, string>;
  runAt?: TemplateRunAt;
  restartPolicy?: TemplateRestartPolicyOption;
  snapshotMode?: TemplateSnapshotModeOption;
  readyWhen?: TemplateReadyCheck[] | TemplateReadyWhen;
  stopGraceSeconds?: number;
}

export interface TemplateStartOptions extends TemplateRuntimeOptions {
  workdir?: string;
}

export interface TemplateProcessComposeOptions extends TemplateRuntimeOptions {
  workdir?: string;
  /** Dotenv files loaded explicitly, workdir-relative. */
  envFiles?: string[];
}

export interface TemplateSpecResources {
  cpuCores?: number;
  memoryMb?: number;
  diskSizeGb?: number;
}

export interface TemplateSpecViolation {
  field: string;
  message: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTEXT_SHA256_RE = /^[0-9a-f]{64}$/;
const LOCALHOST_HTTP_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(\/.*)?$/;
const PACKAGE_RE = /^[^-\x00][^\x00]*$/;
const MAX_PATH_LENGTH = 4096;

const AUTHORED_ENUM_FIELDS: Record<string, Record<string, string>> = {
  "context.checkout.mode": {
    contents: "TEMPLATE_CHECKOUT_MODE_CONTENTS",
    directory: "TEMPLATE_CHECKOUT_MODE_DIRECTORY",
  },
  "runtime.runAt": {
    boot: "TEMPLATE_RUNTIME_RUN_AT_BOOT",
    build: "TEMPLATE_RUNTIME_RUN_AT_BUILD",
    manual: "TEMPLATE_RUNTIME_RUN_AT_MANUAL",
  },
  "runtime.run_at": {
    boot: "TEMPLATE_RUNTIME_RUN_AT_BOOT",
    build: "TEMPLATE_RUNTIME_RUN_AT_BUILD",
    manual: "TEMPLATE_RUNTIME_RUN_AT_MANUAL",
  },
  "runtime.restartPolicy": {
    never: "TEMPLATE_RESTART_POLICY_NEVER",
    "on-failure": "TEMPLATE_RESTART_POLICY_ON_FAILURE",
    always: "TEMPLATE_RESTART_POLICY_ALWAYS",
  },
  "runtime.restart_policy": {
    never: "TEMPLATE_RESTART_POLICY_NEVER",
    "on-failure": "TEMPLATE_RESTART_POLICY_ON_FAILURE",
    always: "TEMPLATE_RESTART_POLICY_ALWAYS",
  },
  "runtime.snapshotMode": {
    filesystem: "TEMPLATE_SNAPSHOT_MODE_FILESYSTEM",
    memory: "TEMPLATE_SNAPSHOT_MODE_MEMORY",
  },
  "runtime.snapshot_mode": {
    filesystem: "TEMPLATE_SNAPSHOT_MODE_FILESYSTEM",
    memory: "TEMPLATE_SNAPSHOT_MODE_MEMORY",
  },
};

function normalizeAuthoredEnums(value: JsonValue, toAuthored: boolean, path: string[] = []): JsonValue {
  if (Array.isArray(value)) return value.map((item) => normalizeAuthoredEnums(item, toAuthored, path));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, normalizeAuthoredEnums(item, toAuthored, [...path, key])]),
    );
  }
  if (typeof value !== "string") return value;

  const values = AUTHORED_ENUM_FIELDS[path.join(".")];
  if (!values) return value;
  if (!toAuthored) return values[value] ?? value;
  return Object.entries(values).find(([, protobufName]) => protobufName === value)?.[0] ?? value;
}

/** Immutable fluent builder for the typed template build spec; defaults to base image "sandbox". */
export class TemplateSpec {
  private proto: ProtoTemplateBuildSpec;
  private local?: LocalContext;
  /** Records a `fromBaseImage` value that is neither v1 nor v2, for `validate` to report. */
  private invalidBase = false;

  constructor() {
    this.proto = create(TemplateBuildSpecSchema, {
      specVersion: TEMPLATE_SPEC_VERSION,
      base: { source: { case: "image", value: BASE_IMAGE_SANDBOX } },
    });
  }

  /** Strictly decode authored JSON with short or protobuf enum names; unknown fields are rejected. */
  static fromJSON(json: string | JsonValue): TemplateSpec {
    let value: JsonValue;
    if (typeof json === "string") {
      try {
        value = JSON.parse(json) as JsonValue;
      } catch (err) {
        throw new InvalidTemplateSpecError(`invalid template spec JSON: ${err instanceof Error ? err.message : err}`, {
          cause: err instanceof Error ? err : undefined,
        });
      }
    } else {
      value = json;
    }
    try {
      return TemplateSpec.fromProto(fromJson(TemplateBuildSpecSchema, normalizeAuthoredEnums(value, false)));
    } catch (err) {
      if (err instanceof InvalidTemplateSpecError) throw err;
      throw new InvalidTemplateSpecError(`invalid template spec: ${err instanceof Error ? err.message : err}`, {
        cause: err instanceof Error ? err : undefined,
      });
    }
  }

  /** @internal */
  static fromProto(proto: ProtoTemplateBuildSpec): TemplateSpec {
    const spec = new TemplateSpec();
    spec.proto = clone(TemplateBuildSpecSchema, proto);
    return spec;
  }

  /** @internal */
  toProto(): ProtoTemplateBuildSpec {
    return clone(TemplateBuildSpecSchema, this.proto);
  }

  /** @internal Extract the managed runtime for direct Session launch. */
  toDirectRuntimeProto(): ProtoTemplateRuntime {
    const p = this.toProto();
    if (
      // A saved runtime spec may omit the base or keep the builder's default one; the launch base replaces either.
      (p.base?.source.case !== undefined &&
        !(p.base.source.case === "image" && p.base.source.value === BASE_IMAGE_SANDBOX)) ||
      p.context ||
      p.build ||
      p.steps.length ||
      p.resources
    ) {
      throw new InvalidTemplateSpecError(
        "directRuntime accepts runtime settings only; configure the launch image, base (fromBaseImage) and resources on create",
      );
    }
    const defaults = create(TemplateBuildSpecSchema, {
      specVersion: TEMPLATE_SPEC_VERSION,
      base: { source: { case: "image", value: BASE_IMAGE_SANDBOX } },
    });
    const filled = clone(TemplateBuildSpecSchema, p);
    if (filled.base?.source.case === undefined) filled.base = defaults.base;
    if (filled.specVersion.trim() === "") filled.specVersion = defaults.specVersion;
    const violations = this.violations(filled);
    if (violations.length) throw new TemplateSpecValidationError(violations);
    if (
      !p.runtime ||
      (p.runtime.runAt !== TemplateRuntimeRunAt.UNSPECIFIED && p.runtime.runAt !== TemplateRuntimeRunAt.BOOT)
    ) {
      throw new InvalidTemplateSpecError("directRuntime requires a boot runtime entrypoint");
    }
    if (p.runtime.entrypoint.case && !p.runtime.entrypoint.value.workdir)
      p.runtime.entrypoint.value.workdir = p.workdir;
    return p.runtime;
  }

  /** Authored JSON document with short enum values; `JSON.stringify(spec)` uses this. */
  toJSON(): JsonValue {
    return normalizeAuthoredEnums(toJson(TemplateBuildSpecSchema, this.proto), true);
  }

  /** Build on "v1" ("sandbox", TEMPLATE_SPEC_VERSION) or "v2" ("sandbox-v2", TEMPLATE_SPEC_VERSION_SANDBOX). */
  fromBaseImage(base: SandboxBaseImageVersion): TemplateSpec {
    const requested = typeof base === "string" ? base.trim() : "";
    if (!isSandboxBase(requested)) {
      const next = TemplateSpec.fromProto(this.proto);
      next.local = this.local;
      next.invalidBase = true;
      return next;
    }
    const v2 = requested === BASE_IMAGE_V2;
    const next = this.withBase({ case: "image", value: v2 ? BASE_IMAGE_SANDBOX_V2 : BASE_IMAGE_SANDBOX });
    next.proto.specVersion = v2 ? TEMPLATE_SPEC_VERSION_SANDBOX : TEMPLATE_SPEC_VERSION;
    return next;
  }

  /** Set the spec version, such as TEMPLATE_SPEC_VERSION_SANDBOX for a child of a template or snapshot on the v2 base. */
  specVersion(version: string): TemplateSpec {
    return this.update((p) => {
      p.specVersion = version.trim();
    });
  }

  /** Base on a Luxor-managed image ID or qualified Luxor registry ref; see fromContainerImage for OCI images. */
  fromImage(image: string): TemplateSpec {
    return this.withBase({ case: "image", value: image.trim() });
  }

  /**
   * Base on an OCI image such as "ubuntu:24.04" or "ghcr.io/acme/env@sha256:..."; the build pins tags to a digest.
   * Steps, exec and the start command run as the image's USER (or `options.user`) with its ENV (plus `options.env`) and WORKDIR.
   */
  fromContainerImage(ref: string, options?: ContainerImageOptions): TemplateSpec {
    return this.withBase({
      case: "containerImage",
      value: create(TemplateContainerImageSchema, {
        ref: ref.trim(),
        platform: options?.platform?.trim() ?? "",
        user: options?.user?.trim() ?? "",
        env: { ...options?.env },
        credentialId: credentialIdOf(options?.credential),
      }),
    });
  }

  /**
   * Build from a single-stage Dockerfile, given as a path or as its text. FROM becomes the container image base, RUN,
   * COPY, ADD and WORKDIR run in order with the USER and ENV in effect, and CMD or ENTRYPOINT becomes the start
   * command. The server rejects instructions it cannot translate, naming their line.
   */
  fromDockerfile(pathOrContent: string, options?: DockerfileOptions): TemplateSpec {
    const { content, dir } = readDockerfile(pathOrContent);
    const next = this.update((p) => {
      p.base = undefined;
      p.context = undefined;
      p.dockerfile = create(TemplateDockerfileSchema, {
        content,
        buildArgs: { ...options?.buildArgs },
        credentialId: credentialIdOf(options?.credential),
      });
    });
    next.local = undefined;
    if (options?.context !== undefined) next.local = { dir: options.context };
    else if (dockerfileReadsContext(content)) next.local = { dir };
    return next;
  }

  /** Base on a parent template. */
  fromTemplate(template: string | { id: string }): TemplateSpec {
    const id = typeof template === "string" ? template.trim() : template.id;
    return this.withBase({ case: "templateId", value: id });
  }

  /** Base on a parent snapshot. */
  fromSnapshot(snapshot: string | { id: string }): TemplateSpec {
    const id = typeof snapshot === "string" ? snapshot.trim() : snapshot.id;
    return this.withBase({ case: "snapshotId", value: id });
  }

  /** Backend-fetched Git build context; the .git directory is retained unless ignored. */
  withGitContext(context: GitContextOptions): TemplateSpec {
    const next = this.update((p) => {
      p.context = create(TemplateContextSchema, {
        source: { source: { case: "git", value: { repo: context.repo, ref: context.ref } } },
        ignore: [...(context.ignore ?? [])],
      });
      if (context.checkout) {
        p.context.checkout = create(TemplateCheckoutSchema, {
          dest: context.checkout.dest ?? "",
          mode:
            context.checkout.mode === "directory"
              ? TemplateCheckoutMode.DIRECTORY
              : context.checkout.mode === "contents"
                ? TemplateCheckoutMode.CONTENTS
                : TemplateCheckoutMode.UNSPECIFIED,
        });
        if (context.checkout.name !== undefined) p.context.checkout.name = context.checkout.name;
      }
    });
    next.local = undefined;
    return next;
  }

  /**
   * Sets the directory for copy steps. Create and update skip the upload when there are no explicit paths
   * or copy sources and no Dockerfile context.
   */
  withLocalContext(local: LocalContext = {}): TemplateSpec {
    const next = this.update((p) => {
      if (p.context?.source?.source.case !== "upload") p.context = undefined;
    });
    next.local = { dir: local.dir, paths: [...(local.paths ?? [])], ignore: [...(local.ignore ?? [])] };
    return next;
  }

  /** Uses an archive already uploaded with uploadTemplateContext as the build context. */
  withUploadedContext(sha256: string): TemplateSpec {
    const next = this.update((p) => {
      p.context = create(TemplateContextSchema, {
        ...(p.context?.source?.source.case === "upload"
          ? { checkout: p.context.checkout, ignore: p.context.ignore }
          : {}),
        source: { source: { case: "upload", value: { sha256: sha256.trim() } } },
      });
    });
    next.local = undefined;
    return next;
  }

  /**
   * The paths createTemplate and updateTemplate upload, if any. Copy steps use the current directory
   * when no context is set.
   */
  localContextToUpload(): LocalContext | undefined {
    const sources = this.proto.steps.flatMap((step) =>
      step.operation.case === "copy" ? [step.operation.value.src] : [],
    );
    if (this.local) {
      const paths = this.local.paths?.length ? [...this.local.paths] : sources;
      if (!paths.length && dockerfileReadsContext(this.proto.dockerfile?.content ?? "")) paths.push(".");
      if (!paths.length) return undefined;
      return { dir: this.local.dir, paths, ignore: [...(this.local.ignore ?? [])] };
    }
    if (this.proto.context === undefined && sources.length > 0) return { paths: sources };
    return undefined;
  }

  /** Default directory for Git checkout, build commands, and runtime processes. */
  workdir(path: string): TemplateSpec {
    return this.update((p) => {
      p.workdir = path;
    });
  }

  /**
   * Default user of sessions from this template, as a passwd name or a numeric uid. The build checks the account
   * exists and is not root after the last step; create it in a step, for example
   * `run("useradd -m user", { user: "root" })`. Other build steps keep running as the image's account.
   */
  user(user: string): TemplateSpec {
    return this.update((p) => {
      p.user = user;
    });
  }

  /** Persisted non-secret build environment, merged into any previous values. */
  buildEnv(env: Record<string, string>): TemplateSpec {
    return this.update((p) => {
      p.build ??= create(TemplateBuildConfigSchema, {});
      p.build.env = { ...p.build.env, ...env };
    });
  }

  /** Shell-form build command (sh -lc). */
  run(command: string, options?: TemplateRunOptions): TemplateSpec {
    return this.addStep(options?.name, { case: "run", value: runStep({ command }, options) });
  }

  /** Argv-form build command executed directly, without a shell. */
  runArgs(argv: string[], options?: TemplateRunOptions): TemplateSpec {
    return this.addStep(options?.name, { case: "run", value: runStep({ argv: [...argv] }, options) });
  }

  /**
   * Copy from the build context (src is context-relative) to an absolute guest path. Without withGitContext or
   * withUploadedContext, src is read from the local directory (see withLocalContext), which is uploaded when the
   * template is created or updated.
   */
  copy(src: string, dest: string, options?: TemplateStepOptions): TemplateSpec {
    return this.addStep(options?.name, { case: "copy", value: create(TemplateCopyStepSchema, { src, dest }) });
  }

  /** Write an inline small file at an absolute guest path. */
  writeFile(path: string, content: string | Uint8Array, options?: TemplateWriteFileOptions): TemplateSpec {
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : new Uint8Array(content);
    const value = create(TemplateWriteFileStepSchema, { path, content: bytes });
    if (options?.mode !== undefined) value.mode = options.mode;
    return this.addStep(options?.name, { case: "writeFile", value });
  }

  mkdir(path: string, options?: TemplateMkdirOptions): TemplateSpec {
    const value = create(TemplateMakeDirStepSchema, { path, parents: options?.parents ?? false });
    if (options?.mode !== undefined) value.mode = options.mode;
    return this.addStep(options?.name, { case: "mkdir", value });
  }

  remove(path: string, options?: TemplateRemoveOptions): TemplateSpec {
    return this.addStep(options?.name, {
      case: "remove",
      value: create(TemplateRemoveStepSchema, { path, recursive: options?.recursive ?? false }),
    });
  }

  rename(src: string, dest: string, options?: TemplateStepOptions): TemplateSpec {
    return this.addStep(options?.name, { case: "rename", value: create(TemplateRenameStepSchema, { src, dest }) });
  }

  symlink(target: string, path: string, options?: TemplateStepOptions): TemplateSpec {
    return this.addStep(options?.name, {
      case: "symlink",
      value: create(TemplateSymlinkStepSchema, { target, path }),
    });
  }

  apt(packages: string[], options?: TemplateStepOptions): TemplateSpec {
    return this.addPackageStep("apt", packages, options);
  }

  pip(packages: string[], options?: TemplateStepOptions): TemplateSpec {
    return this.addPackageStep("pip", packages, options);
  }

  npm(packages: string[], options?: TemplateStepOptions): TemplateSpec {
    return this.addPackageStep("npm", packages, options);
  }

  bun(packages: string[], options?: TemplateStepOptions): TemplateSpec {
    return this.addPackageStep("bun", packages, options);
  }

  /** Persisted process-scoped runtime environment, merged into any previous values. */
  runtimeEnv(env: Record<string, string>): TemplateSpec {
    return this.update((p) => {
      const runtime = ensureRuntime(p);
      runtime.env = { ...runtime.env, ...env };
    });
  }

  /** Single shell-form runtime start command. */
  start(command: string, options?: TemplateStartOptions): TemplateSpec {
    return this.setStart({ command }, options);
  }

  /** Single argv-form runtime start command. */
  startArgs(argv: string[], options?: TemplateStartOptions): TemplateSpec {
    return this.setStart({ argv: [...argv] }, options);
  }

  /** Runs the container image's ENTRYPOINT and CMD as the start command; the base must be a container image. */
  startFromImage(options?: TemplateStartOptions): TemplateSpec {
    return this.setStart({ fromImage: true }, options);
  }

  /** Process-compose supervised runtime; configPath and envFiles are workdir-relative. */
  processCompose(configPath: string, options?: TemplateProcessComposeOptions): TemplateSpec {
    return this.update((p) => {
      const runtime = ensureRuntime(p);
      runtime.entrypoint = {
        case: "processCompose",
        value: create(TemplateProcessComposeRuntimeSchema, {
          configPath,
          workdir: options?.workdir ?? "",
          envFiles: [...(options?.envFiles ?? [])],
        }),
      };
      applyRuntimeOptions(runtime, options);
    });
  }

  /** Readiness contract shared by build, boot, manual start, and cold fallback. */
  readyWhen(readyWhen: TemplateReadyCheck[] | TemplateReadyWhen): TemplateSpec {
    return this.update((p) => {
      ensureRuntime(p).readyWhen = readyWhenToProto(readyWhen);
    });
  }

  /** Default CPU/memory/disk for the build VM and launched sandboxes. */
  resources(resources: TemplateSpecResources): TemplateSpec {
    return this.update((p) => {
      p.resources = create(TemplateResourcesSchema, {
        cpuCores: resources.cpuCores ?? 0,
        memoryMb: resources.memoryMb ?? 0,
        diskSizeGb: resources.diskSizeGb ?? 0,
      });
    });
  }

  /** Best-effort local field/message violations; server validation remains authoritative. */
  validate(): TemplateSpecViolation[] {
    return this.violations(this.proto);
  }

  private violations(p: ProtoTemplateBuildSpec): TemplateSpecViolation[] {
    const v: TemplateSpecViolation[] = [];

    if (p.specVersion.trim() === "") {
      v.push({ field: "specVersion", message: "specVersion is required" });
    }
    if (this.invalidBase) {
      v.push({
        field: "base",
        message: `Invalid sandbox base version. Valid options: '${BASE_IMAGE_V1}', '${BASE_IMAGE_V2}'`,
      });
    }

    if (p.dockerfile) {
      if (p.steps.length > 0) {
        v.push({
          field: "steps",
          message: "steps cannot be combined with a Dockerfile: its RUN, COPY and ADD instructions are the steps",
        });
      }
      if (p.workdir !== "") {
        v.push({ field: "workdir", message: "workdir cannot be combined with a Dockerfile: use WORKDIR" });
      }
      if (p.context?.source?.source.case === "git") {
        v.push({
          field: "context.source.git",
          message: "a Dockerfile reads an uploaded build context, not a Git context",
        });
      }
      validateDockerfile(p.dockerfile, v);
    }
    if (!p.base || p.base.source.case === undefined) {
      if (!p.dockerfile) v.push({ field: "base", message: "exactly one base source is required" });
    } else if (p.base.source.case === "image" && p.base.source.value.trim() === "") {
      v.push({ field: "base.image", message: "image must not be empty" });
    } else if (p.base.source.case === "containerImage") {
      if (p.base.source.value.ref.trim() === "") {
        v.push({ field: "base.containerImage.ref", message: "container image reference cannot be empty" });
      }
      validateContainerImageEnv(p.base.source.value.env, v);
    } else if (p.base.source.case === "templateId" && !UUID_RE.test(p.base.source.value)) {
      v.push({ field: "base.templateId", message: "template_id must be a UUID" });
    } else if (p.base.source.case === "snapshotId" && !UUID_RE.test(p.base.source.value)) {
      v.push({ field: "base.snapshotId", message: "snapshot_id must be a UUID" });
    }

    validatePath(p.workdir, "workdir", v, false, "workdir");
    if (p.user !== "" && !validTemplateUser(p.user)) {
      v.push({
        field: "user",
        message:
          "user must be an account name or a uid without leading zeros (at most 2147483647), in at most 32 characters",
      });
    }

    if (p.context) {
      const source = p.context.source?.source;
      if (source?.case === "git") {
        validateLength(source.value.repo, "context.source.git.repo", 1, 4096, v);
        validateLength(source.value.ref, "context.source.git.ref", 1, 1024, v);
      } else if (source?.case === "upload") {
        if (!CONTEXT_SHA256_RE.test(source.value.sha256)) {
          v.push({
            field: "context.source.upload.sha256",
            message: "uploaded context SHA-256 must be 64 lowercase hex characters",
          });
        }
      } else {
        v.push({ field: "context.source", message: "a Git or uploaded context source is required" });
      }
      const checkout = p.context.checkout;
      if (checkout) {
        validatePath(checkout.dest, "context.checkout.dest", v, false, "dest");
        if (checkout.name !== undefined && checkout.mode !== TemplateCheckoutMode.DIRECTORY) {
          v.push({ field: "context.checkout.name", message: "checkout name is only valid in directory mode" });
        }
        if (
          checkout.name !== undefined &&
          (checkout.name === "." ||
            checkout.name === ".." ||
            checkout.name.includes("/") ||
            checkout.name.length < 1 ||
            exceedsCharacterLimit(checkout.name, 255))
        ) {
          v.push({ field: "context.checkout.name", message: "checkout name must be a safe 1-255 character name" });
        }
      }
      if (p.context.ignore.length > 256) {
        v.push({ field: "context.ignore", message: "at most 256 ignore rules are supported" });
      }
      p.context.ignore.forEach((rule, i) => validateLength(rule, `context.ignore[${i}]`, 0, 4096, v));
    }

    if (p.build && Object.keys(p.build.env).length > 256) {
      v.push({ field: "build.env", message: "at most 256 build environment variables are supported" });
    }

    if (p.steps.length > 256) {
      v.push({ field: "steps", message: "at most 256 steps are supported" });
    }
    p.steps.forEach((step, i) => validateStep(step, i, v));

    if (p.runtime) validateRuntime(p.runtime, p.base, v);

    if (p.resources) {
      const r = p.resources;
      if (r.cpuCores < 0 || r.cpuCores > 128) {
        v.push({ field: "resources.cpuCores", message: "cpu_cores must be between 0 and 128" });
      }
      if (r.memoryMb !== 0 && (r.memoryMb < 512 || r.memoryMb > 524288 || r.memoryMb % 2 !== 0)) {
        v.push({ field: "resources.memoryMb", message: "memory_mb must be 0 or an even value between 512 and 524288" });
      }
      if (r.diskSizeGb !== 0 && (r.diskSizeGb < 5 || r.diskSizeGb > 100)) {
        v.push({ field: "resources.diskSizeGb", message: "disk_size_gb must be 0 or between 5 and 100" });
      }
    }

    return v;
  }

  private update(mutate: (proto: ProtoTemplateBuildSpec) => void): TemplateSpec {
    const next = clone(TemplateBuildSpecSchema, this.proto);
    mutate(next);
    const spec = TemplateSpec.fromProto(next);
    spec.local = this.local;
    spec.invalidBase = this.invalidBase;
    return spec;
  }

  private withBase(source: ProtoTemplateBase["source"]): TemplateSpec {
    const next = clone(TemplateBuildSpecSchema, this.proto);
    next.base = create(TemplateBaseSchema, { source });
    const spec = TemplateSpec.fromProto(next);
    spec.local = this.local;
    return spec;
  }

  private addStep(name: string | undefined, operation: TemplateStep["operation"]): TemplateSpec {
    return this.update((p) => {
      const step = create(TemplateStepSchema, { operation });
      if (name !== undefined) step.name = name;
      p.steps.push(step);
    });
  }

  private addPackageStep(
    manager: "apt" | "pip" | "npm" | "bun",
    packages: string[],
    options?: TemplateStepOptions,
  ): TemplateSpec {
    return this.addStep(options?.name, {
      case: manager,
      value: create(TemplatePackageStepSchema, { packages: [...packages] }),
    });
  }

  private setStart(
    init: { command?: string; argv?: string[]; fromImage?: boolean },
    options?: TemplateStartOptions,
  ): TemplateSpec {
    return this.update((p) => {
      const runtime = ensureRuntime(p);
      runtime.entrypoint = {
        case: "start",
        value: create(TemplateStartRuntimeSchema, {
          command: init.command ?? "",
          argv: init.argv ?? [],
          workdir: options?.workdir ?? "",
          fromImage: init.fromImage ?? false,
        }),
      };
      applyRuntimeOptions(runtime, options);
    });
  }
}

function runStep(init: { command?: string; argv?: string[] }, options?: TemplateRunOptions): TemplateRunStep {
  return create(TemplateRunStepSchema, {
    command: init.command ?? "",
    argv: init.argv ?? [],
    workdir: options?.workdir ?? "",
    timeoutSeconds: options?.timeoutSeconds ?? 0,
    user: options?.user ?? "",
  });
}

function ensureRuntime(p: ProtoTemplateBuildSpec): ProtoTemplateRuntime {
  p.runtime ??= create(TemplateRuntimeSchema, {});
  return p.runtime;
}

function applyRuntimeOptions(runtime: ProtoTemplateRuntime, options?: TemplateRuntimeOptions): void {
  if (!options) return;
  if (options.secretFiles !== undefined) runtime.secretFiles = options.secretFiles.map(secretFileToProto);
  if (options.secretPolicies !== undefined) runtime.secretPolicies = [...options.secretPolicies];
  if (options.secretEnv !== undefined) runtime.secretEnv = { ...options.secretEnv };
  if (options.variableEnv !== undefined) runtime.variableEnv = { ...options.variableEnv };
  if (options.runAt !== undefined) {
    runtime.runAt =
      options.runAt === "boot"
        ? TemplateRuntimeRunAt.BOOT
        : options.runAt === "build"
          ? TemplateRuntimeRunAt.BUILD
          : TemplateRuntimeRunAt.MANUAL;
  }
  if (options.restartPolicy !== undefined) {
    runtime.restartPolicy =
      options.restartPolicy === "never"
        ? TemplateRestartPolicy.NEVER
        : options.restartPolicy === "always"
          ? TemplateRestartPolicy.ALWAYS
          : TemplateRestartPolicy.ON_FAILURE;
  }
  if (options.snapshotMode !== undefined) {
    runtime.snapshotMode =
      options.snapshotMode === "memory" ? TemplateSnapshotMode.MEMORY : TemplateSnapshotMode.FILESYSTEM;
  }
  if (options.readyWhen !== undefined) {
    runtime.readyWhen = readyWhenToProto(options.readyWhen);
  }
  if (options.stopGraceSeconds !== undefined) {
    runtime.stopGraceSeconds = options.stopGraceSeconds;
  }
}

function readyWhenToProto(readyWhen: TemplateReadyCheck[] | TemplateReadyWhen): TemplateSnapshotWhen {
  const options: TemplateReadyWhen = Array.isArray(readyWhen) ? { checks: readyWhen } : readyWhen;
  return create(TemplateSnapshotWhenSchema, {
    timeoutSeconds: options.timeoutSeconds ?? DEFAULT_READY_TIMEOUT_SECONDS,
    pollIntervalSeconds: options.pollIntervalSeconds ?? 0,
    checks: (options.checks ?? []).map(readyCheckToProto),
  });
}

function readyCheckToProto(check: TemplateReadyCheck): TemplateSnapshotCheck {
  if ("port" in check) {
    return create(TemplateSnapshotCheckSchema, { check: { case: "port", value: check.port } });
  }
  if ("http" in check) {
    const http = typeof check.http === "string" ? { url: check.http } : check.http;
    return create(TemplateSnapshotCheckSchema, {
      check: {
        case: "http",
        value: create(TemplateHTTPReadyCheckSchema, {
          url: http.url,
          successStatusCodes: [...(http.successStatusCodes ?? [])],
        }),
      },
    });
  }
  const exec = typeof check.exec === "string" ? { command: check.exec } : check.exec;
  return create(TemplateSnapshotCheckSchema, {
    check: {
      case: "exec",
      value: create(TemplateExecReadyCheckSchema, {
        command: exec.command ?? "",
        argv: [...(exec.argv ?? [])],
        timeoutSeconds: exec.timeoutSeconds ?? 0,
      }),
    },
  });
}

function contextRelative(path: string): boolean {
  return path !== "" && !path.startsWith("/") && path.split("/").every((part) => part !== "..");
}

function exceedsCharacterLimit(value: string, limit: number): boolean {
  if (value.length <= limit) return false;
  if (value.length > 2 * limit) return true;
  return Array.from(value).length > limit;
}

function validateLength(value: string, field: string, min: number, max: number, v: TemplateSpecViolation[]): void {
  if (value.length < min || exceedsCharacterLimit(value, max)) {
    v.push({ field, message: `must be between ${min} and ${max} characters` });
  }
}

function validatePath(value: string, field: string, v: TemplateSpecViolation[], required = true, noun = "path"): void {
  if (required && value === "") {
    v.push({ field, message: `${noun} is required` });
    return;
  }
  if (exceedsCharacterLimit(value, MAX_PATH_LENGTH)) {
    v.push({ field, message: `path must be at most ${MAX_PATH_LENGTH} characters` });
  }
  if (value !== "" && !value.startsWith("/")) {
    v.push({ field, message: `${noun} must be an absolute path` });
  }
}

function validateCommandOrArgv(
  value: { command: string; argv: string[] },
  field: string,
  v: TemplateSpecViolation[],
): void {
  if ((value.command !== "") === value.argv.length > 0) {
    v.push({ field, message: "exactly one of command or argv is required" });
  }
  if (exceedsCharacterLimit(value.command, 65536)) {
    v.push({ field: `${field}.command`, message: "command must be at most 65536 characters" });
  }
  if (value.argv.length > 1024) {
    v.push({ field: `${field}.argv`, message: "argv must contain at most 1024 items" });
  }
  value.argv.forEach((arg, i) => {
    if (arg === "") v.push({ field: `${field}.argv[${i}]`, message: "argv entries must not be empty" });
  });
}

function validateDockerfile(
  dockerfile: NonNullable<ProtoTemplateBuildSpec["dockerfile"]>,
  v: TemplateSpecViolation[],
): void {
  if (dockerfile.content.trim() === "")
    v.push({ field: "dockerfile.content", message: "Dockerfile content cannot be empty" });
  if (new TextEncoder().encode(dockerfile.content).length > MAX_DOCKERFILE_BYTES) {
    v.push({
      field: "dockerfile.content",
      message: `Dockerfile content supports at most ${MAX_DOCKERFILE_BYTES} bytes`,
    });
  }
  const entries = Object.entries(dockerfile.buildArgs);
  if (entries.length > 64)
    v.push({ field: "dockerfile.buildArgs", message: "Dockerfile build args support at most 64 entries" });
  for (const [key, value] of entries) {
    if (!BUILD_ARG_KEY_RE.test(key) || key.length > 128) {
      v.push({
        field: "dockerfile.buildArgs",
        message: `build arg ${JSON.stringify(key)} must match [A-Za-z_][A-Za-z0-9_]* and be at most 128 characters`,
      });
    }
    if (new TextEncoder().encode(value).length > 8192) {
      v.push({
        field: "dockerfile.buildArgs",
        message: `build arg ${JSON.stringify(key)} supports at most 8192 bytes`,
      });
    }
  }
}

function validateContainerImageEnv(env: Record<string, string>, v: TemplateSpecViolation[]): void {
  const entries = Object.entries(env);
  if (entries.length > 64) {
    v.push({
      field: "base.containerImage.env",
      message: "at most 64 container image environment variables are supported",
    });
  }
  for (const [key, value] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) {
      v.push({
        field: "base.containerImage.env",
        message: `environment name ${JSON.stringify(key)} must match [A-Za-z_][A-Za-z0-9_]* and be at most 128 characters`,
      });
    }
    if (new TextEncoder().encode(value).length > 8192 || value.includes("\0")) {
      v.push({
        field: "base.containerImage.env",
        message: `environment value for ${JSON.stringify(key)} must be at most 8192 bytes without NUL`,
      });
    }
  }
}

function validateStep(step: TemplateStep, index: number, v: TemplateSpecViolation[]): void {
  const op = step.operation;
  const field = `steps[${index}].${op.case ?? ""}`;
  if (step.name !== undefined && (step.name.length < 1 || exceedsCharacterLimit(step.name, 128))) {
    v.push({ field: `steps[${index}].name`, message: "step name must be between 1 and 128 characters" });
  }
  switch (op.case) {
    case undefined:
      v.push({ field: `steps[${index}]`, message: "exactly one step operation is required" });
      return;
    case "run":
      validateCommandOrArgv(op.value, field, v);
      validatePath(op.value.workdir, `${field}.workdir`, v, false, "workdir");
      if (op.value.timeoutSeconds < 0 || op.value.timeoutSeconds > 86400) {
        v.push({ field: `${field}.timeoutSeconds`, message: "timeout_seconds must be between 0 and 86400" });
      }
      if (op.value.user !== "" && op.value.user !== "root") {
        v.push({ field: `${field}.user`, message: 'run steps accept only user "root"' });
      }
      return;
    case "copy":
      if (!contextRelative(op.value.src)) {
        v.push({ field: `${field}.src`, message: "src must be context-relative and cannot traverse above context" });
      }
      if (exceedsCharacterLimit(op.value.src, MAX_PATH_LENGTH)) {
        v.push({ field: `${field}.src`, message: `src must be at most ${MAX_PATH_LENGTH} characters` });
      }
      validatePath(op.value.dest, `${field}.dest`, v, true, "dest");
      return;
    case "writeFile":
      validatePath(op.value.path, `${field}.path`, v);
      if (op.value.content.byteLength > 1048576) {
        v.push({ field: `${field}.content`, message: "content must be at most 1 MiB" });
      }
      if (op.value.mode !== undefined && (op.value.mode < 0 || op.value.mode > 4095)) {
        v.push({ field: `${field}.mode`, message: "mode must be between 0 and 4095" });
      }
      return;
    case "mkdir":
      validatePath(op.value.path, `${field}.path`, v);
      if (op.value.mode !== undefined && (op.value.mode < 0 || op.value.mode > 4095)) {
        v.push({ field: `${field}.mode`, message: "mode must be between 0 and 4095" });
      }
      return;
    case "remove":
      validatePath(op.value.path, `${field}.path`, v);
      return;
    case "rename":
      validatePath(op.value.src, `${field}.src`, v);
      validatePath(op.value.dest, `${field}.dest`, v);
      return;
    case "symlink":
      validateLength(op.value.target, `${field}.target`, 1, 4096, v);
      validatePath(op.value.path, `${field}.path`, v);
      return;
    case "apt":
    case "pip":
    case "npm":
    case "bun":
      if (op.value.packages.length === 0) {
        v.push({ field: `${field}.packages`, message: "at least one package is required" });
      } else if (op.value.packages.length > 1024) {
        v.push({ field: `${field}.packages`, message: "at most 1024 packages are supported" });
      }
      if (new Set(op.value.packages).size !== op.value.packages.length) {
        v.push({ field: `${field}.packages`, message: "packages must be unique" });
      }
      op.value.packages.forEach((pkg, i) => {
        if (!PACKAGE_RE.test(pkg)) {
          v.push({
            field: `${field}.packages[${i}]`,
            message: "package name must be non-empty and cannot start with -",
          });
        }
      });
      return;
  }
}

function validateRuntime(
  runtime: ProtoTemplateRuntime,
  base: ProtoTemplateBuildSpec["base"],
  v: TemplateSpecViolation[],
): void {
  const secretCount = Object.keys(runtime.secretEnv).length;
  const variableCount = Object.keys(runtime.variableEnv).length;
  if (!validSecretFiles(runtime.secretFiles, secretCount + variableCount))
    v.push({ field: "runtime.secretFiles", message: "invalid secret file declaration" });
  if (secretCount > 64) v.push({ field: "runtime.secretEnv", message: "at most 64 secret references are supported" });
  for (const [target, name] of Object.entries(runtime.secretEnv)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(target))
      v.push({ field: "runtime.secretEnv", message: "invalid environment target" });
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,127}$/.test(name))
      v.push({ field: "runtime.secretEnv", message: "invalid workspace secret name" });
    if (Object.hasOwn(runtime.env, target))
      v.push({ field: "runtime.secretEnv", message: "secret target conflicts with runtime environment" });
  }
  if (variableCount > 0 && secretCount + variableCount > 64)
    v.push({ field: "runtime.variableEnv", message: "at most 64 secret and variable references are supported" });
  for (const [target, name] of Object.entries(runtime.variableEnv)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(target))
      v.push({ field: "runtime.variableEnv", message: "invalid environment target" });
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,127}$/.test(name))
      v.push({ field: "runtime.variableEnv", message: "invalid workspace variable name" });
    if (Object.hasOwn(runtime.env, target))
      v.push({ field: "runtime.variableEnv", message: "variable target conflicts with runtime environment" });
    if (Object.hasOwn(runtime.secretEnv, target))
      v.push({ field: "runtime.variableEnv", message: "variable target conflicts with secretEnv" });
  }
  if (Object.keys(runtime.env).length > 256) {
    v.push({ field: "runtime.env", message: "at most 256 runtime environment variables are supported" });
  }
  if (runtime.entrypoint.case === undefined) {
    v.push({ field: "runtime", message: "exactly one runtime entrypoint is required" });
  }
  if (runtime.entrypoint.case === "start") {
    const start = runtime.entrypoint.value;
    if (start.fromImage) {
      if (start.command !== "" || start.argv.length > 0) {
        v.push({ field: "runtime.start", message: "from_image cannot be combined with command or argv" });
      }
      if (base?.source.case !== "containerImage") {
        v.push({ field: "runtime.start.fromImage", message: "from_image requires a container image base" });
      }
    } else {
      validateCommandOrArgv(start, "runtime.start", v);
    }
    validatePath(runtime.entrypoint.value.workdir, "runtime.start.workdir", v, false, "workdir");
  }
  if (runtime.entrypoint.case === "processCompose") {
    const pc = runtime.entrypoint.value;
    if (!contextRelative(pc.configPath)) {
      v.push({
        field: "runtime.processCompose.configPath",
        message: "config_path must be workdir-relative and cannot traverse above it",
      });
    }
    if (exceedsCharacterLimit(pc.configPath, MAX_PATH_LENGTH)) {
      v.push({
        field: "runtime.processCompose.configPath",
        message: `config_path must be at most ${MAX_PATH_LENGTH} characters`,
      });
    }
    if (pc.envFiles.length > 32) {
      v.push({ field: "runtime.processCompose.envFiles", message: "at most 32 env_files are supported" });
    }
    if (new Set(pc.envFiles).size !== pc.envFiles.length) {
      v.push({ field: "runtime.processCompose.envFiles", message: "env_files must be unique" });
    }
    pc.envFiles.forEach((file, i) => {
      if (!contextRelative(file)) {
        v.push({
          field: `runtime.processCompose.envFiles[${i}]`,
          message: "env_files must be workdir-relative and cannot traverse above it",
        });
      }
      if (exceedsCharacterLimit(file, MAX_PATH_LENGTH)) {
        v.push({
          field: `runtime.processCompose.envFiles[${i}]`,
          message: `env_file must be at most ${MAX_PATH_LENGTH} characters`,
        });
      }
    });
    validatePath(pc.workdir, "runtime.processCompose.workdir", v, false, "workdir");
  }
  if (runtime.runAt === TemplateRuntimeRunAt.BUILD && !runtime.readyWhen) {
    v.push({ field: "runtime.readyWhen", message: "build runtime requires ready_when" });
  }
  if (runtime.snapshotMode !== TemplateSnapshotMode.UNSPECIFIED && runtime.runAt !== TemplateRuntimeRunAt.BUILD) {
    v.push({ field: "runtime.snapshotMode", message: "snapshot_mode is only valid for build runtime" });
  }
  if (runtime.stopGraceSeconds < 0 || runtime.stopGraceSeconds > 300) {
    v.push({ field: "runtime.stopGraceSeconds", message: "stop_grace_seconds must be between 0 and 300" });
  }
  if (runtime.readyWhen) validateReadyWhen(runtime.readyWhen, "runtime.readyWhen", v);
}

function validateReadyWhen(readyWhen: TemplateSnapshotWhen, field: string, v: TemplateSpecViolation[]): void {
  if (readyWhen.timeoutSeconds < 1 || readyWhen.timeoutSeconds > 86400) {
    v.push({ field: `${field}.timeoutSeconds`, message: "timeout_seconds must be between 1 and 86400" });
  }
  if (readyWhen.pollIntervalSeconds < 0 || readyWhen.pollIntervalSeconds > 60) {
    v.push({ field: `${field}.pollIntervalSeconds`, message: "poll_interval_seconds must be between 0 and 60" });
  }
  if (readyWhen.checks.length > 64) {
    v.push({ field: `${field}.checks`, message: "at most 64 readiness checks are supported" });
  }
  readyWhen.checks.forEach((check, i) => {
    const checkField = `${field}.checks[${i}]`;
    switch (check.check.case) {
      case undefined:
        v.push({ field: checkField, message: "exactly one readiness check is required" });
        return;
      case "port":
        if (check.check.value < 1 || check.check.value > 65535) {
          v.push({ field: `${checkField}.port`, message: "port must be between 1 and 65535" });
        }
        return;
      case "http":
        if (
          exceedsCharacterLimit(check.check.value.url, MAX_PATH_LENGTH) ||
          !LOCALHOST_HTTP_RE.test(check.check.value.url)
        ) {
          v.push({ field: `${checkField}.http.url`, message: "url must target localhost over http(s)" });
        }
        if (check.check.value.successStatusCodes.length > 100) {
          v.push({ field: `${checkField}.http.successStatusCodes`, message: "at most 100 status codes are supported" });
        }
        if (new Set(check.check.value.successStatusCodes).size !== check.check.value.successStatusCodes.length) {
          v.push({ field: `${checkField}.http.successStatusCodes`, message: "status codes must be unique" });
        }
        check.check.value.successStatusCodes.forEach((code, codeIndex) => {
          if (code < 100 || code > 599) {
            v.push({
              field: `${checkField}.http.successStatusCodes[${codeIndex}]`,
              message: "status code must be between 100 and 599",
            });
          }
        });
        return;
      case "exec":
        validateCommandOrArgv(check.check.value, `${checkField}.exec`, v);
        if (check.check.value.timeoutSeconds < 0 || check.check.value.timeoutSeconds > 300) {
          v.push({ field: `${checkField}.exec.timeoutSeconds`, message: "timeout_seconds must be between 0 and 300" });
        }
        return;
    }
  });
}
