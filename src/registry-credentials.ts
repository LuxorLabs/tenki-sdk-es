import { create } from "@bufbuild/protobuf";
import { timestampDate } from "@bufbuild/protobuf/wkt";
import type { Client } from "@connectrpc/connect";

import { mapError } from "./errors.js";
import {
  CreateRegistryCredentialRequestSchema,
  DeleteRegistryCredentialRequestSchema,
  GetRegistryCredentialRequestSchema,
  ListRegistryCredentialsRequestSchema,
  RegistryCredentialKind as ProtoRegistryCredentialKind,
  RegistryCredentialTestReason as ProtoRegistryCredentialTestReason,
  RegistryCredentialAuthSchema,
  TestRegistryCredentialRequestSchema,
  UpdateRegistryCredentialRequestSchema,
  type RegistryCredential as ProtoRegistryCredential,
  type RegistryCredentialAuth as ProtoRegistryCredentialAuth,
} from "./internal/proto/tenki/sandbox/v1/registry_credential_pb.js";
import type { SandboxService } from "./internal/proto/tenki/sandbox/v1/sandbox_pb.js";

export type RegistryCredentialKind = "UNSPECIFIED" | "BASIC" | "GCP_SERVICE_ACCOUNT" | "AWS_ACCESS_KEY" | "AWS_ROLE";

/**
 * The secret part of a registry credential. It is sent on create and update only and never returned.
 * BASIC covers Docker Hub, GHCR, Azure ACR and self-hosted registries; AWS_ROLE stores nothing secret: Luxor assumes
 * the role with the workspace ID as external ID.
 */
export type RegistryCredentialAuth =
  | { kind: "BASIC"; username: string; password: string }
  | { kind: "GCP_SERVICE_ACCOUNT"; jsonKey: string }
  | { kind: "AWS_ACCESS_KEY"; accessKeyId: string; secretAccessKey: string }
  | { kind: "AWS_ROLE"; roleArn: string };

export interface RegistryCredential {
  id: string;
  workspaceId: string;
  /** Normalized registry host, e.g. ghcr.io or index.docker.io. */
  registryHost: string;
  kind: RegistryCredentialKind;
  /** The basic username, the AWS access key ID or the service account email. */
  username: string;
  awsRoleArn: string;
  createdAt?: Date;
  updatedAt?: Date;
  /** When a template build last used it. */
  lastUsedAt?: Date;
  revision: bigint;
}

export interface RegistryCredentialList {
  credentials: RegistryCredential[];
  /** The AWS principal an AWS_ROLE credential's trust policy must allow; empty when AWS roles are unavailable. */
  awsPrincipalArn: string;
}

export type RegistryCredentialTestReason =
  | "UNSPECIFIED"
  | "OK"
  | "AUTH_FAILED"
  | "IMAGE_NOT_FOUND"
  | "SECRET_MISSING"
  | "REGISTRY_UNAVAILABLE"
  | "ROLE_UNAVAILABLE"
  | "IMAGE_UNSUPPORTED";

export interface RegistryCredentialTest {
  ok: boolean;
  reason: RegistryCredentialTestReason;
  /** Why the test failed; empty when ok. */
  message: string;
  /** The image's linux/amd64 manifest digest when ok. */
  imageDigest: string;
}

/** A credential ID, or a credential whose revision guards the change. */
export type RegistryCredentialRef = string | Pick<RegistryCredential, "id" | "revision">;

export function registryCredentialFromProto(proto: ProtoRegistryCredential): RegistryCredential {
  return {
    id: proto.id,
    workspaceId: proto.workspaceId,
    registryHost: proto.registryHost,
    kind: (ProtoRegistryCredentialKind[proto.kind]?.replace("REGISTRY_CREDENTIAL_KIND_", "") ??
      "UNSPECIFIED") as RegistryCredentialKind,
    username: proto.username,
    awsRoleArn: proto.awsRoleArn,
    createdAt: proto.createdAt ? timestampDate(proto.createdAt) : undefined,
    updatedAt: proto.updatedAt ? timestampDate(proto.updatedAt) : undefined,
    lastUsedAt: proto.lastUsedAt ? timestampDate(proto.lastUsedAt) : undefined,
    revision: proto.revision,
  };
}

