import { create } from "@bufbuild/protobuf";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import { InvalidArgumentError } from "../src/errors.js";
import {
  RunResponseSchema,
  SandboxSessionSchema,
  SessionState,
} from "../src/internal/proto/tenki/sandbox/v1/sandbox_pb.js";
import type { Output } from "../src/options.js";
import * as processModule from "../src/process.js";
import { Session } from "../src/session.js";
import { parityVectors } from "./parity-vectors.js";

vi.mock("../src/process.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/process.js")>();
  return { ...actual, run: vi.fn(actual.run) };
});

type Frame = { stderr?: boolean; data: ArrayLike<number> };

function makeSession(frames: Frame[]) {
  const progress = { drained: false };
  const session = new Session(
    {} as never,
    create(SandboxSessionSchema, { id: "test-session", state: SessionState.RUNNING }),
    "tk_test",
    "wss://gateway.test",
  );
  (session as any).dataPlaneClient = {
    run: vi.fn(() =>
      (async function* () {
        yield { frame: create(RunResponseSchema, { payload: { case: "started", value: { pid: 42n } } }) };
        for (const frame of frames) {
          yield {
            frame: create(RunResponseSchema, {
              payload: { case: frame.stderr ? "stderr" : "stdout", value: new Uint8Array(frame.data) },
            }),
          };
        }
        progress.drained = true;
        yield {
          frame: create(RunResponseSchema, {
            payload: { case: "exit", value: { exitCode: 0, durationMs: 1n, reason: "exit" } },
          }),
        };
      })(),
    ),
  };
  return { session, progress };
}

function chunks(outputs: Output[], isStderr: boolean): number[][] {
  return outputs.filter((output) => output.isStderr === isStderr).map((output) => Array.from(output.data));
}

describe("exec maxOutputBytes", () => {
  afterEach(() => {
    vi.mocked(processModule.run).mockClear();
  });

  it("keeps the first maxOutputBytes of each stream and flags truncation", async () => {
    const { session } = makeSession([
      { data: [1, 2, 3] },
      { stderr: true, data: [7, 8] },
      { data: [4, 5, 6] },
      { stderr: true, data: [9] },
    ]);
    const seen: Output[] = [];

    const result = await session.exec("cmd", { maxOutputBytes: 4, onOutput: (output) => seen.push(output) });

    expect(Array.from(result.stdout)).toEqual([1, 2, 3, 4]);
    expect(Array.from(result.stderr)).toEqual([7, 8, 9]);
    expect(result.stdoutTruncated).toBe(true);
    expect(result.stderrTruncated).toBe(false);
    expect(chunks(result.outputs, false)).toEqual([[1, 2, 3], [4]]);
    expect(chunks(result.outputs, true)).toEqual([[7, 8], [9]]);
    expect(chunks(seen, false)).toEqual([
      [1, 2, 3],
      [4, 5, 6],
    ]);
    expect(chunks(seen, true)).toEqual([[7, 8], [9]]);
  });

  it("drops whole chunks past the limit and does not flag an exact fit", async () => {
    const { session } = makeSession([
      { data: [1, 2] },
      { data: [3, 4] },
      { data: [5] },
      { stderr: true, data: [7, 8] },
    ]);

    const result = await session.exec("cmd", { maxOutputBytes: 2 });

    expect(Array.from(result.stdout)).toEqual([1, 2]);
    expect(result.stdoutTruncated).toBe(true);
    expect(chunks(result.outputs, false)).toEqual([[1, 2]]);
    expect(Array.from(result.stderr)).toEqual([7, 8]);
    expect(result.stderrTruncated).toBe(false);
  });

  it.each([undefined, 0])("keeps all output when maxOutputBytes is %s", async (maxOutputBytes) => {
    const { session } = makeSession([{ data: [1, 2, 3] }, { stderr: true, data: [4, 5] }]);

    const result = await session.exec("cmd", { maxOutputBytes });

    expect(Array.from(result.stdout)).toEqual([1, 2, 3]);
    expect(Array.from(result.stderr)).toEqual([4, 5]);
    expect(result.stdoutTruncated).toBe(false);
    expect(result.stderrTruncated).toBe(false);
    expect(processModule.run).toHaveBeenCalledWith(session, ["cmd"], expect.objectContaining({ streamOnly: false }));
  });

  it("does not let the run retain output a capped exec drops", async () => {
    const { session } = makeSession([{ data: [1, 2, 3] }]);

    await session.exec("cmd", { maxOutputBytes: 1 });

    expect(processModule.run).toHaveBeenCalledWith(session, ["cmd"], expect.objectContaining({ streamOnly: true }));
  });

  it.each([-1, 1.5, Number.NaN])("rejects maxOutputBytes %s before the command runs", async (maxOutputBytes) => {
    const { session } = makeSession([]);

    await expect(session.exec("cmd", { maxOutputBytes })).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(processModule.run).not.toHaveBeenCalled();
    expect((session as any).dataPlaneClient.run).not.toHaveBeenCalled();
  });

  it("drains output far past the stream buffer without stalling the command", async () => {
    const chunk = new Uint8Array(16 * 1024).fill(1);
    const { session, progress } = makeSession(Array.from({ length: 32 }, () => ({ data: chunk })));

    const result = await session.exec("cmd", { maxOutputBytes: 10 });

    expect(progress.drained).toBe(true);
    expect(result.stdout.byteLength).toBe(10);
    expect(result.stdoutTruncated).toBe(true);
    expect(result.outputs).toHaveLength(1);
  });

  it("keeps draining a capped run after onOutput throws", async () => {
    const chunk = new Uint8Array(16 * 1024);
    const { session, progress } = makeSession(Array.from({ length: 32 }, () => ({ data: chunk })));

    await expect(
      session.exec("cmd", {
        maxOutputBytes: 10,
        onOutput: () => {
          throw new Error("callback failed");
        },
      }),
    ).rejects.toThrow("callback failed");
    await vi.waitFor(() => expect(progress.drained).toBe(true));
  });
});

