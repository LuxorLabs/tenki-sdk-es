import { readFileSync } from "node:fs";

export interface ParityVectors {
  commands: { count: number; valid: boolean }[];
  step_names: { count: number; valid: boolean }[];
  backoff: { attempt: number; base: number }[];
  gateways: { url: string; host: string }[];
  reasons: { reason: string; cause: string }[];
  git_failures: { stderr: string; retryable: boolean }[];
  output: { text: string; limit: number; kept: number }[];

  secret_file_paths: { name: string; path: string; valid: boolean }[];
  secret_file_names: { name: string; content: string; names: string[] | null }[];
  run_timeout_ms: { name: string; timeout_ns: number | null; want: number }[];
  failed_preconditions: { message: string; error: "base_image_unavailable" | "invalid_state" }[];
  template_spec_versions: { name: string; spec: string; valid: boolean }[];
  create_bases: { from_base_image: string; valid: boolean }[];
}

export const parityVectors: ParityVectors = JSON.parse(
  readFileSync(new URL("parity_vectors.json", import.meta.url), "utf8"),
);
