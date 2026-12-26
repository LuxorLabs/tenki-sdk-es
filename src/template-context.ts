import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, open, readdir, readFile, readlink, realpath, rm, stat, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable, Transform, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { create } from "@bufbuild/protobuf";
import { timestampDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError, type Client } from "@connectrpc/connect";

import { mapError, SandboxError } from "./errors.js";
import type { SandboxService } from "./internal/proto/tenki/sandbox/v1/sandbox_pb.js";
import {
  BeginTemplateContextUploadRequestSchema,
  CompleteTemplateContextUploadRequestSchema,
  GetTemplateContextRequestSchema,
  UploadTemplateContextPartRequestSchema,
  type TemplateContextArchive as ProtoTemplateContextArchive,
  type TemplateDockerfile,
} from "./internal/proto/tenki/sandbox/v1/template_pb.js";

/** mtime of every archived entry (2000-01-01T00:00:00Z), so the archive hash depends only on content. */
const TEMPLATE_CONTEXT_EPOCH = 946684800;
const BLOCK = 512;

/** A directory on this machine uploaded as the build context that copy steps read from. */
export interface LocalContext {
  /** Context root; omitted means the current directory. */
  dir?: string;
  /** Context-relative paths to archive; omitted means the copy step sources, or the whole directory for uploadTemplateContext. */
  paths?: string[];
  /** .dockerignore-style rules applied after the directory's .dockerignore and .luxorignore. */
  ignore?: string[];
}

/** An uploaded build context, reusable by its SHA-256 until it expires. */
export interface TemplateContextArchive {
  sha256: string;
  workspaceId: string;
  sizeBytes: number;
  createdAt: Date;
  expiresAt: Date;
  /** False when the workspace already had this archive and no bytes were sent. */
  uploaded: boolean;
}

/** @internal Archives a local context and uploads it unless the workspace already has an identical archive. */
export async function uploadTemplateContext(
  rpc: Client<typeof SandboxService>,
  local: LocalContext,
  workspaceId: string,
  dockerfile?: TemplateDockerfile,
): Promise<TemplateContextArchive> {
  const file = path.join(tmpdir(), `luxor-build-context-${randomUUID()}.tar.gz`);
  let handle: FileHandle | undefined;
  try {
    const { sha256, sizeBytes } = await writeTemplateContextArchive(
      local,
      createWriteStream(file, { flags: "wx", mode: 0o600 }),
    );

    try {
      const got = await rpc.getTemplateContext(create(GetTemplateContextRequestSchema, { workspaceId, sha256 }));
      return templateContextArchiveFromProto(got.context, false);
    } catch (err) {
      if (ConnectError.from(err).code !== Code.NotFound) throw mapError(err);
    }
    try {
      const begun = await rpc.beginTemplateContextUpload(
        // The server checks the Dockerfile first, so a rejected one uploads nothing.
        create(BeginTemplateContextUploadRequestSchema, {
          workspaceId,
          sha256,
          sizeBytes: BigInt(sizeBytes),
          dockerfile,
        }),
      );
      if (!begun.uploadId) return templateContextArchiveFromProto(begun.context, false);
      const partSize = Number(begun.partSizeBytes);
      handle = await open(file, "r");
      const buf = Buffer.alloc(partSize);
      for (let part = 1; part <= begun.partCount; part++) {
        const n = await readAt(handle, buf, (part - 1) * partSize);
        await rpc.uploadTemplateContextPart(
          create(UploadTemplateContextPartRequestSchema, {
            workspaceId,
            sha256,
            uploadId: begun.uploadId,
            partNumber: part,
            data: buf.subarray(0, n),
          }),
        );
      }
      const done = await rpc.completeTemplateContextUpload(
        create(CompleteTemplateContextUploadRequestSchema, { workspaceId, sha256, uploadId: begun.uploadId }),
      );
      return templateContextArchiveFromProto(done.context, true);
    } catch (err) {
      throw mapError(err);
    }
  } finally {
    await handle?.close().catch(() => undefined);
    await rm(file, { force: true }).catch(() => undefined);
  }
}

