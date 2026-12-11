import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { secretFileNames, secretFileToProto, validSecretFiles } from "../src/secret-files.js";
import { parityVectors } from "./parity-vectors.js";

const roots = ["/home/tenki/", "/home/sandbox/", "/workspace/", "/app/"];
const tail = fc
  .array(fc.stringMatching(/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,11}$/), { minLength: 1, maxLength: 4 })
  .map((segments) => segments.join("/"));
const safePath = fc.tuple(fc.constantFrom(...roots), tail).map(([root, rest]) => root + rest);
const name = fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_-]{0,15}$/);
const separator = fc.constantFrom(" ", ",", "=", ";", "\n", "\t", "\r\n");
const suffix = fc.constantFrom("", ".json", " ", "\n");

const rawFile = (path: string) => secretFileToProto({ path, raw: { name: "TOKEN" } });

function content(names: string[], separators: string[], end: string, marker: string): string {
  return names.map((n, i) => separators[i] + marker + n).join("") + (names.length ? end : "");
}

const markedContent = (marker: string, maxLength: number) =>
  fc
    .array(name, { maxLength })
    .chain((names) =>
      fc
        .tuple(fc.array(separator, { minLength: names.length, maxLength: names.length }), suffix)
        .map(([separators, end]) => ({ names, text: content(names, separators, end, marker) })),
    );

describe("validSecretFiles", () => {
  it.each(parityVectors.secret_file_paths)("$name", ({ path, valid }) => {
    expect(validSecretFiles([rawFile(path)], 0)).toBe(valid);
  });

  it("When_path_is_a_root_and_safe_segments_then_should_accept", () => {
    fc.assert(fc.property(safePath, (path) => validSecretFiles([rawFile(path)], 0)));
  });

  it("When_path_has_any_control_character_then_should_reject", () => {
    fc.assert(
      fc.property(safePath, fc.nat(), fc.integer({ min: 0, max: 0x1f }), (path, at, code) => {
        const index = at % (path.length + 1);
        const bad = path.slice(0, index) + String.fromCharCode(code) + path.slice(index);
        return !validSecretFiles([rawFile(bad)], 0);
      }),
    );
  });

  it("When_both_guest_homes_name_the_same_file_then_should_reject", () => {
    fc.assert(
      fc.property(
        tail,
        (rest) => !validSecretFiles([rawFile("/home/tenki/" + rest), rawFile("/home/sandbox/" + rest)], 0),
      ),
    );
  });
});

describe("secretFileNames", () => {
  it.each(parityVectors.secret_file_names)("$name", ({ content, names }) => {
    expect(secretFileNames(content)).toEqual(names);
  });

  it("When_markers_name_secrets_then_should_find_each_once_in_first_seen_order", () => {
    fc.assert(
      fc.property(markedContent("secrets://", 10), ({ names, text }) => {
        expect(secretFileNames(text)).toEqual([...new Set(names)]);
      }),
    );
  });

  it("When_every_marker_is_escaped_then_should_find_no_names", () => {
    fc.assert(
      fc.property(markedContent("\\secrets://", 10), ({ text }) => {
        expect(secretFileNames(text)).toEqual([]);
      }),
    );
  });

  it("When_content_names_more_than_64_secrets_then_should_reject", () => {
    fc.assert(
      fc.property(fc.uniqueArray(name, { maxLength: 80 }), (names) => {
        const text = names.map((n) => " secrets://" + n).join("");
        expect(secretFileNames(text) !== null).toBe(names.length <= 64);
      }),
    );
  });

  it("When_content_has_a_forbidden_control_character_then_should_reject", () => {
    fc.assert(
      fc.property(
        markedContent("secrets://", 5),
        fc.nat(),
        fc.constantFrom(0, 1, 8, 0x0b, 0x0c, 0x0e, 0x1b, 0x1f),
        ({ text }, at, code) => {
          const index = at % (text.length + 1);
          expect(secretFileNames(text.slice(0, index) + String.fromCharCode(code) + text.slice(index))).toBeNull();
        },
      ),
    );
  });
});