describe("stream maxOutputBytes", () => {
  afterEach(() => {
    vi.mocked(processModule.run).mockClear();
  });

  it.each([
    {
      name: "streams every chunk past the cap and caps the result",
      maxOutputBytes: 4,
      stdout: [1, 2, 3, 4],
      stderr: [7, 8, 9],
      stdoutTruncated: true,
    },
    {
      name: "keeps all output under the cap",
      maxOutputBytes: 10,
      stdout: [1, 2, 3, 4, 5, 6],
      stderr: [7, 8, 9],
      stdoutTruncated: false,
    },
    {
      name: "keeps all output without a cap",
      maxOutputBytes: undefined,
      stdout: [1, 2, 3, 4, 5, 6],
      stderr: [7, 8, 9],
      stdoutTruncated: false,
    },
  ])("$name", async ({ maxOutputBytes, stdout, stderr, stdoutTruncated }) => {
    const { session } = makeSession([
      { data: [1, 2, 3] },
      { stderr: true, data: [7, 8] },
      { data: [4, 5, 6] },
      { stderr: true, data: [9] },
    ]);

    const stream = await session.stream("cmd", { maxOutputBytes });
    const seen: Output[] = [];
    for (let output = await stream.next(); output; output = await stream.next()) seen.push(output);
    const result = await stream.wait();

    expect(chunks(seen, false)).toEqual([
      [1, 2, 3],
      [4, 5, 6],
    ]);
    expect(chunks(seen, true)).toEqual([[7, 8], [9]]);
    expect(Array.from(result.stdout)).toEqual(stdout);
    expect(Array.from(result.stderr)).toEqual(stderr);
    expect(result.stdoutTruncated).toBe(stdoutTruncated);
    expect(result.stderrTruncated).toBe(false);
    expect(processModule.run).toHaveBeenCalledWith(session, ["cmd"], expect.objectContaining({ streamOnly: true }));
  });

  it.each([-1, 1.5, Number.NaN])("rejects maxOutputBytes %s before the command runs", async (maxOutputBytes) => {
    const { session } = makeSession([]);

    await expect(session.stream("cmd", { maxOutputBytes })).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(processModule.run).not.toHaveBeenCalled();
  });
});

it.each(parityVectors.output)("retains $kept bytes at cap $limit", async ({ text, limit, kept }) => {
  const data = Buffer.from(text);
  const { session } = makeSession([{ data }]);
  const result = await session.exec("cmd", { maxOutputBytes: limit });
  expect([...result.stdout]).toEqual([...data.subarray(0, kept)]);
  expect(result.stdoutTruncated).toBe(kept < data.length);
});
it("streams every UTF-8 byte and retains exactly the capped prefix across splits", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.string({ unit: "grapheme" }),
      fc.nat(100),
      fc.integer({ min: 1, max: 7 }),
      async (text, limit, width) => {
        const data = Buffer.from(text);
        const frames: Frame[] = [];
        for (let i = 0; i < data.length; i += width) frames.push({ data: data.subarray(i, i + width) });
        const { session } = makeSession(frames);
        const seen: Output[] = [];
        const result = await session.exec("cmd", { maxOutputBytes: limit, onOutput: (o) => seen.push(o) });
        expect(chunks(seen, false).flat()).toEqual([...data]);
        expect([...result.stdout]).toEqual([...data.subarray(0, limit || data.length)]);
        expect(result.stdoutTruncated).toBe(limit > 0 && limit < data.length);
      },
    ),
  );
});