async function readAt(handle: FileHandle, buf: Buffer, position: number): Promise<number> {
  let n = 0;
  while (n < buf.length) {
    const { bytesRead } = await handle.read(buf, n, buf.length - n, position + n);
    if (bytesRead === 0) break;
    n += bytesRead;
  }
  return n;
}

function templateContextArchiveFromProto(
  archive: ProtoTemplateContextArchive | undefined,
  uploaded: boolean,
): TemplateContextArchive {
  return {
    sha256: archive?.sha256 ?? "",
    workspaceId: archive?.workspaceId ?? "",
    sizeBytes: Number(archive?.sizeBytes ?? 0n),
    createdAt: archive?.createdAt ? timestampDate(archive.createdAt) : new Date(0),
    expiresAt: archive?.expiresAt ? timestampDate(archive.expiresAt) : new Date(0),
    uploaded,
  };
}

type EntryKind = "dir" | "file" | "symlink";

interface ContextEntry {
  name: string;
  kind: EntryKind;
  source: string;
  link: string;
  size: number;
  executable: boolean;
}

/**
 * @internal Writes a gzip tar of the context to `out` and returns its SHA-256 and size. Entries are sorted with fixed
 * owners, mtimes and modes, so the same files always produce the same archive.
 */
export async function writeTemplateContextArchive(
  local: LocalContext,
  out: Writable,
): Promise<{ sha256: string; sizeBytes: number }> {
  const { root, entries } = await collectContextEntries(local);
  const hash = createHash("sha256");
  let sizeBytes = 0;
  const tap = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      // Byte 9 of the gzip header is the OS; 255 ("unknown") keeps the archive independent of the host.
      if (sizeBytes <= 9 && sizeBytes + chunk.length > 9) chunk[9 - sizeBytes] = 255;
      hash.update(chunk);
      sizeBytes += chunk.length;
      callback(null, chunk);
    },
  });
  await pipeline(Readable.from(tarBlocks(root, entries)), createGzip(), tap, out);
  return { sha256: hash.digest("hex"), sizeBytes };
}

async function* tarBlocks(root: string, entries: ContextEntry[]): AsyncGenerator<Buffer> {
  for (const entry of entries) {
    yield* tarHeader(entry);
    if (entry.kind !== "file") continue;
    const file = await openContextFile(root, entry);
    try {
      let remaining = entry.size;
      while (remaining > 0) {
        const chunk = Buffer.alloc(Math.min(remaining, 64 * 1024));
        const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
        if (bytesRead === 0) throw new SandboxError(`archive ${entry.name} changed while it was read`);
        remaining -= bytesRead;
        yield chunk.subarray(0, bytesRead);
      }
    } finally {
      await file.close();
    }
    const pad = (BLOCK - (entry.size % BLOCK)) % BLOCK;
    if (pad) yield Buffer.alloc(pad);
  }
  yield Buffer.alloc(BLOCK * 2);
}

/** Checks the file after opening it, because a directory on its path can become a link after the walk. */
async function openContextFile(root: string, entry: ContextEntry): Promise<FileHandle> {
  const file = await open(entry.source, "r");
  try {
    const resolved = await realpath(entry.source);
    if (isWithinContext(root, resolved)) {
      const [opened, current] = await Promise.all([file.stat({ bigint: true }), lstat(resolved, { bigint: true })]);
      if (opened.dev === current.dev && opened.ino === current.ino) return file;
    }
  } catch {
    // Reported below: a path that cannot be resolved again has changed.
  }
  await file.close();
  throw new SandboxError(
    `archive ${entry.name}: it changed while the build context was read, or it is now outside the build context`,
  );
}

function isWithinContext(root: string, resolved: string): boolean {
  const relative = path.relative(root, resolved);
  return !path.isAbsolute(relative) && !escapesContext(relative.split(path.sep).join("/"));
}

