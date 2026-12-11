import { readFileSync } from "node:fs";

export interface ParityVectors {
  secret_file_paths: { name: string; path: string; valid: boolean }[];
  secret_file_names: { name: string; content: string; names: string[] | null }[];
  run_timeout_ms: { name: string; timeout_ns: number | null; want: number }[];
}

export const parityVectors: ParityVectors = JSON.parse(
  readFileSync(new URL("parity_vectors.json", import.meta.url), "utf8"),
);
