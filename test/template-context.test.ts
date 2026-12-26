import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { gunzipSync } from "node:zlib";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TenkiSandbox } from "../src/client.js";
import { PermissionDeniedError, TemplateSpecValidationError } from "../src/errors.js";
import type {
  BeginTemplateContextUploadRequest,
  CompleteTemplateContextUploadRequest,
  CreateTemplateRequest,
  GetTemplateContextRequest,
  UploadTemplateContextPartRequest,
} from "../src/internal/proto/tenki/sandbox/v1/template_pb.js";
import {
  BeginTemplateContextUploadResponseSchema,
  CompleteTemplateContextUploadResponseSchema,
  CreateTemplateResponseSchema,
  GetTemplateContextResponseSchema,
  GetTemplateResponseSchema,
  TemplateContextArchiveSchema,
  TemplateSchema,
  UpdateTemplateResponseSchema,
  UploadTemplateContextPartResponseSchema,
} from "../src/internal/proto/tenki/sandbox/v1/template_pb.js";
import { newIgnoreMatcher, writeTemplateContextArchive, type LocalContext } from "../src/template-context.js";
import { TemplateSpec } from "../src/template-spec.js";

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

const EPOCH = 946684800;
const dirs: string[] = [];

afterEach(() => {
  vi.clearAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeContextFiles(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "luxor-context-test-"));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) {
    const full = path.join(dir, name);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, body, { mode: 0o644 });
  }
  return dir;
}

async function archiveContext(local: LocalContext): Promise<{ sha256: string; data: Buffer }> {
  const chunks: Buffer[] = [];
  const out = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
  });
  const { sha256, sizeBytes } = await writeTemplateContextArchive(local, out);
  const data = Buffer.concat(chunks);
  expect(sizeBytes).toBe(data.length);
  expect(sha256).toBe(createHash("sha256").update(data).digest("hex"));
  return { sha256, data };
}

interface TarEntry {
  name: string;
  mode: number;
  typeflag: string;
  link: string;
}

function readOctal(block: Buffer, offset: number, width: number): number {
  return parseInt(
    block
      .toString("ascii", offset, offset + width)
      .replace(/\0.*$/, "")
      .trim() || "0",
    8,
  );
}

function readString(block: Buffer, offset: number, width: number): string {
  return block.toString("utf8", offset, offset + width).replace(/\0.*$/s, "");
}

function archiveEntries(data: Buffer): TarEntry[] {
  const tar = gunzipSync(data);
  const entries: TarEntry[] = [];
  let pax: Record<string, string> = {};
  for (let offset = 0; offset < tar.length; ) {
    const block = tar.subarray(offset, offset + 512);
    offset += 512;
    if (block.every((byte) => byte === 0)) break;
    const checksum = readOctal(block, 148, 8);
    const copy = Buffer.from(block);
    copy.fill(" ", 148, 156);
    expect(copy.reduce((sum, byte) => sum + byte, 0)).toBe(checksum);
    expect([readOctal(block, 108, 8), readOctal(block, 116, 8), readOctal(block, 136, 12)]).toEqual([0, 0, EPOCH]);
    expect([readString(block, 265, 32), readString(block, 297, 32)]).toEqual(["", ""]);
    const size = readOctal(block, 124, 12);
    const typeflag = block.toString("ascii", 156, 157);
    const body = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    if (typeflag === "x") {
      for (const match of body.toString("utf8").matchAll(/^\d+ ([^=]+)=(.*)$/gm)) pax[match[1]!] = match[2]!;
      continue;
    }
    const prefix = readString(block, 345, 155);
    const name = pax.path ?? (prefix ? `${prefix}/` : "") + readString(block, 0, 100);
    entries.push({ name, mode: readOctal(block, 100, 8), typeflag, link: pax.linkpath ?? readString(block, 157, 100) });
    pax = {};
  }
  return entries;
}