function tarHeader(entry: ContextEntry): Buffer[] {
  const name = entry.kind === "dir" ? `${entry.name}/` : entry.name;
  const size = entry.kind === "file" ? entry.size : 0;
  const pax: Record<string, string> = {};
  const split = splitUstarName(name);
  if (!split) pax.path = name;
  if (!fitsUstar(entry.link, 100)) pax.linkpath = entry.link;
  if (size > 0o77777777777) pax.size = String(size);

  const blocks: Buffer[] = [];
  const keys = Object.keys(pax).sort();
  if (keys.length) {
    const body = Buffer.concat(keys.map((key) => paxRecord(key, pax[key]!)));
    blocks.push(
      ustarHeader({ name: "././@PaxHeader", prefix: "", mode: 0o644, size: body.length, typeflag: "x", link: "" }),
      body,
    );
    const pad = (BLOCK - (body.length % BLOCK)) % BLOCK;
    if (pad) blocks.push(Buffer.alloc(pad));
  }
  blocks.push(
    ustarHeader({
      name: split?.name ?? asciiPrefix(name, 100),
      prefix: split?.prefix ?? "",
      mode: entry.kind === "dir" ? 0o755 : entry.kind === "symlink" ? 0o777 : entry.executable ? 0o755 : 0o644,
      size: pax.size ? 0 : size,
      typeflag: entry.kind === "dir" ? "5" : entry.kind === "symlink" ? "2" : "0",
      link: pax.linkpath ? asciiPrefix(entry.link, 100) : entry.link,
    }),
  );
  return blocks;
}

function fitsUstar(value: string, max: number): boolean {
  return Buffer.byteLength(value) <= max && /^[\x00-\x7f]*$/.test(value);
}

function asciiPrefix(value: string, max: number): string {
  return value.replace(/[^\x00-\x7f]/g, "_").slice(0, max);
}

function splitUstarName(name: string): { name: string; prefix: string } | undefined {
  if (!/^[\x00-\x7f]*$/.test(name)) return undefined;
  if (name.length <= 100) return { name, prefix: "" };
  const trimmed = name.endsWith("/") ? name.slice(0, -1) : name;
  for (let i = trimmed.indexOf("/"); i > 0; i = trimmed.indexOf("/", i + 1)) {
    if (i > 155) break;
    const rest = name.slice(i + 1);
    if (rest.length > 0 && rest.length <= 100) return { name: rest, prefix: name.slice(0, i) };
  }
  return undefined;
}

function paxRecord(key: string, value: string): Buffer {
  const rest = Buffer.byteLength(` ${key}=${value}\n`);
  let length = rest + String(rest).length;
  if (String(length).length + rest !== length) length = rest + String(length).length;
  return Buffer.from(`${length} ${key}=${value}\n`);
}

