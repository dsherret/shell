import { assert, assertEquals, assertThrows } from "@std/assert";
import { KillController } from "../command.ts";
import type { CommandContext } from "../commandHandler.ts";
import { NullPipeWriter, ShellPipeWriter } from "../pipes.ts";
import { parseArgs, sleepCommand } from "./sleep.ts";

Deno.test("sleep parseArgs sums values, supports s/m/h/d suffixes, and rejects invalid/overflowing inputs", () => {
  assertEquals(parseArgs(["1"]), 1000);
  assertEquals(parseArgs(["0.5", "1.5s"]), 2000);
  assertEquals(parseArgs([".25"]), 250);
  assertEquals(parseArgs(["2m"]), 120_000);
  assertEquals(parseArgs(["1h", "30m", "5s"]), 5_405_000);
  assertEquals(parseArgs(["1d"]), 86_400_000);

  assertThrows(() => parseArgs([]), Error, "missing operand");
  assertThrows(() => parseArgs(["1abc"]), Error, "error parsing argument");
  assertThrows(() => parseArgs(["Infinity"]), Error, "error parsing argument");
  assertThrows(() => parseArgs(["1" + "0".repeat(308)]), Error, "error parsing argument");
  assertThrows(() => parseArgs(["1" + "0".repeat(305) + "d"]), Error, "error parsing argument");
});

Deno.test("sleepCommand returns 124 immediately on already-aborted signal and handles >32-bit durations", async () => {
  function makeContext(args: string[], signal: KillController["signal"]): CommandContext {
    const nullWriter = new ShellPipeWriter("null", new NullPipeWriter());
    return {
      args,
      cwd: process.cwd(),
      env: {},
      stdin: "null",
      stdout: nullWriter,
      stderr: nullWriter,
      signal,
      error: (codeOrMsg: number | string, maybeMsg?: string) => ({
        code: typeof codeOrMsg === "number" ? codeOrMsg : 1,
        message: maybeMsg ?? String(codeOrMsg),
      }),
      registerProcess: () => ({ [Symbol.dispose]() {} }),
    } as unknown as CommandContext;
  }

  // already-aborted signal short-circuits inside sleepCommand directly
  const abortedController = new KillController();
  abortedController.kill("SIGTERM");
  const start = performance.now();
  const res1 = await sleepCommand(makeContext(["60"], abortedController.signal));
  assertEquals(res1.code, 124);
  assert(performance.now() - start < 500);

  // >24.85d exceeds 32-bit setTimeout limit; must stay asleep rather than firing in 1ms
  const longController = new KillController();
  let resolvedEarly = false;
  const longPromise = sleepCommand(makeContext(["30d"], longController.signal)).then((r) => {
    resolvedEarly = true;
    return r;
  });
  await new Promise((r) => setTimeout(r, 30));
  assertEquals(resolvedEarly, false);
  longController.kill("SIGTERM");
  const res2 = await longPromise;
  assertEquals(res2.code, 124);
});
