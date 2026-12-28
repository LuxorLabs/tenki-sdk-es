import { timestampDate } from "@bufbuild/protobuf/wkt";
import { ConnectError, type Client, type Code } from "@connectrpc/connect";

import type * as secretsPb from "./internal/proto/tenki/cloud/workspace/v1beta1/secrets_pb.js";
import * as pb from "./internal/proto/tenki/cloud/workspace/v1beta1/variables_pb.js";
import { checkEnvironment, checkRepository, type SecretRepositoryPageOptions } from "./workspace-secrets.js";

/** A failed variable RPC, with the server's message and status. */
export class WorkspaceVariableError extends Error {
  constructor(
    message: string,
    readonly code: Code,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "WorkspaceVariableError";
  }
}
function throwVariableError(error: unknown): never {
  if (error instanceof ConnectError) throw new WorkspaceVariableError(error.rawMessage, error.code, { cause: error });
  throw error;
}

/** Where a variable applies: every CI job and sandbox in the workspace, or CI jobs in one repository. */
export type VariableAvailability = "workspace" | "repository";

export interface WorkspaceVariable {
  id: string;
  workspaceId: string;
  name: string;
  value: string;
  /** Repository (owner/name) whose CI jobs get the variable; undefined for a workspace variable. */
  repository?: string;
  environment?: string;
  /** One-line note for the people who manage the variable; undefined when there is none. */
  description?: string;
  createdAt?: Date;
  updatedAt?: Date;
}
export interface CreateVariableOptions {
  /** Gives the variable only to CI jobs in this connected repository (owner/name); omit for a workspace variable. */
  repository?: string;
  /** Only jobs approved for this CI environment receive the value. Requires `repository`. */
  environment?: string;
  description?: string;
}
/** Changes only what is set, at least one field. The name cannot change. */
export interface UpdateVariableOptions {
  /** An empty string sets an empty value. */
  value?: string;
  /** An empty string clears the description. */
  description?: string;
  /** Omitted keeps the availability unless `repository` is set; "repository", or `repository` alone, moves the variable there. */
  availability?: VariableAvailability;
  repository?: string;
}
export interface ListVariablesOptions {
  pageSize?: number;
  cursor?: string;
  /** Omitted lists workspace and repository variables; `repository`, with or without "repository", narrows to one repository. */
  availability?: VariableAvailability;
  repository?: string;
  /** Filter by CI environment within `repository`. */
  environment?: string;
}

/** protobuf-es would send a non-string as "" or "[object Object]" and replace lone surrogates with U+FFFD. */
function checkValue(value: unknown): void {
  if (typeof value !== "string") throw new TypeError("variable value must be a string");
  if (/\p{Cs}/u.test(value)) throw new Error("variable value must be valid UTF-8");
}

function variable(v: pb.Variable | undefined): WorkspaceVariable {
  if (!v) throw new Error("Missing variable");
  return {
    id: v.id,
    workspaceId: v.workspaceId,
    name: v.name,
    value: v.value,
    repository: v.repository || undefined,
    environment: v.environment || undefined,
    description: v.description || undefined,
    createdAt: v.createdAt && timestampDate(v.createdAt),
    updatedAt: v.updatedAt && timestampDate(v.updatedAt),
  };
}

/** A repository without an availability means repository availability, and workspace refuses one, as for secrets. */
function variableAvailability(
  availability: VariableAvailability | undefined,
  repository?: string,
): pb.VariableAvailability {
  if (repository) {
    if (availability === "workspace") throw new Error("availability workspace cannot be combined with a repository");
    checkRepository(repository);
  }
  switch (availability) {
    case undefined:
      return repository ? pb.VariableAvailability.REPOSITORY : pb.VariableAvailability.UNSPECIFIED;
    case "workspace":
      return pb.VariableAvailability.WORKSPACE;
    case "repository":
      return pb.VariableAvailability.REPOSITORY;
  }
  throw new Error(`unknown variable availability ${JSON.stringify(availability)}`);
}

/** Access through WorkspaceClient.variables. Values are plain text and come back with every variable a method returns. */
export class Variables {
  constructor(
    private readonly workspaceId: string,
    private readonly rpc: Client<typeof pb.WorkspaceVariablesService>,
    private readonly secrets: Client<typeof secretsPb.WorkspaceSecretsService>,
  ) {}
  /** With `repository`, only CI jobs in that connected repository get it, in place of a workspace variable with the same name. */
  async create(name: string, value: string, options: CreateVariableOptions = {}): Promise<WorkspaceVariable> {
    const { repository = "", environment = "", description = "" } = options;
    checkEnvironment(environment, repository);
    if (repository) checkRepository(repository);
    checkValue(value);
    const response = await this.rpc
      .createVariable({ workspaceId: this.workspaceId, name, value, repository, environment, description })
      .catch(throwVariableError);
    return variable(response.variable);
  }
  async update(variableId: string, options: UpdateVariableOptions): Promise<WorkspaceVariable> {
    const availability = variableAvailability(options.availability, options.repository);
    if (availability === pb.VariableAvailability.REPOSITORY) checkRepository(options.repository ?? "");
    if (options.value !== undefined) checkValue(options.value);
    const response = await this.rpc
      .updateVariable({
        workspaceId: this.workspaceId,
        variableId,
        value: options.value,
        description: options.description,
        availability,
        repository: options.repository,
      })
      .catch(throwVariableError);
    return variable(response.variable);
  }
  async get(variableId: string): Promise<WorkspaceVariable> {
    const response = await this.rpc
      .getVariable({ workspaceId: this.workspaceId, variableId })
      .catch(throwVariableError);
    return variable(response.variable);
  }
  /** Returns the variable as it was; it cannot be restored. */
  async delete(variableId: string): Promise<WorkspaceVariable> {
    const response = await this.rpc
      .deleteVariable({ workspaceId: this.workspaceId, variableId })
      .catch(throwVariableError);
    return variable(response.variable);
  }
  async list(options: ListVariablesOptions = {}): Promise<{ variables: WorkspaceVariable[]; nextCursor: string }> {
    checkEnvironment(options.environment, options.repository);
    const availability = variableAvailability(options.availability, options.repository);
    const response = await this.rpc
      .listVariables({
        workspaceId: this.workspaceId,
        pageSize: options.pageSize,
        cursor: options.cursor,
        availability,
        repository: options.repository,
        environment: options.environment,
      })
      .catch(throwVariableError);
    return { variables: response.variables.map(variable), nextCursor: response.nextCursor };
  }
  /** Lists the connected repositories (owner/name) a variable can be limited to, ordered by name. */
  async listRepositories(
    options: SecretRepositoryPageOptions = {},
  ): Promise<{ repositories: string[]; nextCursor: string }> {
    const response = await this.secrets
      .listSecretRepositories({
        workspaceId: this.workspaceId,
        pageSize: options.pageSize,
        cursor: options.cursor,
        search: options.search,
      })
      .catch(throwVariableError);
    return {
      repositories: response.repositories.map((repository) => repository.fullName),
      nextCursor: response.nextCursor,
    };
  }
}