function registryCredentialAuth(auth: RegistryCredentialAuth): ProtoRegistryCredentialAuth {
  switch (auth.kind) {
    case "BASIC":
      return create(RegistryCredentialAuthSchema, {
        auth: { case: "basic", value: { username: auth.username.trim(), password: auth.password } },
      });
    case "GCP_SERVICE_ACCOUNT":
      return create(RegistryCredentialAuthSchema, {
        auth: { case: "gcpServiceAccount", value: { jsonKey: auth.jsonKey } },
      });
    case "AWS_ACCESS_KEY":
      return create(RegistryCredentialAuthSchema, {
        auth: {
          case: "awsAccessKey",
          value: { accessKeyId: auth.accessKeyId.trim(), secretAccessKey: auth.secretAccessKey },
        },
      });
    case "AWS_ROLE":
      return create(RegistryCredentialAuthSchema, {
        auth: { case: "awsRole", value: { roleArn: auth.roleArn.trim() } },
      });
    default:
      throw new TypeError(`unknown registry credential kind ${(auth as { kind: unknown }).kind}`);
  }
}

/** Workspace registry credentials that container image builds pull private images with. */
export class RegistryCredentialClient {
  constructor(private readonly rpcClient: Client<typeof SandboxService>) {}

  /** Save a credential for a registry host such as ghcr.io; only workspace admins and keys with Secrets access may. */
  async create(
    registryHost: string,
    auth: RegistryCredentialAuth,
    options?: { workspaceId?: string },
  ): Promise<RegistryCredential> {
    try {
      const resp = await this.rpcClient.createRegistryCredential(
        create(CreateRegistryCredentialRequestSchema, {
          workspaceId: options?.workspaceId?.trim() ?? "",
          registryHost: registryHost.trim(),
          auth: registryCredentialAuth(auth),
        }),
      );
      return registryCredentialFromProto(resp.credential!);
    } catch (err) {
      throw mapError(err);
    }
  }

  async get(credentialId: string): Promise<RegistryCredential> {
    try {
      const resp = await this.rpcClient.getRegistryCredential(
        create(GetRegistryCredentialRequestSchema, { credentialId: credentialId.trim() }),
      );
      return registryCredentialFromProto(resp.credential!);
    } catch (err) {
      throw mapError(err);
    }
  }

  async list(options?: { workspaceId?: string }): Promise<RegistryCredentialList> {
    try {
      const resp = await this.rpcClient.listRegistryCredentials(
        create(ListRegistryCredentialsRequestSchema, { workspaceId: options?.workspaceId?.trim() ?? "" }),
      );
      return {
        credentials: resp.credentials.map(registryCredentialFromProto),
        awsPrincipalArn: resp.awsPrincipalArn,
      };
    } catch (err) {
      throw mapError(err);
    }
  }

  /** Replace the credential's secret (rotate); the registry host stays. A bare ID updates the current revision. */
  async update(credential: RegistryCredentialRef, auth: RegistryCredentialAuth): Promise<RegistryCredential> {
    try {
      const { id, revision } = await this.current(credential);
      const resp = await this.rpcClient.updateRegistryCredential(
        create(UpdateRegistryCredentialRequestSchema, {
          credentialId: id,
          auth: registryCredentialAuth(auth),
          expectedRevision: revision,
        }),
      );
      return registryCredentialFromProto(resp.credential!);
    } catch (err) {
      throw mapError(err);
    }
  }

  /** Delete the credential and its secret. A bare ID deletes the current revision. */
  async delete(credential: RegistryCredentialRef): Promise<void> {
    try {
      const { id, revision } = await this.current(credential);
      await this.rpcClient.deleteRegistryCredential(
        create(DeleteRegistryCredentialRequestSchema, { credentialId: id, expectedRevision: revision }),
      );
    } catch (err) {
      throw mapError(err);
    }
  }

  /** Read `image`'s manifest with the credential, as a build would; a rejected credential is a result, not an error. */
  async test(credential: string | { id: string }, image: string): Promise<RegistryCredentialTest> {
    try {
      const resp = await this.rpcClient.testRegistryCredential(
        create(TestRegistryCredentialRequestSchema, {
          credentialId: (typeof credential === "string" ? credential : credential.id).trim(),
          image: image.trim(),
        }),
      );
      return {
        ok: resp.ok,
        reason: (ProtoRegistryCredentialTestReason[resp.reason]?.replace("REGISTRY_CREDENTIAL_TEST_REASON_", "") ??
          "UNSPECIFIED") as RegistryCredentialTestReason,
        message: resp.message,
        imageDigest: resp.imageDigest,
      };
    } catch (err) {
      throw mapError(err);
    }
  }

  private async current(credential: RegistryCredentialRef): Promise<{ id: string; revision: bigint }> {
    if (typeof credential !== "string") return { id: credential.id, revision: credential.revision };
    const resp = await this.rpcClient.getRegistryCredential(
      create(GetRegistryCredentialRequestSchema, { credentialId: credential.trim() }),
    );
    return { id: resp.credential!.id, revision: resp.credential!.revision };
  }
}
