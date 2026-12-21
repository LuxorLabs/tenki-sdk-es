import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { InvalidTemplateSpecError } from "../src/errors.js";
import {
  BASE_IMAGE_V2,
  isWellFormedBase,
  TEMPLATE_SPEC_VERSION_LUXOR,
  TEMPLATE_SPEC_VERSION_SANDBOX,
  TemplateSpec,
  type SandboxBaseImageVersion,
} from "../src/template-spec.js";
import { parityVectors } from "./parity-vectors.js";

const BASE_NAME_VIOLATION = "Not a valid sandbox base version";

describe("TemplateSpec", () => {
  it("When_nothing_is_set_then_should_leave_the_spec_version_and_base_to_the_server", () => {
    expect(new TemplateSpec().toJSON()).toEqual({});
  });

  it("does not expose a local hash", () => {
    const spec = new TemplateSpec();
    expect((spec as unknown as Record<string, unknown>).hash).toBeUndefined();
    expect((spec as unknown as Record<string, unknown>).specHash).toBeUndefined();
  });

  it("emits the canonical filesystem example", () => {
    const spec = new TemplateSpec()
      .fromBaseImage("v1")
      .workdir("/home/tenki/app")
      .withGitContext({
        repo: "https://github.com/acme/app",
        ref: "main",
        checkout: { dest: "/home/tenki/app", mode: "contents" },
        ignore: [".git/cache"],
      })
      .buildEnv({ NODE_ENV: "production" })
      .run("npm ci", { timeoutSeconds: 1800 })
      .copy("ops/nginx.conf", "/etc/nginx/nginx.conf")
      .writeFile("/home/tenki/app/.template-built", "ready\n")
      .runtimeEnv({ PORT: "3000" })
      .start("npm run dev", {
        workdir: "/home/tenki/app",
        runAt: "build",
        snapshotMode: "filesystem",
        readyWhen: {
          timeoutSeconds: 60,
          pollIntervalSeconds: 1,
          checks: [{ http: { url: "http://127.0.0.1:3000/health", successStatusCodes: [200, 204] } }],
        },
        stopGraceSeconds: 30,
      })
      .resources({ cpuCores: 2, memoryMb: 4096, diskSizeGb: 10 });

    expect(spec.toJSON()).toEqual({
      base: { baseImageVersion: "v1" },
      workdir: "/home/tenki/app",
      context: {
        source: { git: { repo: "https://github.com/acme/app", ref: "main" } },
        checkout: { dest: "/home/tenki/app", mode: "contents" },
        ignore: [".git/cache"],
      },
      build: { env: { NODE_ENV: "production" } },
      steps: [
        { run: { command: "npm ci", timeoutSeconds: 1800 } },
        { copy: { src: "ops/nginx.conf", dest: "/etc/nginx/nginx.conf" } },
        { writeFile: { path: "/home/tenki/app/.template-built", content: btoa("ready\n") } },
      ],
      runtime: {
        env: { PORT: "3000" },
        runAt: "build",
        start: { command: "npm run dev", workdir: "/home/tenki/app" },
        snapshotMode: "filesystem",
        readyWhen: {
          timeoutSeconds: 60,
          pollIntervalSeconds: 1,
          checks: [{ http: { url: "http://127.0.0.1:3000/health", successStatusCodes: [200, 204] } }],
        },
        stopGraceSeconds: 30,
      },
      resources: { cpuCores: 2, memoryMb: 4096, diskSizeGb: 10 },
    });
    expect(spec.validate()).toEqual([]);
  });

  it("builds a memory runtime with all readiness check kinds", () => {
    const spec = new TemplateSpec()
      .withGitContext({ repo: "https://github.com/acme/app", ref: "main" })
      .startArgs(["npm", "run", "dev"], {
        workdir: "/home/tenki/app",
        runAt: "build",
        snapshotMode: "memory",
        readyWhen: [
          { port: 3000 },
          { http: "http://127.0.0.1:3000/health" },
          { exec: { command: "test -f /home/tenki/app/.ready", timeoutSeconds: 5 } },
        ],
      });

    const runtime = (spec.toJSON() as { runtime: Record<string, unknown> }).runtime;
    expect(runtime.start).toEqual({ argv: ["npm", "run", "dev"], workdir: "/home/tenki/app" });
    expect(runtime.snapshotMode).toBe("memory");
    expect(runtime.readyWhen).toEqual({
      // Shorthand check lists get the documented default deadline.
      timeoutSeconds: 60,
      checks: [
        { port: 3000 },
        { http: { url: "http://127.0.0.1:3000/health" } },
        { exec: { command: "test -f /home/tenki/app/.ready", timeoutSeconds: 5 } },
      ],
    });
    expect(spec.validate()).toEqual([]);
  });

  it("bases a spec on a container image without changing fromImage", () => {
    const spec = new TemplateSpec()
      .fromContainerImage(" ubuntu:24.04 ", { platform: "linux/amd64", user: "app", env: { APP_MODE: "template" } })
      .run("apt-get update");
    // Same document as the Go and Python container image serialization tests.
    expect(JSON.stringify(spec.toJSON())).toBe(
      '{"base":{"containerImage":{"ref":"ubuntu:24.04","platform":"linux/amd64","user":"app","env":{"APP_MODE":"template"}}},"steps":[{"run":{"command":"apt-get update"}}]}',
    );
    expect(spec.validate()).toEqual([]);
    expect(TemplateSpec.fromJSON(JSON.stringify(spec)).toJSON()).toEqual(spec.toJSON());

    expect(new TemplateSpec().fromContainerImage("ubuntu:24.04").toJSON()).toEqual({
      base: { containerImage: { ref: "ubuntu:24.04" } },
    });
    expect(new TemplateSpec().fromContainerImage(" ").validate()).toContainEqual({
      field: "base.containerImage.ref",
      message: "container image reference cannot be empty",
    });
    for (const env of [{ "1BAD": "v" }, { A: "v".repeat(8193) }, { A: "a\0b" }]) {
      expect(
        new TemplateSpec()
          .fromContainerImage("ubuntu:24.04", { env })
          .validate()
          .map((violation) => violation.field),
      ).toEqual(["base.containerImage.env"]);
    }
    expect(new TemplateSpec().fromImage("ubuntu:24.04").toJSON()).toEqual({
      base: { image: "ubuntu:24.04" },
    });
  });

  it("starts the container image's ENTRYPOINT and CMD", () => {
    const base = TemplateSpec.fromJSON({
      specVersion: "tenki.template.v1",
      base: { containerImage: { ref: "nginx:1.27" } },
    });
    const spec = base.startFromImage({ runAt: "build", snapshotMode: "memory", readyWhen: [{ port: 80 }] });

    const runtime = (spec.toJSON() as { runtime: Record<string, unknown> }).runtime;
    expect(runtime.start).toEqual({ fromImage: true });
    expect(spec.validate()).toEqual([]);

    expect(new TemplateSpec().startFromImage().validate()).toContainEqual({
      field: "runtime.start.fromImage",
      message: "from_image requires a container image base",
    });
    const mixed = TemplateSpec.fromJSON({
      specVersion: "tenki.template.v1",
      base: { containerImage: { ref: "nginx:1.27" } },
      runtime: { start: { fromImage: true, command: "nginx" } },
    });
    expect(mixed.validate()).toContainEqual({
      field: "runtime.start",
      message: "from_image cannot be combined with command or argv",
    });
  });

  it("builds a process-compose runtime", () => {
    const spec = new TemplateSpec().runtimeEnv({ APP_ENV: "development" }).processCompose("process-compose.yaml", {
      workdir: "/home/tenki/app",
      envFiles: [".env.template"],
      runAt: "boot",
      restartPolicy: "never",
      stopGraceSeconds: 30,
    });

    expect((spec.toJSON() as { runtime: unknown }).runtime).toEqual({
      env: { APP_ENV: "development" },
      runAt: "boot",
      restartPolicy: "never",
      processCompose: {
        configPath: "process-compose.yaml",
        workdir: "/home/tenki/app",
        envFiles: [".env.template"],
      },
      stopGraceSeconds: 30,
    });
    expect(spec.validate()).toEqual([]);
  });

  it("compiles package helpers into steps", () => {
    const spec = new TemplateSpec()
      .apt(["curl", "jq"])
      .pip(["requests"])
      .npm(["typescript"], { name: "Install TS" })
      .bun(["hono"]);
    expect((spec.toJSON() as { steps: unknown[] }).steps).toEqual([
      { apt: { packages: ["curl", "jq"] } },
      { pip: { packages: ["requests"] } },
      { name: "Install TS", npm: { packages: ["typescript"] } },
      { bun: { packages: ["hono"] } },
    ]);
  });

  it("keeps declared file operation order", () => {
    const spec = new TemplateSpec()
      .mkdir("/opt/app", { parents: true })
      .rename("/opt/app/a", "/opt/app/b")
      .symlink("/opt/app/b", "/usr/local/bin/app")
      .remove("/tmp/scratch", { recursive: true });
    expect((spec.toJSON() as { steps: unknown[] }).steps).toEqual([
      { mkdir: { path: "/opt/app", parents: true } },
      { rename: { src: "/opt/app/a", dest: "/opt/app/b" } },
      { symlink: { target: "/opt/app/b", path: "/usr/local/bin/app" } },
      { remove: { path: "/tmp/scratch", recursive: true } },
    ]);
  });

  it("round-trips through strict JSON", () => {
    const spec = new TemplateSpec()
      .fromBaseImage(BASE_IMAGE_V2)
      .withGitContext({ repo: "https://github.com/acme/node-api", ref: "main" })
      .run("npm ci", { name: "Install dependencies" })
      .runtimeEnv({ NODE_ENV: "production" })
      .startArgs(["npm", "start"], { runAt: "boot", readyWhen: [{ http: "http://localhost:3000/health" }] });

    const restored = TemplateSpec.fromJSON(JSON.stringify(spec));
    expect(restored.toJSON()).toEqual(spec.toJSON());
  });

  it("accepts short authored and legacy protobuf enum values", () => {
    const short = TemplateSpec.fromJSON({
      specVersion: "tenki.template.v1",
      base: { image: "sandbox" },
      context: {
        source: { git: { repo: "https://github.com/acme/app", ref: "main" } },
        checkout: { mode: "directory", name: "app" },
      },
      build: { env: { KEEP: "TEMPLATE_SNAPSHOT_MODE_MEMORY" } },
      runtime: {
        runAt: "manual",
        restartPolicy: "always",
        start: { command: "npm start" },
      },
    });
    expect(short.toJSON()).toMatchObject({
      context: { checkout: { mode: "directory" } },
      build: { env: { KEEP: "TEMPLATE_SNAPSHOT_MODE_MEMORY" } },
      runtime: { runAt: "manual", restartPolicy: "always" },
    });

    const legacy = TemplateSpec.fromJSON({
      specVersion: "tenki.template.v1",
      base: { image: "sandbox" },
      context: {
        source: { git: { repo: "https://github.com/acme/app", ref: "main" } },
        checkout: { mode: "TEMPLATE_CHECKOUT_MODE_CONTENTS" },
      },
      runtime: {
        runAt: "TEMPLATE_RUNTIME_RUN_AT_BUILD",
        restartPolicy: "TEMPLATE_RESTART_POLICY_ON_FAILURE",
        snapshotMode: "TEMPLATE_SNAPSHOT_MODE_MEMORY",
        start: { command: "npm start" },
        readyWhen: { timeoutSeconds: 60, checks: [{ port: 3000 }] },
      },
    });
    expect(legacy.toJSON()).toMatchObject({
      context: { checkout: { mode: "contents" } },
      runtime: { runAt: "build", restartPolicy: "on-failure", snapshotMode: "memory" },
    });
  });

  it("rejects unknown short enum values", () => {
    expect(() =>
      TemplateSpec.fromJSON({
        specVersion: "tenki.template.v1",
        base: { image: "sandbox" },
        runtime: { runAt: "startup", start: { command: "npm start" } },
      }),
    ).toThrow(InvalidTemplateSpecError);
  });

  it("rejects unknown JSON fields", () => {
    expect(() =>
      TemplateSpec.fromJSON({ specVersion: "tenki.template.v1", base: { image: "sandbox" }, bogus: true }),
    ).toThrow(InvalidTemplateSpecError);
  });

  it("rejects malformed JSON strings", () => {
    try {
      TemplateSpec.fromJSON("{not json");
      expect.unreachable("expected malformed JSON to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidTemplateSpecError);
      expect((err as InvalidTemplateSpecError).cause).toBeInstanceOf(SyntaxError);
    }
  });

  describe("validate", () => {
    it.each(parityVectors.template_spec_versions)("$name", ({ spec, valid }) => {
      const loaded = TemplateSpec.fromJSON(spec);
      expect(loaded.validate().length === 0).toBe(valid);
      expect(loaded.toJSON()).toEqual(JSON.parse(spec));
    });

    it.each([
      {
        name: "When_the_spec_sets_no_version_or_base_then_should_leave_them_to_the_server",
        spec: () => new TemplateSpec(),
        want: [],
      },
      {
        name: "When_base_is_well_formed_then_should_leave_it_to_the_server",
        spec: () => new TemplateSpec().fromBaseImage("v3"),
        want: [],
      },
      {
        name: "When_base_is_malformed_then_should_report_a_base_violation",
        spec: () => new TemplateSpec().fromBaseImage("V2"),
        want: [{ field: "base", message: BASE_NAME_VIOLATION }],
      },
      {
        name: "When_a_loaded_base_version_is_malformed_then_should_report_it",
        spec: () => TemplateSpec.fromJSON({ base: { baseImageVersion: "V2" } }),
        want: [{ field: "base.baseImageVersion", message: BASE_NAME_VIOLATION }],
      },
      {
        name: "When_the_base_has_no_source_then_should_require_one",
        spec: () => TemplateSpec.fromJSON({ base: {} }),
        want: [{ field: "base", message: "exactly one base source is required" }],
      },
      {
        name: "When_the_base_image_is_empty_then_should_reject_it",
        spec: () => new TemplateSpec().fromImage(" "),
        want: [{ field: "base.image", message: "image must not be empty" }],
      },
      {
        name: "When_the_parent_template_is_not_a_uuid_then_should_reject_it",
        spec: () => new TemplateSpec().fromTemplate("not-a-uuid"),
        want: [{ field: "base.templateId", message: "template_id must be a UUID" }],
      },
      {
        name: "When_the_parent_snapshot_is_not_a_uuid_then_should_reject_it",
        spec: () => new TemplateSpec().fromSnapshot("not-a-uuid"),
        want: [{ field: "base.snapshotId", message: "snapshot_id must be a UUID" }],
      },
      {
        name: "When_the_workdir_is_relative_then_should_require_an_absolute_path",
        spec: () => new TemplateSpec().workdir("relative/path"),
        want: [{ field: "workdir", message: "workdir must be an absolute path" }],
      },
      {
        name: "When_a_copy_step_has_no_git_context_then_should_read_the_local_directory",
        spec: () => new TemplateSpec().copy("ops/a.conf", "/etc/a.conf"),
        want: [],
      },
      {
        name: "When_the_context_has_no_source_then_should_require_one",
        spec: () =>
          TemplateSpec.fromJSON({ specVersion: "tenki.template.v1", base: { image: "sandbox" }, context: {} }),
        want: [{ field: "context.source", message: "a Git or uploaded context source is required" }],
      },
      {
        name: "When_a_copy_source_is_absolute_then_should_require_it_context_relative",
        spec: () =>
          new TemplateSpec()
            .withGitContext({ repo: "https://github.com/acme/app", ref: "main" })
            .copy("/abs/path", "/etc/a.conf"),
        want: [
          { field: "steps[0].copy.src", message: "src must be context-relative and cannot traverse above context" },
        ],
      },
      {
        name: "When_a_copy_source_escapes_the_context_then_should_reject_it",
        spec: () =>
          new TemplateSpec()
            .withGitContext({ repo: "https://github.com/acme/app", ref: "main" })
            .copy("../escape", "/etc/a.conf"),
        want: [
          { field: "steps[0].copy.src", message: "src must be context-relative and cannot traverse above context" },
        ],
      },
      {
        name: "When_a_copy_destination_is_relative_then_should_require_an_absolute_path",
        spec: () =>
          new TemplateSpec()
            .withGitContext({ repo: "https://github.com/acme/app", ref: "main" })
            .copy("ops/a.conf", "etc/a.conf"),
        want: [{ field: "steps[0].copy.dest", message: "dest must be an absolute path" }],
      },
      {
        name: "When_run_steps_set_both_or_neither_of_command_and_argv_then_should_reject_them",
        spec: () =>
          TemplateSpec.fromJSON({
            specVersion: "tenki.template.v1",
            base: { image: "sandbox" },
            steps: [{ run: { command: "npm ci", argv: ["npm", "ci"] } }, { run: {} }],
          }),
        want: [
          { field: "steps[0].run", message: "exactly one of command or argv is required" },
          { field: "steps[1].run", message: "exactly one of command or argv is required" },
        ],
      },
      {
        name: "When_a_package_list_is_empty_then_should_require_a_package",
        spec: () => new TemplateSpec().apt([]),
        want: [{ field: "steps[0].apt.packages", message: "at least one package is required" }],
      },
      {
        name: "When_file_operation_paths_are_relative_then_should_require_absolute_paths",
        spec: () => new TemplateSpec().mkdir("relative").remove("also/relative"),
        want: [
          { field: "steps[0].mkdir.path", message: "path must be an absolute path" },
          { field: "steps[1].remove.path", message: "path must be an absolute path" },
        ],
      },
      {
        name: "When_a_build_runtime_has_no_ready_when_then_should_require_it",
        spec: () => new TemplateSpec().start("npm run dev", { runAt: "build" }),
        want: [{ field: "runtime.readyWhen", message: "build runtime requires ready_when" }],
      },
      {
        name: "When_a_boot_runtime_sets_a_snapshot_mode_then_should_reject_it",
        spec: () => new TemplateSpec().start("npm run dev", { runAt: "boot", snapshotMode: "memory" }),
        want: [{ field: "runtime.snapshotMode", message: "snapshot_mode is only valid for build runtime" }],
      },
      {
        name: "When_a_runtime_has_no_entrypoint_then_should_require_one",
        spec: () => new TemplateSpec().runtimeEnv({ NODE_ENV: "production" }),
        want: [{ field: "runtime", message: "exactly one runtime entrypoint is required" }],
      },
      {
        name: "When_an_http_check_targets_another_host_then_should_require_localhost",
        spec: () =>
          new TemplateSpec().start("npm run dev", {
            runAt: "build",
            readyWhen: [{ http: "https://example.com/health" }],
          }),
        want: [{ field: "runtime.readyWhen.checks[0].http.url", message: "url must target localhost over http(s)" }],
      },
      {
        name: "When_readiness_ports_and_timeouts_are_out_of_range_then_should_bound_them",
        spec: () =>
          new TemplateSpec().start("npm run dev", {
            runAt: "build",
            readyWhen: { timeoutSeconds: 0, checks: [{ port: 0 }] },
          }),
        want: [
          { field: "runtime.readyWhen.timeoutSeconds", message: "timeout_seconds must be between 1 and 86400" },
          { field: "runtime.readyWhen.checks[0].port", message: "port must be between 1 and 65535" },
        ],
      },
      {
        name: "When_process_compose_paths_escape_the_workdir_then_should_reject_them",
        spec: () => new TemplateSpec().processCompose("/abs/process-compose.yaml", { envFiles: ["../escape.env"] }),
        want: [
          {
            field: "runtime.processCompose.configPath",
            message: "config_path must be workdir-relative and cannot traverse above it",
          },
          {
            field: "runtime.processCompose.envFiles[0]",
            message: "env_files must be workdir-relative and cannot traverse above it",
          },
        ],
      },
      {
        name: "When_resources_timeouts_modes_and_runtime_workdir_exceed_bounds_then_should_report_each",
        spec: () =>
          new TemplateSpec()
            .run("npm ci", { timeoutSeconds: 86401 })
            .writeFile("/tmp/file", "x", { mode: 4096 })
            .mkdir("/tmp/dir", { mode: 4096 })
            .start("npm start", { workdir: "relative" })
            .resources({ cpuCores: 129, memoryMb: 513 }),
        want: [
          { field: "steps[0].run.timeoutSeconds", message: "timeout_seconds must be between 0 and 86400" },
          { field: "steps[1].writeFile.mode", message: "mode must be between 0 and 4095" },
          { field: "steps[2].mkdir.mode", message: "mode must be between 0 and 4095" },
          { field: "runtime.start.workdir", message: "workdir must be an absolute path" },
          { field: "resources.cpuCores", message: "cpu_cores must be between 0 and 128" },
          { field: "resources.memoryMb", message: "memory_mb must be 0 or an even value between 512 and 524288" },
        ],
      },
      {
        name: "When_package_names_are_duplicated_or_option_shaped_then_should_reject_them",
        spec: () => new TemplateSpec().npm(["typescript", "typescript", "--ignore-scripts"]),
        want: [
          { field: "steps[0].npm.packages", message: "packages must be unique" },
          { field: "steps[0].npm.packages[2]", message: "package name must be non-empty and cannot start with -" },
        ],
      },
      {
        name: "When_readiness_status_codes_and_exec_timeouts_are_invalid_then_should_report_each",
        spec: () =>
          new TemplateSpec().start("npm start", {
            readyWhen: [
              { http: { url: "http://localhost:3000", successStatusCodes: [99, 200, 200] } },
              { exec: { command: "true", timeoutSeconds: 301 } },
            ],
          }),
        want: [
          { field: "runtime.readyWhen.checks[0].http.successStatusCodes", message: "status codes must be unique" },
          {
            field: "runtime.readyWhen.checks[0].http.successStatusCodes[0]",
            message: "status code must be between 100 and 599",
          },
          {
            field: "runtime.readyWhen.checks[1].exec.timeoutSeconds",
            message: "timeout_seconds must be between 0 and 300",
          },
        ],
      },
    ])("$name", ({ spec, want }) => {
      expect(spec().validate()).toEqual(want);
    });
  });
});

it("round trips authored commands without modifying the original spec", () => {
  fc.assert(
    fc.property(fc.string({ unit: "grapheme" }), (text) => {
      const base = new TemplateSpec();
      const before = JSON.stringify(base);
      const spec = base.run("echo " + text);
      expect(spec.validate()).toEqual([]);
      expect(TemplateSpec.fromJSON(JSON.stringify(spec)).toJSON()).toEqual(spec.toJSON());
      expect(JSON.stringify(base)).toBe(before);
      expect(base.run("").validate()).not.toEqual([]);
    }),
  );
});
it.each(parityVectors.commands)("validates $count Unicode code points", ({ count, valid }) => {
  expect(new TemplateSpec().run("🌍".repeat(count)).validate().length === 0).toBe(valid);
});

it.each(parityVectors.step_names)("validates step names with $count code points", ({ count, valid }) => {
  const violations = new TemplateSpec().run("true", { name: "🌍".repeat(count) }).validate();
  expect(violations.map((v) => v.field)).toEqual(valid ? [] : ["steps[0].name"]);
});

it.each([0, 1])("checks Unicode field limits with %i extra code points", (extra) => {
  const text = (limit: number, prefix = "") => prefix + "🌍".repeat(limit - prefix.length + extra);
  const spec = new TemplateSpec()
    .workdir(text(4096, "/"))
    .withGitContext({
      repo: text(4096, "https://localhost/"),
      ref: text(1024),
      checkout: { mode: "directory", name: text(255) },
      ignore: [text(4096)],
    })
    .copy(text(4096), "/app")
    .processCompose(text(4096), {
      envFiles: [text(4096)],
      readyWhen: [{ http: text(4096, "http://localhost/") }],
    });
  expect(spec.validate().map((v) => v.field)).toEqual(
    extra === 0
      ? []
      : [
          "workdir",
          "context.source.git.repo",
          "context.source.git.ref",
          "context.checkout.name",
          "context.ignore[0]",
          "steps[0].copy.src",
          "runtime.processCompose.configPath",
          "runtime.processCompose.envFiles[0]",
          "runtime.readyWhen.checks[0].http.url",
        ],
  );
});

describe("TemplateSpec user", () => {
  it("sets the template's default user and runs a step as root", () => {
    const spec = new TemplateSpec().run("useradd -m -u 1002 user", { user: "root" }).runArgs(["make"]).user("user");
    expect(spec.validate()).toEqual([]);
    const json = spec.toJSON() as { user: string; steps: { run: { user?: string } }[] };
    expect(json.user).toBe("user");
    expect(json.steps[0].run.user).toBe("root");
    expect(json.steps[1].run.user).toBeUndefined();
    expect((new TemplateSpec().toJSON() as { user?: string }).user).toBeUndefined();
  });

  it("reads users from JSON", () => {
    const spec = TemplateSpec.fromJSON({
      specVersion: "luxor.template.v1",
      base: { image: "sandbox" },
      user: "1000",
      steps: [{ run: { command: "id", user: "root" } }],
    });
    const proto = spec.toProto();
    expect(proto.user).toBe("1000");
    expect(proto.steps[0].operation.case === "run" && proto.steps[0].operation.value.user).toBe("root");
  });

  it("mirrors the proto constraints", () => {
    const fields = TemplateSpec.fromJSON({
      specVersion: "luxor.template.v1",
      base: { image: "sandbox" },
      user: "Bad User",
      steps: [{ run: { command: "id", user: "user" } }],
    })
      .validate()
      .map((violation) => violation.field);
    expect(fields).toContain("user");
    expect(fields).toContain("steps[0].run.user");
    for (const user of ["user", "_svc", "1000", "a-b_c"]) {
      expect(new TemplateSpec().user(user).validate()).toEqual([]);
    }
    for (const user of [" ", " user ", "007", "2147483648"]) {
      expect(
        new TemplateSpec()
          .user(user)
          .validate()
          .map((violation) => violation.field),
      ).toContain("user");
    }
    expect(new TemplateSpec().user("2147483647").validate()).toEqual([]);
    expect(
      new TemplateSpec()
        .user("x".repeat(33))
        .validate()
        .map((violation) => violation.field),
    ).toContain("user");
  });
});

describe("TemplateSpec.fromBaseImage", () => {
  const onBase = (baseImageVersion: string, workdir = "") => ({
    base: { baseImageVersion },
    ...(workdir ? { workdir } : {}),
  });
  it.each([
    {
      name: "When_base_is_well_formed_then_should_set_only_the_trimmed_base_version",
      build: () => new TemplateSpec().workdir("/srv/app").fromBaseImage(" v2 "),
      want: { spec: onBase("v2", "/srv/app"), invalidBase: false },
    },
    {
      name: "When_another_base_is_set_then_should_replace_it_and_keep_the_spec_version",
      build: () =>
        new TemplateSpec().specVersion(TEMPLATE_SPEC_VERSION_SANDBOX).fromImage("acme/app:latest").fromBaseImage("v2"),
      want: {
        spec: { specVersion: TEMPLATE_SPEC_VERSION_SANDBOX, base: { baseImageVersion: "v2" } },
        invalidBase: false,
      },
    },
    {
      name: "When_base_is_unknown_but_well_formed_then_should_leave_it_to_the_server",
      build: () => new TemplateSpec().fromBaseImage("v3"),
      want: { spec: onBase("v3"), invalidBase: false },
    },
    {
      name: "When_base_is_malformed_then_should_keep_the_spec_and_mark_the_base_invalid",
      build: () => new TemplateSpec().fromBaseImage("v2").fromBaseImage("V2"),
      want: { spec: onBase("v2"), invalidBase: true },
    },
    {
      name: "When_base_is_blank_then_should_mark_the_base_invalid",
      build: () => new TemplateSpec().fromBaseImage(" "),
      want: { spec: {}, invalidBase: true },
    },
    {
      name: "When_base_is_not_a_string_then_should_mark_the_base_invalid",
      build: () => new TemplateSpec().fromBaseImage(undefined as unknown as SandboxBaseImageVersion),
      want: { spec: {}, invalidBase: true },
    },
    {
      name: "When_a_malformed_base_is_followed_by_a_blank_base_then_should_stay_invalid",
      build: () => new TemplateSpec().fromBaseImage("V2").fromBaseImage(""),
      want: { spec: {}, invalidBase: true },
    },
    {
      name: "When_a_malformed_base_is_followed_by_other_settings_then_should_stay_invalid",
      build: () => new TemplateSpec().fromBaseImage("V2").workdir("/srv/app"),
      want: { spec: { workdir: "/srv/app" }, invalidBase: true },
    },
  ])("$name", ({ build, want }) => {
    const built = build();

    expect({ spec: built.toJSON(), invalidBase: built.validate().some((v) => v.field === "base") }).toEqual(want);
  });
});

describe("TemplateSpec.fromImage", () => {
  it.each([
    {
      name: "When_an_image_is_set_then_should_use_it_trimmed",
      build: () => new TemplateSpec().fromImage(" acme/app:latest "),
      want: { spec: { base: { image: "acme/app:latest" } }, invalidBase: false },
    },
    {
      name: "When_a_malformed_base_is_replaced_by_an_image_then_should_clear_the_mark",
      build: () => new TemplateSpec().fromBaseImage("V2").fromImage("acme/app:latest"),
      want: { spec: { base: { image: "acme/app:latest" } }, invalidBase: false },
    },
  ])("$name", ({ build, want }) => {
    const built = build();

    expect({ spec: built.toJSON(), invalidBase: built.validate().some((v) => v.field === "base") }).toEqual(want);
  });
});

describe("TemplateSpec.fromTemplate", () => {
  const templateId = "01900000-0000-7000-8000-000000000001";
  it.each([
    {
      name: "When_a_parent_template_id_is_set_then_should_use_it_trimmed",
      build: () => new TemplateSpec().fromTemplate(` ${templateId} `),
      want: { spec: { base: { templateId } }, invalidBase: false },
    },
    {
      name: "When_a_parent_template_object_is_set_then_should_use_its_id",
      build: () => new TemplateSpec().fromTemplate({ id: templateId }),
      want: { spec: { base: { templateId } }, invalidBase: false },
    },
    {
      name: "When_a_malformed_base_is_replaced_by_a_template_then_should_clear_the_mark",
      build: () => new TemplateSpec().fromBaseImage("V2").fromTemplate(templateId),
      want: { spec: { base: { templateId } }, invalidBase: false },
    },
  ])("$name", ({ build, want }) => {
    const built = build();

    expect({ spec: built.toJSON(), invalidBase: built.validate().some((v) => v.field === "base") }).toEqual(want);
  });
});

describe("TemplateSpec.fromSnapshot", () => {
  const snapshotId = "01900000-0000-7000-8000-000000000002";
  it.each([
    {
      name: "When_a_parent_snapshot_id_is_set_then_should_use_it_trimmed",
      build: () => new TemplateSpec().fromSnapshot(` ${snapshotId} `),
      want: { spec: { base: { snapshotId } }, invalidBase: false },
    },
    {
      name: "When_a_parent_snapshot_object_is_set_then_should_use_its_id",
      build: () => new TemplateSpec().fromSnapshot({ id: snapshotId }),
      want: { spec: { base: { snapshotId } }, invalidBase: false },
    },
    {
      name: "When_a_malformed_base_is_replaced_by_a_snapshot_then_should_clear_the_mark",
      build: () => new TemplateSpec().fromBaseImage("V2").fromSnapshot(snapshotId),
      want: { spec: { base: { snapshotId } }, invalidBase: false },
    },
  ])("$name", ({ build, want }) => {
    const built = build();

    expect({ spec: built.toJSON(), invalidBase: built.validate().some((v) => v.field === "base") }).toEqual(want);
  });
});

describe("TemplateSpec.update", () => {
  const base = new TemplateSpec().workdir("/home/tenki/app");
  it.each([
    {
      name: "When_a_spec_is_branched_then_should_leave_the_original_unchanged",
      build: () => {
        base.run("npm ci");
        base.fromImage("acme/app:latest");
        return base;
      },
      want: { workdir: "/home/tenki/app" },
    },
    {
      name: "When_a_branch_adds_a_step_then_should_carry_only_its_own_step",
      build: () => base.run("npm ci"),
      want: { workdir: "/home/tenki/app", steps: [{ run: { command: "npm ci" } }] },
    },
  ])("$name", ({ build, want }) => {
    expect(build().toJSON()).toEqual(want);
  });
});

describe("TemplateSpec.specVersion", () => {
  const parentId = "8d995c1c-8e24-4b3a-a8ab-a00316357385";
  it.each([
    {
      name: "When_a_v2_parent_template_sets_the_sandbox_spec_then_should_keep_the_parent",
      build: () => new TemplateSpec().fromTemplate(parentId).specVersion(" sandbox.template.v1 "),
      want: { specVersion: TEMPLATE_SPEC_VERSION_SANDBOX, base: { templateId: parentId } },
    },
    {
      name: "When_a_version_is_set_on_a_base_then_should_keep_the_base",
      build: () => new TemplateSpec().fromBaseImage("v2").specVersion(TEMPLATE_SPEC_VERSION_SANDBOX),
      want: { specVersion: TEMPLATE_SPEC_VERSION_SANDBOX, base: { baseImageVersion: "v2" } },
    },
  ])("$name", ({ build, want }) => {
    expect(build().toJSON()).toEqual(want);
  });
});

describe("TemplateSpec.fromBaseImage properties", () => {
  it("When_any_padded_well_formed_base_is_chosen_then_should_validate", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9][a-z0-9._-]{0,31}$/),
        fc.stringMatching(/^[ \t]{0,3}$/),
        (base, padding) => {
          expect(new TemplateSpec().fromBaseImage(`${padding}${base}${padding}`).validate()).toEqual([]);
        },
      ),
    );
  });

  it("When_any_malformed_base_is_chosen_then_should_mark_it_until_a_new_base_replaces_it", () => {
    fc.assert(
      fc.property(
        fc.string().filter((base) => !isWellFormedBase(base.trim())),
        (base) => {
          const marked = new TemplateSpec().fromBaseImage(base);
          expect(marked.validate().map((v) => v.field)).toEqual(["base"]);
          expect(marked.fromImage("acme/app:latest").validate()).toEqual([]);
        },
      ),
    );
  });

  it("When_any_image_and_spec_version_are_set_then_should_leave_the_pair_to_the_server", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z][a-z0-9.]{0,15}\.v[0-9]$/),
        fc.stringMatching(/^[a-z0-9-]{1,10}(\/[a-z0-9-]{1,10})?(:[a-z0-9.]{1,5})?$/),
        (version, image) => {
          expect(new TemplateSpec().fromImage(image).specVersion(version).validate()).toEqual([]);
        },
      ),
    );
  });
});

