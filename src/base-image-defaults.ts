import type {
  BaseImageDefaults as ProtoBaseImageDefaults,
  SandboxWarning as ProtoSandboxWarning,
} from "./internal/proto/tenki/sandbox/v1/sandbox_pb.js";
import { sandboxWarningsFromProto, type SandboxWarning } from "./warning.js";

/** What a sandbox in a workspace gets when its request names no base. */
export interface BaseImageDefaults {
  workspaceId: string;
  /** "v1" or "v2". */
  baseImageVersion: string;
  baseImageId: string;
  /** The guest account and its home directory. */
  user: string;
  workdir: string;
  /** Versions a request may name, for pickers; the server still decides. */
  availableBaseImageVersions: string[];
  /** What a template that names no specVersion and no base gets; it can differ from the sandbox base. */
  template: TemplateBaseImageDefaults;
  warnings: SandboxWarning[];
}

/** What a template that names no specVersion and no base gets. */
export interface TemplateBaseImageDefaults {
  baseImageVersion: string;
  baseImageId: string;
  specVersion: string;
  user: string;
  workdir: string;
  /** The default checkout directory of a template with a Git context. */
  gitWorkdir: string;
}

export function baseImageDefaultsFromProto(
  defaults: ProtoBaseImageDefaults | undefined,
  warnings: ProtoSandboxWarning[],
): BaseImageDefaults {
  const template = defaults?.template;
  return {
    workspaceId: defaults?.workspaceId ?? "",
    baseImageVersion: defaults?.baseImageVersion ?? "",
    baseImageId: defaults?.baseImageId ?? "",
    user: defaults?.user ?? "",
    workdir: defaults?.workdir ?? "",
    availableBaseImageVersions: [...(defaults?.availableBaseImageVersions ?? [])],
    template: {
      baseImageVersion: template?.baseImageVersion ?? "",
      baseImageId: template?.baseImageId ?? "",
      specVersion: template?.specVersion ?? "",
      user: template?.user ?? "",
      workdir: template?.workdir ?? "",
      gitWorkdir: template?.gitWorkdir ?? "",
    },
    warnings: sandboxWarningsFromProto(warnings),
  };
}
