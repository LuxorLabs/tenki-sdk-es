import { fstatSync, mkdtempSync, openSync, readSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TemplateSpec } from "../src/template-spec.js";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    statSync: vi.fn(fs.statSync),
    openSync: vi.fn(fs.openSync),
    fstatSync: vi.fn(fs.fstatSync),
    readSync: vi.fn(fs.readSync),
  };
});

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "luxor-dockerfile-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.resetAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("TemplateSpec.fromDockerfile", () => {
  it("reads a Dockerfile path and uploads its directory when it copies files", () => {
    const dir = tempDir();
    const file = path.join(dir, "Dockerfile");
    const content = "FROM python:3.12-slim\nCOPY requirements.txt .\nRUN pip install -r requirements.txt\n";
    writeFileSync(file, content);

    const spec = new TemplateSpec().fromDockerfile(file, { buildArgs: { PY: "3.12" } });
    expect(spec.validate()).toEqual([]);
    const p = spec.toProto();
    expect(p.base).toBeUndefined();
    expect(p.dockerfile?.content).toBe(content);
    expect(p.dockerfile?.buildArgs).toEqual({ PY: "3.12" });
    expect(spec.localContextToUpload()).toEqual({ dir, paths: ["."], ignore: [] });
  });

  it("keeps the symlink directory for a file at the byte limit", () => {
    const target = path.join(tempDir(), "target");
    const dir = tempDir();
    const file = path.join(dir, "Dockerfile");
    const header = "FROM alpine\nCOPY . /app\n# ";
    const content = header + "é".repeat((262144 - header.length) / 2);
    expect(Buffer.byteLength(content)).toBe(262144);
    writeFileSync(target, content);
    symlinkSync(target, file);

    const spec = new TemplateSpec().fromDockerfile(file);
    expect(spec.toProto().dockerfile?.content).toBe(content);
    expect(spec.localContextToUpload()).toEqual({ dir, paths: ["."], ignore: [] });
  });

  it("takes directories as inline text", () => {
    const dir = tempDir();
    expect(new TemplateSpec().fromDockerfile(dir).toProto().dockerfile?.content).toBe(dir);
  });

  it("rejects special paths before opening them", () => {
    const info = statSync(tempDir());
    vi.spyOn(info, "isDirectory").mockReturnValue(false);
    vi.mocked(statSync).mockReturnValueOnce(info);
    expect(() => new TemplateSpec().fromDockerfile("Dockerfile")).toThrow("not a regular file");
    expect(openSync).not.toHaveBeenCalled();
  });

  it("rejects a non-regular descriptor before reading", () => {
    const dir = tempDir();
    const file = path.join(dir, "Dockerfile");
    writeFileSync(file, "FROM alpine");
    vi.mocked(fstatSync).mockReturnValueOnce(statSync(dir));
    expect(() => new TemplateSpec().fromDockerfile(file)).toThrow("not a regular file");
    expect(readSync).not.toHaveBeenCalled();
  });

  it("bounds reads even when both sizes are zero", () => {
    const file = path.join(tempDir(), "Dockerfile");
    writeFileSync(file, "");
    const empty = statSync(file);
    writeFileSync(file, Buffer.alloc(262244));
    vi.mocked(statSync).mockReturnValueOnce(empty);
    vi.mocked(fstatSync).mockReturnValueOnce(empty);
    expect(() => new TemplateSpec().fromDockerfile(file)).toThrow("larger than 262144 bytes");
    expect(vi.mocked(readSync).mock.results.reduce((sum, r) => sum + r.value, 0)).toBe(262145);
  });

  it("takes Dockerfile text and uploads nothing without COPY or ADD", () => {
    const spec = new TemplateSpec().fromDockerfile("FROM golang:1.23");
    expect(spec.toProto().dockerfile?.content).toBe("FROM golang:1.23");
    expect(spec.localContextToUpload()).toBeUndefined();

    const withCopy = new TemplateSpec().fromDockerfile("FROM node:22\nCOPY . /app\n", { context: "./web" });
    expect(withCopy.localContextToUpload()).toEqual({ dir: "./web", paths: ["."], ignore: [] });
  });

  it("reports Dockerfile conflicts in server order", () => {
    const original = new TemplateSpec().run("true").workdir("/app");
    const mixed = original
      .fromDockerfile("FROM alpine\n")
      .withGitContext({ repo: "https://example.com/repo", ref: "main" });
    expect(mixed.validate()).toEqual([
      {
        field: "steps",
        message: "steps cannot be combined with a Dockerfile: its RUN, COPY and ADD instructions are the steps",
      },
      { field: "workdir", message: "workdir cannot be combined with a Dockerfile: use WORKDIR" },
      { field: "context.source.git", message: "a Dockerfile reads an uploaded build context, not a Git context" },
    ]);
    expect(original.validate()).toEqual([]);
  });

  it("rejects a copy added after the Dockerfile", () => {
    const spec = new TemplateSpec().fromDockerfile("FROM alpine\n").copy("src", "/app");
    expect(spec.validate().map((v) => v.field)).toEqual(["steps"]);
  });

  it("keeps configuration and accepts stored Dockerfile specs", () => {
    const config = new TemplateSpec().user("app").buildEnv({ MODE: "prod" }).start("serve", { workdir: "/app" });
    const spec = config
      .fromDockerfile("FROM alpine\nCOPY . /app\nCMD echo default\n")
      .withUploadedContext("a".repeat(64));
    expect(spec.validate()).toEqual([]);
    const before = config.toProto();
    expect(spec.toProto()).toMatchObject({ user: before.user, build: before.build, runtime: before.runtime });

    const stored = spec.fromContainerImage("docker.io/library/alpine:latest").startFromImage();
    const again = TemplateSpec.fromJSON(JSON.stringify(stored));
    expect(again.validate()).toEqual([]);
    expect(again.toProto()).toEqual(stored.toProto());
  });

  it("skips a directory without COPY or ADD but respects explicit paths", () => {
    const spec = new TemplateSpec().fromDockerfile("FROM alpine\n# COPY . /app\nRUN echo ADD file /dest\n", {
      context: "src",
    });
    expect(spec.localContextToUpload()).toBeUndefined();
    expect(spec.withLocalContext({ dir: "src" }).localContextToUpload()).toBeUndefined();
    const selected = { dir: "src", paths: ["dist"], ignore: [] };
    expect(spec.withLocalContext(selected).localContextToUpload()).toEqual(selected);
  });

  it("defaults ADD to the directory unless paths are selected", () => {
    const local = { dir: "src", ignore: ["*.log"] };
    const spec = new TemplateSpec().fromDockerfile("FROM alpine\n  aDd dist /app\n").withLocalContext(local);
    expect(spec.localContextToUpload()).toEqual({ ...local, paths: ["."] });
    const selected = { ...local, paths: ["dist"] };
    expect(spec.withLocalContext(selected).localContextToUpload()).toEqual(selected);
  });

  it.each([
    ["FROM alpine\nRUN cat > /etc/motd <<EOF\nCOPY private /app\nEOF\n", false],
    ["FROM alpine\nRUN --mount=type=cache <<EOF\nADD . /app\nEOF\n", false],
    ['FROM alpine\nRUN cat 3<<-"EOF"\nCOPY private /app\n\tEOF\n', false],
    ["FROM alpine\nRUN cat <<'EOF' | sh\nADD x /app\nEOF\n", false],
    ['FROM alpine\nRUN echo "literal <<EOF"\nCOPY src /app\n', true],
    ["FROM alpine\nRUN echo $((1<<2))\nADD x /app\n", true],
    ["FROM alpine\nRUN echo \\<<END\nCOPY x /app\n", true],
    ["FROM alpine\nRUN <<EOF\nCOPY x /y\nEOF\n", false],
    ["FROM alpine\nRUN echo \\\nADD x /y\n", false],
    ["FROM alpine\nRUN echo \\  \r\n # ignore\r\n\r\n  COPY x /y\n", false],
    ["FROM alpine\nRUN <<-'OUT'\ncat <<INNER\nADD x /y\nINNER\n\tCOPY x /y\n\tOUT\n", false],
    ['FROM alpine\nRUN \\\n  <<"X"\r\nADD x /y\r\nX\n', false],
    ["# syntax=docker/dockerfile:1\n# EsCaPe = `\nFROM alpine\nRUN echo `\nADD x /y\n", false],
    ["# note\n# escape=`\nFROM alpine\nRUN echo \\\nCOPY x /y\n", false],
    ["FROM alpine\nRUN -- <<EOF\nCOPY x /y\nEOF\n", false],
    ["FROM alpine\nRUN --'' <<'E\u2000F'\nCOPY x /y\nE\u2000F\n", false],
    ["FROM alpine\n\u0085RUN \u2000<<EOF\nADD x /y\nEOF\n", false],
    ["FROM alpine\nRUN echo \\\n  \\\n COPY x /y\nADD real /tmp/real\n", true],
    ["FROM alpine\nRUN <<OUT\n  OUT\nCOPY x /y\nOUT\n", false],
    ["FROM alpine\nRUN <<OUT\nRUN <<INNER\nINNER\nCOPY x /y\nOUT\n", false],
    ["FROM alpine\nCOPY src /dst \\\n", true],
    ["FROM alpine\nRUN echo \\\nADD x /y \\\n", false],
    ["# escape=`\nFROM alpine\nADD`\n src /dest\n", true],
    ["FROM alpine\nENV FOO=abc\\\nCOPY file /dest\n", false],
    ["FROM alpine\n # ADD x /y\nRUN echo COPY x /y\n", false],
    ["FROM alpine\nRUN <<-EOF\n# comment\n\tEOF\n  cOpY\t--chmod=755 x /y\n", true],
    ["FROM alpine\nRUN echo '<<EOF'\nADD x /y\n", true],
    ['FROM alpine\nCO\\\nPY ["x", "/y"]\n', true],
    ["FROM alpine\nCOPY \\\n # comment\n x /y\n", true],
    ["FROM alpine\nRUN echo \\\\\nADD x /y\n", true],
    ["\ufeff# escape=`\nFROM alpine\nRUN echo \\\nCOPY x /y\n", true],
  ])("detects context instructions in %j", (content, readsContext) => {
    const spec = new TemplateSpec().fromDockerfile(content);
    expect(spec.localContextToUpload()).toEqual(
      readsContext ? { dir: undefined, paths: ["."], ignore: [] } : undefined,
    );
    const local = spec.withLocalContext({ dir: "src" });
    expect(local.localContextToUpload()).toEqual(readsContext ? { dir: "src", paths: ["."], ignore: [] } : undefined);
  });

  it("accepts a 128-character build arg key", () => {
    const key = "_" + "1".repeat(127);
    expect(new TemplateSpec().fromDockerfile("FROM alpine\n", { buildArgs: { [key]: "x" } }).validate()).toEqual([]);
  });

  it.each(["A".repeat(129), "bad-key", "ARG\n"])("rejects invalid build arg key %j", (key) => {
    const violations = new TemplateSpec().fromDockerfile("FROM alpine\n", { buildArgs: { [key]: "x" } }).validate();
    expect(violations).toEqual([
      {
        field: "dockerfile.buildArgs",
        message: `build arg ${JSON.stringify(key)} must match [A-Za-z_][A-Za-z0-9_]* and be at most 128 characters`,
      },
    ]);
  });

  it("names the registry credential for the FROM image", () => {
    const id = "0195f137-9a14-7a0b-b829-4e6ff55e2fc5";
    const spec = new TemplateSpec().fromDockerfile("FROM ghcr.io/acme/base:1\n", { credential: { id } });
    expect(spec.toProto().dockerfile?.credentialId).toBe(id);
    expect(spec.toProto().base).toBeUndefined();
    expect(TemplateSpec.fromJSON(JSON.stringify(spec)).toProto().dockerfile?.credentialId).toBe(id);
    expect(
      new TemplateSpec().fromDockerfile("FROM alpine\n", { credential: ` ${id} ` }).toProto().dockerfile?.credentialId,
    ).toBe(id);
  });

  it("round-trips through JSON", () => {
    const spec = new TemplateSpec().fromDockerfile("FROM alpine\nRUN true\n", { buildArgs: { A: "1" } });
    const again = TemplateSpec.fromJSON(JSON.stringify(spec));
    expect(again.toProto().dockerfile?.buildArgs).toEqual({ A: "1" });
  });
});
