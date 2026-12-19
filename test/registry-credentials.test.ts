import { describe, expect, it, vi } from "vitest";

import {
  RegistryCredentialKind,
  RegistryCredentialTestReason,
} from "../src/internal/proto/tenki/sandbox/v1/registry_credential_pb.js";
import { RegistryCredentialClient } from "../src/registry-credentials.js";
import { TemplateSpec } from "../src/template-spec.js";

const credential = {
  id: "0195f137-9a14-7a0b-b829-4e6ff55e2fc5",
  workspaceId: "workspace-1",
  registryHost: "ghcr.io",
  kind: RegistryCredentialKind.BASIC,
  username: "robot",
  awsRoleArn: "",
  revision: 3n,
};

describe("RegistryCredentialClient", () => {
  it("sends each kind's secret on create and never returns it", async () => {
    const createRegistryCredential = vi.fn(async () => ({ credential }));
    const client = new RegistryCredentialClient({ createRegistryCredential } as never);

    const created = await client.create(" ghcr.io ", { kind: "BASIC", username: "robot", password: "hunter2" });
    await client.create("gcr.io", { kind: "GCP_SERVICE_ACCOUNT", jsonKey: "{}" }, { workspaceId: "workspace-1" });
    await client.create("1.dkr.ecr.us-east-1.amazonaws.com", {
      kind: "AWS_ACCESS_KEY",
      accessKeyId: "AKIAEXAMPLEEXAMPLE",
      secretAccessKey: "aws-secret",
    });
    await client.create("1.dkr.ecr.us-east-1.amazonaws.com", {
      kind: "AWS_ROLE",
      roleArn: "arn:aws:iam::111111111111:role/pull",
    });

    const requests = createRegistryCredential.mock.calls.map((call) => (call as unknown[])[0] as never);
    expect(requests[0]).toMatchObject({
      registryHost: "ghcr.io",
      workspaceId: "",
      auth: { auth: { case: "basic", value: { username: "robot", password: "hunter2" } } },
    });
    expect(requests[1]).toMatchObject({ workspaceId: "workspace-1", auth: { auth: { case: "gcpServiceAccount" } } });
    expect(requests[2]).toMatchObject({
      auth: { auth: { case: "awsAccessKey", value: { secretAccessKey: "aws-secret" } } },
    });
    expect(requests[3]).toMatchObject({ auth: { auth: { case: "awsRole" } } });
    expect(created).toMatchObject({ id: credential.id, kind: "BASIC", registryHost: "ghcr.io", revision: 3n });
    expect(JSON.stringify(created, (_, v) => (typeof v === "bigint" ? v.toString() : v))).not.toContain("hunter2");
  });

  it("lists credentials with the AWS principal", async () => {
    const listRegistryCredentials = vi.fn(async () => ({
      credentials: [credential],
      awsPrincipalArn: "arn:aws:iam::000000000000:role/luxor",
    }));
    const client = new RegistryCredentialClient({ listRegistryCredentials } as never);
    const listed = await client.list();
    expect(listed.awsPrincipalArn).toBe("arn:aws:iam::000000000000:role/luxor");
    expect(listed.credentials.map((c) => c.kind)).toEqual(["BASIC"]);
  });

  it("guards update and delete with the revision, reading it for a bare ID", async () => {
    const getRegistryCredential = vi.fn(async () => ({ credential }));
    const updateRegistryCredential = vi.fn(async () => ({ credential: { ...credential, revision: 4n } }));
    const deleteRegistryCredential = vi.fn(async () => ({}));
    const client = new RegistryCredentialClient({
      getRegistryCredential,
      updateRegistryCredential,
      deleteRegistryCredential,
    } as never);

    const rotated = await client.update(credential.id, { kind: "BASIC", username: "robot", password: "rotated" });
    await client.delete({ id: credential.id, revision: 4n });

    expect(getRegistryCredential).toHaveBeenCalledTimes(1);
    expect(updateRegistryCredential.mock.calls[0]?.[0]).toMatchObject({
      credentialId: credential.id,
      expectedRevision: 3n,
    });
    expect(deleteRegistryCredential.mock.calls[0]?.[0]).toMatchObject({
      credentialId: credential.id,
      expectedRevision: 4n,
    });
    expect(rotated.revision).toBe(4n);
  });

  it("reports a test result", async () => {
    const testRegistryCredential = vi.fn(async () => ({
      ok: false,
      reason: RegistryCredentialTestReason.AUTH_FAILED,
      message: "IMAGE_REGISTRY_AUTH_FAILED: rejected",
      imageDigest: "",
    }));
    const client = new RegistryCredentialClient({ testRegistryCredential } as never);
    const result = await client.test({ id: credential.id }, " ghcr.io/acme/app ");
    expect(testRegistryCredential.mock.calls[0]?.[0]).toMatchObject({
      credentialId: credential.id,
      image: "ghcr.io/acme/app",
    });
    expect(result).toEqual({
      ok: false,
      reason: "AUTH_FAILED",
      message: "IMAGE_REGISTRY_AUTH_FAILED: rejected",
      imageDigest: "",
    });
  });
});

describe("TemplateSpec.fromContainerImage credential", () => {
  it("sets base.containerImage.credentialId from an ID or a credential", () => {
    expect(
      new TemplateSpec().fromContainerImage("ghcr.io/acme/app", { credential: credential.id }).toJSON(),
    ).toMatchObject({
      base: { containerImage: { ref: "ghcr.io/acme/app", credentialId: credential.id } },
    });
    expect(
      new TemplateSpec().fromContainerImage("ghcr.io/acme/app", { credential: { id: credential.id } }).toJSON(),
    ).toMatchObject({ base: { containerImage: { credentialId: credential.id } } });
    expect(new TemplateSpec().fromContainerImage("ubuntu:24.04").toJSON()).not.toHaveProperty(
      "base.containerImage.credentialId",
    );
  });
});
