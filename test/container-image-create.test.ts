import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TenkiSandbox } from "../src/client.js";
import { ContainerImageNotReadyError, ContainerImageUnsupportedError } from "../src/errors.js";
import { InjectionCredentialInput } from "../src/injection-credentials.js";
import {
  CreateSessionResponseSchema,
  SandboxSessionSchema,
  SessionState,
} from "../src/internal/proto/tenki/sandbox/v1/sandbox_pb.js";
import {
  GetTemplateBuildResponseSchema,
  TemplateBuildEventSchema,
  TemplateBuildSchema,
  TemplateBuildState,
} from "../src/internal/proto/tenki/sandbox/v1/template_pb.js";
import type { TemplateBuildEvent } from "../src/template.js";

const connectMock = vi.hoisted(() => ({
  createClient: vi.fn(),
  createGrpcTransport: vi.fn(() => ({ kind: "transport" })),
  Http2SessionManager: vi.fn(function () {
    return { connect: vi.fn(async () => "idle") };
  }),
}));

vi.mock("@connectrpc/connect", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@connectrpc/connect")>();
  return { ...actual, createClient: connectMock.createClient };
});

vi.mock("@connectrpc/connect-node", () => ({
  createGrpcTransport: connectMock.createGrpcTransport,
  Http2SessionManager: connectMock.Http2SessionManager,
}));

const BUILD_ID = "01a23a41-a2e7-7abc-a8d4-64154c920c8e";

function notReady() {
  return new ConnectError(
    `IMAGE_NOT_READY: the container image is being prepared; follow template build ${BUILD_ID} or retry the create`,
    Code.FailedPrecondition,
  );
}

function running() {
  return create(CreateSessionResponseSchema, {
    session: create(SandboxSessionSchema, { id: "session-1", state: SessionState.RUNNING }),
  });
}

function build(state: TemplateBuildState, failure?: { code: string; message: string }) {
  return create(GetTemplateBuildResponseSchema, {
    build: create(TemplateBuildSchema, {
      id: BUILD_ID,
      templateId: "template-1",
      state,
      failure,
      events: [create(TemplateBuildEventSchema, { event: { case: "log", value: { phase: "image", data: "pulled" } } })],
    }),
  });
}

function makeSdk(rpcClient: object): TenkiSandbox {
  connectMock.createClient.mockReturnValue(rpcClient);
  return new TenkiSandbox({ authToken: "tk_test", transport: {} as never });
}