describe("TemplateSpec.toDirectRuntimeProto", () => {
  const start = { case: "start", value: expect.objectContaining({ command: "npm start" }) };
  it.each([
    {
      name: "When_the_spec_sets_no_base_then_should_return_the_runtime",
      spec: () => new TemplateSpec().start("npm start"),
    },
    {
      name: "When_the_spec_keeps_the_old_default_base_then_should_return_the_runtime",
      spec: () => new TemplateSpec().fromImage("sandbox").start("npm start"),
    },
    {
      name: "When_the_spec_has_no_base_then_should_return_the_runtime",
      spec: () => TemplateSpec.fromJSON({ runtime: { start: { command: "npm start" } } }),
    },
    {
      name: "When_the_base_has_no_source_then_should_return_the_runtime",
      spec: () => TemplateSpec.fromJSON({ base: {}, runtime: { start: { command: "npm start" } } }),
    },
  ])("$name", ({ spec }) => {
    expect(spec().toDirectRuntimeProto().entrypoint).toEqual(start);
  });

  it("When_the_base_is_malformed_then_should_report_it", () => {
    expect(() => new TemplateSpec().fromBaseImage("V2").start("npm start").toDirectRuntimeProto()).toThrow(
      `base: ${BASE_NAME_VIOLATION}`,
    );
  });

  it("When_the_spec_sets_another_base_then_should_point_to_fromBaseImage", () => {
    expect(() => new TemplateSpec().fromBaseImage("v2").start("npm start").toDirectRuntimeProto()).toThrow(
      "directRuntime accepts runtime settings only; configure the launch image, base (fromBaseImage) and resources on create",
    );
  });
});