describe("template build context archive", () => {
  it("keeps the hash stable across mtime and permission changes", async () => {
    const dir = writeContextFiles({ "app/index.js": "console.log(1)\n", "app/lib/util.js": "x\n" });
    const local = { dir, paths: ["./app"] };
    const first = await archiveContext(local);

    const later = new Date(Date.now() + 3600_000);
    utimesSync(path.join(dir, "app/index.js"), later, later);
    chmodSync(path.join(dir, "app/lib/util.js"), 0o600);
    expect((await archiveContext(local)).sha256).toBe(first.sha256);

    writeFileSync(path.join(dir, "app/index.js"), "console.log(2)\n");
    expect((await archiveContext(local)).sha256).not.toBe(first.sha256);
  });

  it("writes normalized entries with fixed modes", async () => {
    const dir = writeContextFiles({ "app/run.sh": "#!/bin/sh\n", "app/data.txt": "d" });
    chmodSync(path.join(dir, "app/run.sh"), 0o700);
    symlinkSync("data.txt", path.join(dir, "app/link"));
    const { data } = await archiveContext({ dir, paths: ["app"] });
    expect(archiveEntries(data)).toEqual([
      { name: "app/", mode: 0o755, typeflag: "5", link: "" },
      { name: "app/data.txt", mode: 0o644, typeflag: "0", link: "" },
      { name: "app/link", mode: 0o777, typeflag: "2", link: "data.txt" },
      { name: "app/run.sh", mode: 0o755, typeflag: "0", link: "" },
    ]);
  });

  it("round-trips names that do not fit a USTAR header", async () => {
    const long = `${"d".repeat(120)}/${"f".repeat(90)}.txt`;
    const longer = `${"x".repeat(150)}/${"y".repeat(150)}.txt`;
    const dir = writeContextFiles({ [long]: "a", [longer]: "b", "ü/ñ.txt": "c" });
    const { data } = await archiveContext({ dir, paths: ["."] });
    expect(archiveEntries(data).map((entry) => entry.name)).toEqual([
      `${"d".repeat(120)}/`,
      long,
      `${"x".repeat(150)}/`,
      longer,
      "ü/",
      "ü/ñ.txt",
    ]);
  });

  it("honours .dockerignore, .luxorignore and extra ignore rules", async () => {
    const dir = writeContextFiles({
      ".dockerignore": "# comment\napp/secret.txt\n!app\n**/*.log\n**/node_modules\napp/build\n!app/build/keep.txt\n",
      ".luxorignore": "app/notes.md\n",
      "app/index.js": "1",
      "app/secret.txt": "s",
      "app/notes.md": "n",
      "app/debug.log": "l",
      "app/node_modules/x/index.js": "m",
      "app/build/out.js": "o",
      "app/build/keep.txt": "k",
      "app/deep/node_modules/y.js": "m",
      "app/deep/ok.js": "ok",
      "outside/not-a-copy-source.js": "x",
    });
    const { data } = await archiveContext({
      dir,
      paths: ["app"],
      ignore: ["app/deep/ok.js", "!app/deep/ok.js"],
    });
    expect(archiveEntries(data).map((entry) => entry.name)).toEqual([
      "app/",
      "app/build/",
      "app/build/keep.txt",
      "app/deep/",
      "app/deep/ok.js",
      "app/index.js",
    ]);
  });

  it.each([
    [["*.md"], "README.md", true],
    [["*.md"], "docs/README.md", false],
    [["**/*.md"], "docs/README.md", true],
    [["/docs"], "docs/a/b.txt", true],
    [["docs/*/b.txt"], "docs/a/b.txt", true],
    [["f?o"], "foo", true],
    [["[a-c].txt"], "b.txt", true],
    [["[^a-c].txt"], "b.txt", false],
    [["*", "!keep"], "keep", false],
    [["*", "!keep", "keep"], "keep", true],
    [["app/secret.txt", "!app"], "app/secret.txt", true],
    [["*", "!app"], "app/deep/file.txt", false],
    [["*", "!app", "app/secret.txt"], "app/secret.txt", true],
    [["app/secret.txt", "!app/secret.txt"], "app/secret.txt", false],
    [["a.b"], "axb", false],
  ])("ignore rules %j exclude %s: %s", (rules, name, want) => {
    expect(newIgnoreMatcher(rules).excludes(name)).toBe(want);
  });

  function writeLinkedContext(): string {
    const base = writeContextFiles({
      "outside/secret.txt": "secret",
      "outside/sub/secret.txt": "secret",
      "context-sibling/secret.txt": "secret",
      "context/data/file.txt": "f",
      "context/data/sub/deep.txt": "d",
      "context/a/b/keep.txt": "k",
    });
    const dir = path.join(base, "context");
    const links = {
      absolute: path.join(base, "outside"),
      relative: "../outside",
      chain: "hop",
      hop: "relative",
      "a/nested": path.join(base, "outside"),
      "a/up": "b/../../..",
      file: path.join(base, "outside/secret.txt"),
      sibling: "../context-sibling",
      inside: "data",
      "inside-chain": "inside",
      "a/inside-up": "../data",
      "inside-abs": path.join(dir, "data"),
      "data/file-ref": "file.txt",
      "../context-link": dir,
    };
    for (const [name, target] of Object.entries(links)) symlinkSync(target, path.join(dir, name));
    return dir;
  }

  it.each([
    "absolute/secret.txt",
    "absolute/sub",
    "relative/secret.txt",
    "chain/secret.txt",
    "a/nested/secret.txt",
    "a/up/outside/secret.txt",
    "file",
    "absolute",
    "sibling/secret.txt",
  ])("rejects a source that leaves the context through a link: %s", async (source) => {
    await expect(archiveContext({ dir: writeLinkedContext(), paths: [source] })).rejects.toThrow(
      "outside the build context",
    );
  });

  it.each([
    ["inside/file.txt", ["inside/", "inside/file.txt"]],
    ["inside/sub", ["inside/", "inside/sub/", "inside/sub/deep.txt"]],
    ["inside-chain/file.txt", ["inside-chain/", "inside-chain/file.txt"]],
    ["a/inside-up/file.txt", ["a/", "a/inside-up/", "a/inside-up/file.txt"]],
    ["inside-abs/file.txt", ["inside-abs/", "inside-abs/file.txt"]],
    ["inside", ["inside"]],
    ["data", ["data/", "data/file-ref", "data/file.txt", "data/sub/", "data/sub/deep.txt"]],
  ])("follows links that stay inside the context: %s", async (source, want) => {
    const dir = writeLinkedContext();
    for (const root of [dir, path.join(dir, "../context-link")]) {
      const { data } = await archiveContext({ dir: root, paths: [source] });
      expect(archiveEntries(data).map((entry) => entry.name)).toEqual(want);
    }
  });

  it.each(["data", "data/z.txt"])("rejects a path that becomes a link during the upload: %s", async (swapped) => {
    const base = writeContextFiles({
      "outside/data/a.bin": "secret",
      "outside/data/z.txt": "secret",
      "context/data/z.txt": "public",
    });
    const dir = path.join(base, "context");
    writeFileSync(path.join(dir, "data/a.bin"), randomBytes(4 << 20));
    let done = false;
    const out = new Writable({
      write(_chunk, _encoding, callback) {
        if (!done) {
          done = true;
          renameSync(path.join(dir, swapped), path.join(dir, "moved"));
          symlinkSync(path.join(base, "outside", swapped), path.join(dir, swapped));
        }
        callback();
      },
    });

    await expect(writeTemplateContextArchive({ dir, paths: ["data"] }, out)).rejects.toThrow(
      "outside the build context",
    );
  });

  it("accepts a context root that is a link", async () => {
    const dir = path.join(writeLinkedContext(), "../context-link");
    const { data } = await archiveContext({ dir, paths: ["."], ignore: ["*", "!data"] });
    expect(archiveEntries(data).map((entry) => entry.name)).toEqual([
      "data/",
      "data/file-ref",
      "data/file.txt",
      "data/sub/",
      "data/sub/deep.txt",
    ]);
  });

  it.each([
    ["escaping symlink", ["app"]],
    ["missing source", ["nothing"]],
    ["ignored source", ["app/ignored.js"]],
    ["parent traversal", ["../app"]],
  ])("rejects an unsafe or missing source: %s", async (_name, paths) => {
    const dir = writeContextFiles({ "app/index.js": "1", ".dockerignore": "app/ignored.js\n", "app/ignored.js": "i" });
    symlinkSync("../../etc/passwd", path.join(dir, "app/escape"));
    const out = new Writable({ write: (_chunk, _encoding, callback) => callback() });
    await expect(writeTemplateContextArchive({ dir, paths }, out)).rejects.toThrow();
  });
});