function ustarHeader(h: {
  name: string;
  prefix: string;
  mode: number;
  size: number;
  typeflag: string;
  link: string;
}): Buffer {
  const header = Buffer.alloc(BLOCK);
  header.write(h.name, 0, 100, "ascii");
  writeOctal(header, h.mode, 100, 8);
  writeOctal(header, 0, 108, 8);
  writeOctal(header, 0, 116, 8);
  writeOctal(header, h.size, 124, 12);
  writeOctal(header, TEMPLATE_CONTEXT_EPOCH, 136, 12);
  header.fill(" ", 148, 156);
  header.write(h.typeflag, 156, 1, "ascii");
  header.write(h.link, 157, 100, "ascii");
  header.write("ustar\x0000", 257, 8, "ascii");
  writeOctal(header, 0, 329, 8);
  writeOctal(header, 0, 337, 8);
  header.write(h.prefix, 345, 155, "ascii");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\x00 `, 148, 8, "ascii");
  return header;
}

function writeOctal(header: Buffer, value: number, offset: number, width: number): void {
  header.write(`${value.toString(8).padStart(width - 1, "0")}\x00`, offset, width, "ascii");
}

async function collectContextEntries(local: LocalContext): Promise<{ root: string; entries: ContextEntry[] }> {
  const dir = path.resolve(local.dir || ".");
  const info = await stat(dir).catch(() => undefined);
  if (!info?.isDirectory()) throw new SandboxError(`build context ${dir} is not a directory`);
  const root = await realpath(dir);

  const rules: string[] = [];
  for (const name of [".dockerignore", ".luxorignore"]) {
    rules.push(...(await readIgnoreFile(path.join(root, name))));
  }
  const matcher = newIgnoreMatcher([...rules, ...(local.ignore ?? [])]);

  const entries = new Map<string, ContextEntry>();
  for (const raw of local.paths ?? []) {
    const src = cleanPath(raw.trim().split(path.sep).join("/"));
    const violation = contextRelativePathViolation(src);
    if (violation) throw new SandboxError(`copy source ${JSON.stringify(raw)}: ${violation}`);
    const before = entries.size;
    await walkContextSource(root, src, matcher, entries);
    if (entries.size === before && !contextHasPath(entries, src)) {
      throw new SandboxError(`copy source ${JSON.stringify(raw)} matches no files in ${root} after ignore rules`);
    }
  }
  const sorted = [...entries.values()].sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
  return { root, entries: sorted };
}

function contextHasPath(entries: Map<string, ContextEntry>, src: string): boolean {
  return src === "." ? entries.size > 0 : entries.has(src);
}

/** @internal Reports why a copy source is not context-relative, or "" when it is. */
export function contextRelativePathViolation(p: string): string {
  if (p === "") return "path is required";
  if (p.startsWith("/")) return "path must be relative to the build context";
  if (p.split("/").includes("..")) return "path cannot traverse above the build context";
  return "";
}

async function walkContextSource(
  root: string,
  src: string,
  matcher: IgnoreMatcher,
  entries: Map<string, ContextEntry>,
): Promise<void> {
  const start = path.join(root, ...src.split("/"));
  try {
    await lstat(start);
  } catch {
    throw new SandboxError(`copy source ${JSON.stringify(src)} is not in the build context ${root}`);
  }
  // The walk never follows links, but opening start follows any link among its parent directories.
  if (src !== "." && !isWithinContext(root, await realpath(path.dirname(start)))) {
    throw new SandboxError(
      `copy source ${JSON.stringify(src)} goes through a symlink that points outside the build context`,
    );
  }
  await visit(start);

  async function visit(abs: string): Promise<void> {
    const name = path.relative(root, abs).split(path.sep).join("/") || ".";
    const info = await lstat(abs);
    if (name !== ".") {
      if (matcher.excludes(name)) {
        if (info.isDirectory() && matcher.hasNegations) await visitChildren(abs);
        return;
      }
      const entry: ContextEntry = {
        name,
        kind: "file",
        source: abs,
        link: "",
        size: info.size,
        executable: (info.mode & 0o111) !== 0,
      };
      if (info.isDirectory()) {
        entry.kind = "dir";
      } else if (info.isSymbolicLink()) {
        entry.kind = "symlink";
        const link = await readlink(abs, { encoding: "buffer" });
        if (!isUtf8(link)) throw new SandboxError("build context symlink target is not UTF-8");
        entry.link = link.toString();
        const target = entry.link.split(path.sep).join("/");
        if (path.posix.isAbsolute(target) || escapesContext(path.posix.join(path.posix.dirname(name), target))) {
          throw new SandboxError(`symlink ${name} points outside the build context`);
        }
      } else if (!info.isFile()) {
        return;
      }
      for (let dir = path.posix.dirname(name); dir !== "."; dir = path.posix.dirname(dir)) {
        if (!entries.has(dir))
          entries.set(dir, { name: dir, kind: "dir", source: "", link: "", size: 0, executable: false });
      }
      entries.set(name, entry);
    }
    if (info.isDirectory()) await visitChildren(abs);
  }

  async function visitChildren(abs: string): Promise<void> {
    for (const child of await readdir(abs, { encoding: "buffer" })) {
      if (!isUtf8(child)) throw new SandboxError("build context filename is not UTF-8");
      await visit(path.join(abs, child.toString()));
    }
  }
}

function escapesContext(name: string): boolean {
  const cleaned = cleanPath(name);
  return cleaned === ".." || cleaned.startsWith("../");
}

/** Lexical path cleaning with Go path.Clean semantics: no trailing slash, "" becomes ".". */
function cleanPath(p: string): string {
  const normalized = path.posix.normalize(p);
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

async function readIgnoreFile(file: string): Promise<string[]> {
  try {
    return (await readFile(file, "utf8")).split(/\r?\n/);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

interface IgnoreRule {
  pattern: RegExp;
  negate: boolean;
}

/** @internal */
export interface IgnoreMatcher {
  readonly hasNegations: boolean;
  excludes(name: string): boolean;
}

/**
 * @internal Compiles .dockerignore rules: `#` comments, `*`, `?`, `**`, character classes and `!` exceptions, where the
 * last matching rule wins and a rule matching a directory covers everything below it.
 */
export function newIgnoreMatcher(lines: string[]): IgnoreMatcher {
  const rules: IgnoreRule[] = [];
  for (const line of lines) {
    let rule = line.trim();
    if (rule === "" || rule.startsWith("#")) continue;
    const negate = rule.startsWith("!");
    if (negate) rule = rule.slice(1).trim();
    if (rule === "") continue;
    rule = cleanPath(rule.split(path.sep).join("/"));
    if (rule.length > 1 && rule.startsWith("/")) rule = rule.slice(1);
    let pattern: RegExp;
    try {
      pattern = new RegExp(ignorePatternRegexp(rule), "u");
    } catch (err) {
      throw new SandboxError(
        `invalid ignore rule ${JSON.stringify(line)}: ${err instanceof Error ? err.message : err}`,
      );
    }
    rules.push({ pattern, negate });
  }
  const hasNegations = rules.some((rule) => rule.negate);
  return {
    hasNegations,
    excludes(name: string): boolean {
      // Inherit only rules that took effect while walking the parent directories.
      const matched = new Array<boolean>(rules.length).fill(false);
      let excluded = false;
      let prefix = "";
      for (const part of name.split("/")) {
        prefix = prefix ? `${prefix}/${part}` : part;
        excluded = false;
        for (const [i, rule] of rules.entries()) {
          if (matched[i] || (rule.negate === excluded && rule.pattern.test(prefix))) {
            matched[i] = true;
            excluded = !rule.negate;
          }
        }
      }
      return excluded;
    },
  };
}

function ignorePatternRegexp(rule: string): string {
  let out = "^";
  let inClass = false;
  for (let i = 0; i < rule.length; i++) {
    const ch = rule[i]!;
    if (inClass) {
      if (ch === "]") inClass = false;
      if (ch === "\\" && i + 1 < rule.length) {
        out += quoteMeta(rule[++i]!);
        continue;
      }
      out += ch;
    } else if (ch === "[") {
      inClass = true;
      out += ch;
    } else if (ch === "*" && rule[i + 1] === "*") {
      i++;
      if (rule[i + 1] === "/") i++;
      out += i + 1 >= rule.length ? ".*" : "(.*/)?";
    } else if (ch === "*") {
      out += "[^/]*";
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch === "\\" && i + 1 < rule.length) {
      out += quoteMeta(rule[++i]!);
    } else {
      out += quoteMeta(ch);
    }
  }
  return `${out}$`;
}

function quoteMeta(ch: string): string {
  return /[\\.+*?()|[\]{}^$]/.test(ch) ? `\\${ch}` : ch;
}
