import { once } from "node:events";
import { createServer } from "node:http2";
import type { AddressInfo } from "node:net";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { describe, expect, it } from "vitest";

import { WorkspaceClient, WorkspaceVariableError } from "../src/index.js";
import * as secretsPb from "../src/internal/proto/tenki/cloud/workspace/v1beta1/secrets_pb.js";
import * as pb from "../src/internal/proto/tenki/cloud/workspace/v1beta1/variables_pb.js";

async function withServer(
  variables: Partial<ServiceImpl<typeof pb.WorkspaceVariablesService>>,
  run: (client: WorkspaceClient) => Promise<void>,
  secrets: Partial<ServiceImpl<typeof secretsPb.WorkspaceSecretsService>> = {},
): Promise<void> {
  const server = createServer(
    connectNodeAdapter({
      routes(router) {
        router.service(pb.WorkspaceVariablesService, variables);
        router.service(secretsPb.WorkspaceSecretsService, secrets);
      },
    }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = new WorkspaceClient({
    workspaceId: "workspace",
    authToken: "tk_test",
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  });
  try {
    await run(client);
  } finally {
    await client[Symbol.asyncDispose]();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("workspace variables", () => {
  it("creates a variable and returns it with its value", async () => {
    const createdAt = new Date("2026-11-26T08:00:00Z");
    const requests: pb.CreateVariableRequest[] = [];
    await withServer(
      {
        createVariable(request, context) {
          expect(context.requestHeader.get("authorization")).toBe("Bearer tk_test");
          requests.push(request);
          const { workspaceId, name, value, repository, description } = request;
          return {
            variable: {
              id: "variable-1",
              workspaceId,
              name,
              value,
              repository,
              description,
              environment: request.environment,
              createdAt: timestampFromDate(createdAt),
            },
          };
        },
      },
      async (client) => {
        const scoped = await client.variables.create("API_URL", "https://api.acme.dev", {
          repository: "acme/web",
          environment: "staging",
          description: "Staging API",
        });
        const empty = await client.variables.create("EMPTY", "");

        expect(requests[0]).toMatchObject({
          workspaceId: "workspace",
          name: "API_URL",
          value: "https://api.acme.dev",
          repository: "acme/web",
          environment: "staging",
          description: "Staging API",
        });
        expect(requests[1]).toMatchObject({ name: "EMPTY", value: "", repository: "", description: "" });
        expect(scoped).toEqual({
          id: "variable-1",
          workspaceId: "workspace",
          name: "API_URL",
          value: "https://api.acme.dev",
          repository: "acme/web",
          environment: "staging",
          description: "Staging API",
          createdAt,
          updatedAt: undefined,
        });
        expect(empty).toMatchObject({ value: "", repository: undefined, description: undefined });
      },
    );
  });

  it("updates only the fields that are set", async () => {
    const requests: pb.UpdateVariableRequest[] = [];
    await withServer(
      {
        updateVariable(request) {
          requests.push(request);
          return { variable: { id: request.variableId, workspaceId: request.workspaceId, name: "API_URL", value: "" } };
        },
      },
      async (client) => {
        expect(await client.variables.update("variable-1", { value: "" })).toMatchObject({
          id: "variable-1",
          value: "",
        });
        await client.variables.update("variable-1", { description: "" });
        await client.variables.update("variable-1", { repository: "acme/web" });
        await client.variables.update("variable-1", { availability: "workspace" });

        expect(requests[0]).toMatchObject({
          workspaceId: "workspace",
          variableId: "variable-1",
          value: "",
          availability: pb.VariableAvailability.UNSPECIFIED,
        });
        expect(requests[0].description).toBeUndefined();
        expect(requests[1].value).toBeUndefined();
        expect(requests[1].description).toBe("");
        // A repository alone moves the variable there.
        expect(requests[2]).toMatchObject({ availability: pb.VariableAvailability.REPOSITORY, repository: "acme/web" });
        expect(requests[3]).toMatchObject({ availability: pb.VariableAvailability.WORKSPACE, repository: "" });
      },
    );
  });

  it("refuses a malformed scope or value before sending a request", async () => {
    let calls = 0;
    const count = () => {
      calls++;
      return {};
    };
    const loneSurrogate = `a${String.fromCharCode(0xdc80)}b`;
    await withServer({ createVariable: count, updateVariable: count, listVariables: count }, async (client) => {
      await expect(client.variables.create("API_URL", "x", { environment: "staging" })).rejects.toThrow(
        "environment requires a repository",
      );
      await expect(client.variables.create("API_URL", "x", { repository: "acme" })).rejects.toThrow("owner/name");
      await expect(
        client.variables.update("variable-1", { availability: "workspace", repository: "acme/web" }),
      ).rejects.toThrow("cannot be combined");
      await expect(client.variables.update("variable-1", { availability: "repository" })).rejects.toThrow("owner/name");
      await expect(client.variables.list({ environment: "staging" })).rejects.toThrow(
        "environment requires a repository",
      );
      for (const environment of ["  ", " prod", "prod\t"]) {
        const options = { repository: "acme/api", environment };
        await expect(client.variables.create("API_URL", "x", options)).rejects.toThrow("whitespace");
        await expect(client.variables.list(options)).rejects.toThrow("whitespace");
      }
      await expect(client.variables.list({ repository: " acme/api", environment: "prod" })).rejects.toThrow(
        "owner/name",
      );
      await expect(client.variables.list({ availability: "everywhere" as never })).rejects.toThrow("availability");
      await expect(client.variables.create("API_URL", loneSurrogate)).rejects.toThrow("UTF-8");
      await expect(client.variables.update("variable-1", { value: loneSurrogate })).rejects.toThrow("UTF-8");
      // JavaScript callers: a missing env var or an object must not become "" or "[object Object]".
      await expect(client.variables.create("API_URL", undefined as never)).rejects.toThrow(TypeError);
      await expect(client.variables.update("variable-1", { value: { port: 1234 } as never })).rejects.toThrow(
        TypeError,
      );
      expect(calls).toBe(0);
    });
  });

  it("lists a full page of 64 KiB values", async () => {
    const value = "x".repeat(64 << 10);
    await withServer(
      { listVariables: () => ({ variables: Array.from({ length: 100 }, (_, i) => ({ id: `variable-${i}`, value })) }) },
      async (client) => {
        const page = await client.variables.list({ pageSize: 100 });
        expect(page.variables).toHaveLength(100);
        expect(page.variables.every((v) => v.value === value)).toBe(true);
      },
    );
  });

  it("gets and deletes a variable by ID", async () => {
    const requests: Array<pb.GetVariableRequest | pb.DeleteVariableRequest> = [];
    const respond = (request: pb.GetVariableRequest | pb.DeleteVariableRequest) => {
      requests.push(request);
      return { variable: { id: request.variableId, workspaceId: request.workspaceId, name: "API_URL", value: "a" } };
    };
    await withServer({ getVariable: respond, deleteVariable: respond }, async (client) => {
      expect(await client.variables.get("variable-1")).toMatchObject({ id: "variable-1", name: "API_URL", value: "a" });
      expect(await client.variables.delete("variable-2")).toMatchObject({ id: "variable-2", value: "a" });
      expect(requests).toMatchObject([
        { workspaceId: "workspace", variableId: "variable-1" },
        { workspaceId: "workspace", variableId: "variable-2" },
      ]);
    });
  });

  it("lists a page of variables with their values", async () => {
    const requests: pb.ListVariablesRequest[] = [];
    await withServer(
      {
        listVariables(request) {
          requests.push(request);
          return {
            variables: [
              { id: "variable-1", name: "API_URL", value: "b", repository: "acme/web", environment: "staging" },
            ],
            nextCursor: "next",
          };
        },
      },
      async (client) => {
        const page = await client.variables.list({
          repository: "acme/web",
          environment: "staging",
          pageSize: 2,
          cursor: "current",
        });
        await client.variables.list();
        await client.variables.list({ availability: "workspace" });

        expect(page).toMatchObject({
          variables: [{ id: "variable-1", value: "b", repository: "acme/web", environment: "staging" }],
          nextCursor: "next",
        });
        expect(requests[0]).toMatchObject({
          workspaceId: "workspace",
          pageSize: 2,
          cursor: "current",
          availability: pb.VariableAvailability.REPOSITORY,
          repository: "acme/web",
          environment: "staging",
        });
        expect(requests[1]).toMatchObject({ availability: pb.VariableAvailability.UNSPECIFIED, repository: "" });
        expect(requests[2]).toMatchObject({ availability: pb.VariableAvailability.WORKSPACE });
      },
    );
  });

  it("lists the repositories a variable can be limited to", async () => {
    const requests: secretsPb.ListSecretRepositoriesRequest[] = [];
    await withServer(
      {},
      async (client) => {
        expect(await client.variables.listRepositories({ pageSize: 1, cursor: "acme/a", search: "acme" })).toEqual({
          repositories: ["acme/api"],
          nextCursor: "acme/api",
        });
        expect(requests).toMatchObject([{ workspaceId: "workspace", pageSize: 1, cursor: "acme/a", search: "acme" }]);
      },
      {
        listSecretRepositories(request) {
          requests.push(request);
          return { repositories: [{ fullName: "acme/api" }], nextCursor: "acme/api" };
        },
      },
    );
  });

  it("keeps the server's status and message on errors", async () => {
    const exists = "a variable with this name already exists in this workspace or repository";
    await withServer(
      {
        createVariable() {
          throw new ConnectError(exists, Code.AlreadyExists);
        },
      },
      async (client) => {
        const error = await client.variables.create("api_url", "x").catch((err: unknown) => err);
        expect(error).toBeInstanceOf(WorkspaceVariableError);
        expect(error).toMatchObject({ code: Code.AlreadyExists, message: exists });
        await expect(client.variables.listRepositories()).rejects.toMatchObject({
          name: "WorkspaceVariableError",
          code: Code.PermissionDenied,
        });
      },
      {
        listSecretRepositories() {
          throw new ConnectError("permission denied", Code.PermissionDenied);
        },
      },
    );
  });
});