describe("TemplateSpec local build context", () => {
  it("uploads the local directory for copy steps without a context", () => {
    const spec = new TemplateSpec().fromContainerImage("node:22").copy("./app", "/app");
    expect(spec.validate()).toEqual([]);
    expect(spec.localContextToUpload()).toEqual({ paths: ["./app"] });
    expect(
      spec.withGitContext({ repo: "https://github.com/acme/app", ref: "main" }).localContextToUpload(),
    ).toBeUndefined();

    const uploaded = spec.withUploadedContext("a".repeat(64));
    expect(uploaded.localContextToUpload()).toBeUndefined();
    expect(uploaded.validate()).toEqual([]);
    expect(spec.withUploadedContext("nope").validate()).toContainEqual({
      field: "context.source.upload.sha256",
      message: "uploaded context SHA-256 must be 64 lowercase hex characters",
    });
  });

  it("keeps an explicit local context across builder calls until another context replaces it", () => {
    const spec = new TemplateSpec()
      .withGitContext({ repo: "https://github.com/acme/app", ref: "main" })
      .withLocalContext({ dir: "/src/app", ignore: ["*.log"] })
      .copy("dist", "/app/dist")
      .run("npm ci");
    expect(spec.toProto().context).toBeUndefined();
    expect(spec.localContextToUpload()).toEqual({ dir: "/src/app", paths: ["dist"], ignore: ["*.log"] });
    expect(spec.withLocalContext({ dir: "/src/app", paths: ["."] }).localContextToUpload()?.paths).toEqual(["."]);
    expect(
      spec.withGitContext({ repo: "https://github.com/acme/app", ref: "main" }).localContextToUpload(),
    ).toBeUndefined();
    expect(spec.withUploadedContext("b".repeat(64)).localContextToUpload()).toBeUndefined();
  });
});

