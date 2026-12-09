import { describe, expect, it } from "vitest";

import { TemplateSpec } from "../src/template-spec.js";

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
