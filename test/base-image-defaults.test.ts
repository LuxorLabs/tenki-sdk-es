import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TenkiSandbox } from "../src/client.js";
import { PermissionDeniedError } from "../src/errors.js";
import {
  BaseImageDefaultsSchema,
  GetBaseImageDefaultsResponseSchema,
  SandboxWarningCode,
  SandboxWarningSchema,
  TemplateBaseImageDefaultsSchema,
} from "../src/internal/proto/tenki/sandbox/v1/sandbox_pb.js";

function makeClient(getBaseImageDefaults: unknown): TenkiSandbox {
  const client = Object.create(TenkiSandbox.prototype) as TenkiSandbox & { rpcClient: Record<string, unknown> };
  client.rpcClient = { getBaseImageDefaults };
  return client;
}

describe("getBaseImageDefaults", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("When the workspace has defaults then should return them with the warnings", async () => {
    const getBaseImageDefaults = vi.fn(async (req: { workspaceId: string }) => {
      expect(req.workspaceId).toBe("ws-1");
      return create(GetBaseImageDefaultsResponseSchema, {
        defaults: create(BaseImageDefaultsSchema, {
          workspaceId: "ws-1",
          baseImageVersion: "v1",
          baseImageId: "sandbox",
          user: "tenki",
          workdir: "/home/tenki",
          availableBaseImageVersions: ["v1", "v2"],
          template: create(TemplateBaseImageDefaultsSchema, {
            baseImageVersion: "v2",
            baseImageId: "sandbox-v2",
            specVersion: "sandbox.template.v1",
            user: "sandbox",
            workdir: "/home/sandbox",
            gitWorkdir: "/home/sandbox/app",
          }),
        }),
        warnings: [
          create(SandboxWarningSchema, {
            code: SandboxWarningCode.BASE_IMAGE_V1_DEPRECATED,
            message: "base v1 is deprecated",
          }),
        ],
      });
    });

    const defaults = await makeClient(getBaseImageDefaults).getBaseImageDefaults(" ws-1 ");

    expect(defaults).toEqual({
      workspaceId: "ws-1",
      baseImageVersion: "v1",
      baseImageId: "sandbox",
      user: "tenki",
      workdir: "/home/tenki",
      availableBaseImageVersions: ["v1", "v2"],
      template: {
        baseImageVersion: "v2",
        baseImageId: "sandbox-v2",
        specVersion: "sandbox.template.v1",
        user: "sandbox",
        workdir: "/home/sandbox",
        gitWorkdir: "/home/sandbox/app",
      },
      warnings: [{ code: "BASE_IMAGE_V1_DEPRECATED", message: "base v1 is deprecated" }],
    });
  });

  it("When the server refuses then should throw the mapped error", async () => {
    const getBaseImageDefaults = vi.fn(async () => {
      throw new ConnectError("not a member of this workspace", Code.PermissionDenied);
    });

    await expect(makeClient(getBaseImageDefaults).getBaseImageDefaults()).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});