function contextUploadServer() {
  const stored = new Map<string, Buffer>();
  let pending: Buffer[] = [];
  const created: CreateTemplateRequest[] = [];
  const rpcClient = {
    getTemplateContext: vi.fn(async (req: GetTemplateContextRequest) => {
      if (!stored.has(req.sha256)) throw new ConnectError("missing", Code.NotFound);
      return create(GetTemplateContextResponseSchema, {
        context: create(TemplateContextArchiveSchema, { sha256: req.sha256 }),
      });
    }),
    beginTemplateContextUpload: vi.fn(async (req: BeginTemplateContextUploadRequest) => {
      pending = [];
      const partSize = 64n;
      return create(BeginTemplateContextUploadResponseSchema, {
        uploadId: "upload-1",
        partSizeBytes: partSize,
        partCount: Number((req.sizeBytes + partSize - 1n) / partSize),
      });
    }),
    uploadTemplateContextPart: vi.fn(async (req: UploadTemplateContextPartRequest) => {
      pending.push(Buffer.from(req.data));
      return create(UploadTemplateContextPartResponseSchema, {});
    }),
    completeTemplateContextUpload: vi.fn(async (req: CompleteTemplateContextUploadRequest) => {
      const data = Buffer.concat(pending);
      stored.set(req.sha256, data);
      return create(CompleteTemplateContextUploadResponseSchema, {
        context: create(TemplateContextArchiveSchema, { sha256: req.sha256, sizeBytes: BigInt(data.length) }),
      });
    }),
    getTemplate: vi.fn(async () =>
      create(GetTemplateResponseSchema, {
        template: create(TemplateSchema, { id: "template-1", workspaceId: "ws-9" }),
      }),
    ),
    updateTemplate: vi.fn(async () =>
      create(UpdateTemplateResponseSchema, { template: create(TemplateSchema, { id: "template-1" }) }),
    ),
    createTemplate: vi.fn(async (req: CreateTemplateRequest) => {
      created.push(req);
      return create(CreateTemplateResponseSchema, { template: create(TemplateSchema, { id: "template-1" }) });
    }),
  };
  connectMock.createClient.mockReturnValue(rpcClient);
  const sdk = new TenkiSandbox({ authToken: "tk_test", transport: {} as never });
  return { sdk, rpcClient, stored, created };
}