describe("create({ containerImage })", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    [undefined, 3_600_000],
    [500, 500],
    [7_200_000, 3_600_000],
  ])("bounds image preparation when waitTimeoutMs is %s", async (waitTimeoutMs, expected) => {
    const sdk = makeSdk({ createSession: vi.fn().mockRejectedValueOnce(notReady()).mockResolvedValueOnce(running()) });
    const wait = vi.spyOn(sdk, "waitForTemplateBuild").mockRejectedValue(new Error("stop"));
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    const timer = vi.spyOn(AbortSignal, "timeout");
    try {
      await expect(sdk.create({ containerImage: "alpine", waitTimeoutMs })).rejects.toThrow("stop");
      expect(wait).toHaveBeenCalledOnce();
      expect(timer).toHaveBeenCalledWith(expected);
    } finally {
      timer.mockRestore();
      clock.mockRestore();
    }
  });

  it("keeps the original preparation deadline when a second build starts", async () => {
    const sdk = makeSdk({ createSession: vi.fn().mockRejectedValue(notReady()) });
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    const wait = vi.spyOn(sdk, "waitForTemplateBuild").mockImplementation(async () => {
      clock.mockReturnValue(1500);
      return {} as Awaited<ReturnType<typeof sdk.waitForTemplateBuild>>;
    });
    try {
      await expect(sdk.create({ containerImage: "alpine", waitTimeoutMs: 500 })).rejects.toMatchObject({
        name: "TimeoutError",
      });
      expect(wait).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  });

  it("waits for the image build, reports its events, then retries the create", async () => {
    const rpcClient = {
      createSession: vi.fn().mockRejectedValueOnce(notReady()).mockResolvedValueOnce(running()),
      getTemplateBuild: vi.fn(async () => build(TemplateBuildState.READY)),
    };
    const events: TemplateBuildEvent[] = [];

    const session = await makeSdk(rpcClient).create({
      containerImage: {
        ref: " python:3.12-slim ",
        credential: { id: "cred-1" },
        onBuildEvent: (e) => void events.push(e),
      },
    });

    expect(session.id).toBe("session-1");
    expect(rpcClient.createSession).toHaveBeenCalledTimes(2);
    const request = rpcClient.createSession.mock.calls[0]?.[0];
    expect(request.containerImage).toEqual(
      expect.objectContaining({ ref: "python:3.12-slim", credentialId: "cred-1", failIfNotReady: true }),
    );
    expect(request.registryRef).toBeUndefined();
    expect(request.cpuCores).toBeUndefined();
    expect(rpcClient.getTemplateBuild.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ buildId: BUILD_ID }));
    expect(events).toEqual([expect.objectContaining({ type: "log", data: "pulled" })]);
  });

  it("bounds the local image build wait without retrying create after expiry", async () => {
    const rpcClient = { createSession: vi.fn().mockRejectedValue(notReady()), getTemplateBuild: vi.fn() };
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(new Error("expired")));
    try {
      await expect(makeSdk(rpcClient).create({ containerImage: "python:3.12-slim" })).rejects.toThrow("expired");
      expect(timeout).toHaveBeenCalledWith(3_600_000);
      expect(rpcClient.getTemplateBuild).not.toHaveBeenCalled();
      expect(rpcClient.createSession).toHaveBeenCalledTimes(1);
    } finally {
      timeout.mockRestore();
    }
  });

  it("throws ContainerImageNotReadyError with the build when failIfNotReady is set", async () => {
    const rpcClient = { createSession: vi.fn().mockRejectedValue(notReady()), getTemplateBuild: vi.fn() };

    const err = await makeSdk(rpcClient)
      .create({ containerImage: { ref: "python:3.12-slim", failIfNotReady: true } })
      .catch((caught: unknown) => caught);

    expect(err).toBeInstanceOf(ContainerImageNotReadyError);
    expect((err as ContainerImageNotReadyError).buildId).toBe(BUILD_ID);
    expect(rpcClient.getTemplateBuild).not.toHaveBeenCalled();
  });

  it.each([
    [notReady().rawMessage, ContainerImageNotReadyError, { buildId: BUILD_ID }],
    ["IMAGE_NO_SHELL: no shell", ContainerImageUnsupportedError, { code: "IMAGE_NO_SHELL" }],
  ] as const)(
    "preserves the image error and strips remote text with injected credentials for %s",
    async (text, kind, detail) => {
      const original = new ConnectError(text + " synthetic-marker", Code.FailedPrecondition);
      const rpc = { createSessionWithInjectionCredentials: vi.fn().mockRejectedValue(original) };
      const input = new InjectionCredentialInput("SYNTHETIC", new TextEncoder().encode("test"), [
        { origin: "https://example.invalid", methods: ["GET"], pathPrefix: "/", header: "Authorization" },
      ]);
      const err = await makeSdk(rpc)
        .createWithInjectionCredentials([input], { containerImage: { ref: "alpine", failIfNotReady: true } })
        .catch((caught: unknown) => caught);

      expect(err).toBeInstanceOf(kind);
      expect(err).toMatchObject({ ...detail, message: "session injection credential operation failed" });
      expect((err as Error).cause).toBeInstanceOf(ConnectError);
      expect((err as Error).cause).not.toBe(original);
      expect(String((err as Error).cause)).not.toContain("synthetic-marker");
    },
  );

  it("throws the image failure when the build fails", async () => {
    const rpcClient = {
      createSession: vi.fn().mockRejectedValue(notReady()),
      getTemplateBuild: vi.fn(async () =>
        build(TemplateBuildState.FAILED, { code: "IMAGE_NO_SHELL", message: "the image has no /bin/sh" }),
      ),
    };

    await expect(makeSdk(rpcClient).create({ containerImage: "gcr.io/distroless/static" })).rejects.toBeInstanceOf(
      ContainerImageUnsupportedError,
    );
    expect(rpcClient.createSession).toHaveBeenCalledTimes(1);
  });

  it("rejects a container image combined with another source", async () => {
    const rpcClient = { createSession: vi.fn() };

    await expect(
      makeSdk(rpcClient).create({ containerImage: "python:3.12-slim", image: "pub/polyglot:prod" }),
    ).rejects.toThrow("Only one of image, containerImage, snapshotId, or fromTemplateSpec may be set");
    expect(rpcClient.createSession).not.toHaveBeenCalled();
  });
});