describe("TenkiSandbox template build context upload", () => {
  it.each(["COPY", "ADD"])("requires context before submitting an imported Dockerfile with %s", async (op) => {
    const { sdk, rpcClient, stored, created } = contextUploadServer();
    const dir = writeContextFiles({ app: "hello", Dockerfile: "FROM alpine\n" + op + " app /app\n" });
    const original = new TemplateSpec().fromDockerfile(path.join(dir, "Dockerfile"));
    expect(JSON.stringify(original)).not.toContain(dir);
    const imported = TemplateSpec.fromJSON(JSON.stringify(original));
    for (const spec of [imported, TemplateSpec.fromProto(original.toProto())]) {
      expect(spec.validate()).toEqual([]);
      expect(spec.localContextToUpload()).toBeUndefined();
      await expect(sdk.createTemplate({ name: "app", spec })).rejects.toThrow(/withLocalContext/);
      await expect(sdk.updateTemplate("template-1", { spec })).rejects.toThrow(/withUploadedContext/);
    }
    expect(rpcClient.getTemplate).not.toHaveBeenCalled();
    expect(rpcClient.getTemplateContext).not.toHaveBeenCalled();
    expect(rpcClient.createTemplate).not.toHaveBeenCalled();
    expect(rpcClient.updateTemplate).not.toHaveBeenCalled();
    await sdk.createTemplate({ name: "app", spec: imported.withLocalContext({ dir }) });
    const [[digest, data]] = [...stored];
    expect(archiveEntries(data).map((entry) => entry.name)).toContain("app");
    expect(created[0]?.builderSpec?.context?.source?.source).toMatchObject({
      case: "upload",
      value: { sha256: digest },
    });
    const uploaded = TemplateSpec.fromJSON(JSON.stringify(imported.withUploadedContext(digest)));
    await sdk.updateTemplate("template-1", { spec: uploaded });
    expect(rpcClient.getTemplate).not.toHaveBeenCalled();
    expect(rpcClient.updateTemplate).toHaveBeenCalledWith(expect.objectContaining({ builderSpec: uploaded.toProto() }));
  });

  it("skips context lookup and upload on create and update without selected paths or copies", async () => {
    const { sdk, rpcClient, created } = contextUploadServer();
    const dir = writeContextFiles({ unrelated: "skip" });
    const spec = new TemplateSpec().fromContainerImage("node:22").withLocalContext({ dir });

    await sdk.createTemplate({ name: "app", spec });
    await sdk.updateTemplate("template-1", { spec });

    expect(rpcClient.getTemplate).not.toHaveBeenCalled();
    expect(rpcClient.getTemplateContext).not.toHaveBeenCalled();
    expect(rpcClient.beginTemplateContextUpload).not.toHaveBeenCalled();
    expect(created[0]?.builderSpec).toEqual(spec.toProto());
    expect(rpcClient.updateTemplate).toHaveBeenCalledWith(expect.objectContaining({ builderSpec: spec.toProto() }));
  });

  it("uploads only explicit paths without copy steps", async () => {
    const { sdk, stored, created } = contextUploadServer();
    const dir = writeContextFiles({ "dist/app": "app", unrelated: "skip" });
    const spec = new TemplateSpec().fromContainerImage("node:22").withLocalContext({ dir, paths: ["dist"] });

    await sdk.createTemplate({ name: "app", spec });

    const [[sum, data]] = [...stored];
    expect(created[0]?.builderSpec?.context?.source?.source).toMatchObject({ case: "upload", value: { sha256: sum } });
    expect(archiveEntries(data).map((entry) => entry.name)).toEqual(["dist/", "dist/app"]);
  });

  it("uploads the local context once and reuses it for later creates", async () => {
    const { sdk, rpcClient, stored, created } = contextUploadServer();
    const dir = writeContextFiles({ "app/index.js": "console.log(1)\n".repeat(50), "app/README.md": "hi" });
    const spec = new TemplateSpec().fromContainerImage("node:22").copy("./app", "/app").withLocalContext({ dir });

    await sdk.createTemplate({ name: "app", spec, workspaceId: " ws-1 " });
    expect(rpcClient.beginTemplateContextUpload.mock.calls[0][0].dockerfile).toBeUndefined();
    const parts = rpcClient.uploadTemplateContextPart.mock.calls.length;
    expect(parts).toBeGreaterThanOrEqual(2);
    expect(rpcClient.uploadTemplateContextPart.mock.calls.map(([req]) => req.partNumber)).toEqual(
      Array.from({ length: parts }, (_, i) => i + 1),
    );

    await sdk.createTemplate({ name: "app", spec, workspaceId: "ws-1" });
    expect(rpcClient.uploadTemplateContextPart).toHaveBeenCalledTimes(parts);
    expect(stored.size).toBe(1);

    const [[sum, data]] = [...stored];
    expect(created.map((req) => req.builderSpec?.context?.source?.source)).toEqual([
      { case: "upload", value: expect.objectContaining({ sha256: sum }) },
      { case: "upload", value: expect.objectContaining({ sha256: sum }) },
    ]);
    expect(rpcClient.getTemplateContext.mock.calls.map(([req]) => req.workspaceId)).toEqual(["ws-1", "ws-1"]);
    expect(createHash("sha256").update(data).digest("hex")).toBe(sum);
    expect(archiveEntries(data).map((entry) => entry.name)).toEqual(["app/", "app/README.md", "app/index.js"]);
  });

  it("reports whether bytes were sent and skips parts when Begin deduplicates", async () => {
    const { sdk, rpcClient } = contextUploadServer();
    const dir = writeContextFiles({ "a.txt": "a", "b/c.txt": "c" });

    const first = await sdk.uploadTemplateContext({ dir }, { workspaceId: "ws-1" });
    expect(first.uploaded).toBe(true);
    expect(first.sha256).toMatch(/^[0-9a-f]{64}$/);
    const again = await sdk.uploadTemplateContext({ dir }, { workspaceId: "ws-1" });
    expect(again).toMatchObject({ sha256: first.sha256, uploaded: false });

    rpcClient.getTemplateContext.mockRejectedValueOnce(new ConnectError("missing", Code.NotFound));
    rpcClient.beginTemplateContextUpload.mockResolvedValueOnce(
      create(BeginTemplateContextUploadResponseSchema, {
        context: create(TemplateContextArchiveSchema, { sha256: first.sha256, workspaceId: "ws-1", sizeBytes: 9n }),
      }),
    );
    const parts = rpcClient.uploadTemplateContextPart.mock.calls.length;
    const deduped = await sdk.uploadTemplateContext({ dir }, { workspaceId: "ws-1" });
    expect(deduped).toMatchObject({ sha256: first.sha256, workspaceId: "ws-1", sizeBytes: 9, uploaded: false });
    expect(rpcClient.uploadTemplateContextPart).toHaveBeenCalledTimes(parts);
  });

  it("sends the Dockerfile with the upload begin, so a rejected one uploads nothing", async () => {
    const { sdk, rpcClient, created } = contextUploadServer();
    const content = "FROM alpine\nONBUILD RUN true\nCOPY . /app\n";
    const dir = writeContextFiles({ Dockerfile: content, "app.js": "1" });
    rpcClient.beginTemplateContextUpload.mockRejectedValueOnce(
      new ConnectError("DOCKERFILE_INSTRUCTION_UNSUPPORTED: line 2: ONBUILD is not supported", Code.InvalidArgument),
    );

    const spec = new TemplateSpec().fromDockerfile(path.join(dir, "Dockerfile"), { buildArgs: { A: "1" } });
    await expect(sdk.createTemplate({ name: "app", spec })).rejects.toThrow(/line 2/);

    const [[begin]] = rpcClient.beginTemplateContextUpload.mock.calls;
    expect(begin.dockerfile?.content).toBe(content);
    expect(begin.dockerfile?.buildArgs).toEqual({ A: "1" });
    expect(rpcClient.uploadTemplateContextPart).not.toHaveBeenCalled();
    expect(created).toEqual([]);
  });

  it("surfaces lookup failures other than NotFound", async () => {
    const { sdk, rpcClient } = contextUploadServer();
    rpcClient.getTemplateContext.mockRejectedValueOnce(new ConnectError("denied", Code.PermissionDenied));
    await expect(sdk.uploadTemplateContext({ dir: writeContextFiles({ "a.txt": "a" }) })).rejects.toThrow(/denied/);
    expect(rpcClient.beginTemplateContextUpload).not.toHaveBeenCalled();
  });

  it.each([undefined, "ws-2"])("uses the template's workspace on update with workspaceId %s", async (workspaceId) => {
    const { rpcClient, sdk } = contextUploadServer();
    const dir = writeContextFiles({ "app/index.js": "1" });
    const spec = new TemplateSpec().copy("app", "/app").withLocalContext({ dir });

    await sdk.updateTemplate("template-1", { spec, workspaceId });
    expect(rpcClient.getTemplateContext.mock.calls[0]![0].workspaceId).toBe("ws-9");
    expect(rpcClient.beginTemplateContextUpload.mock.calls[0]![0].workspaceId).toBe("ws-9");
    expect(rpcClient.completeTemplateContextUpload.mock.calls[0]![0].workspaceId).toBe("ws-9");
    expect(rpcClient.updateTemplate).toHaveBeenCalledTimes(1);
  });
});

it.each([false, true])("keeps checkout and ignore rules on refresh (local %s)", (refresh) => {
  const context = { source: { upload: { sha256: "a".repeat(64) } }, checkout: { dest: "/src" }, ignore: ["private"] };
  const spec = TemplateSpec.fromJSON({ context });
  const source = refresh ? spec.withLocalContext({ paths: ["data"] }) : spec;
  expect(source.withUploadedContext("b".repeat(64)).toJSON()).toMatchObject({
    context: { ...context, source: { upload: { sha256: "b".repeat(64) } } },
  });
  expect(spec.toJSON()).toMatchObject({ context });
});

it("rejects an invalid spec before uploading and preserves a denied upload error", async () => {
  const { sdk, rpcClient } = contextUploadServer();
  const dir = writeContextFiles({ app: "data" });
  const spec = new TemplateSpec().copy("app", "/app").withLocalContext({ dir });
  await expect(sdk.createTemplate({ name: "app", spec: spec.copy("../bad", "/bad") })).rejects.toBeInstanceOf(
    TemplateSpecValidationError,
  );
  expect(rpcClient.getTemplateContext).not.toHaveBeenCalled();
  rpcClient.beginTemplateContextUpload.mockRejectedValueOnce(new ConnectError("denied", Code.PermissionDenied));
  await expect(sdk.createTemplate({ name: "app", spec })).rejects.toBeInstanceOf(PermissionDeniedError);
  expect(rpcClient.uploadTemplateContextPart).not.toHaveBeenCalled();
  expect(rpcClient.createTemplate).not.toHaveBeenCalled();
});

it.runIf(process.platform === "linux")("rejects a non-UTF-8 child instead of aliasing its replacement", async () => {
  const dir = writeContextFiles({ "�": "valid" });
  writeFileSync(Buffer.concat([Buffer.from(dir + "/"), Buffer.from([0xff])]), "invalid");
  await expect(archiveContext({ dir, paths: ["."] })).rejects.toThrow(/UTF-8/);
});
it.runIf(process.platform === "linux")("rejects a non-UTF-8 symlink target", async () => {
  const dir = writeContextFiles({ "�": "valid" });
  symlinkSync(Buffer.from([0xff]), path.join(dir, "link"));
  await expect(archiveContext({ dir, paths: ["."] })).rejects.toThrow(/UTF-8/);
});
