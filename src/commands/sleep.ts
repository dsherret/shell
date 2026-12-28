import type { CommandContext } from "../commandHandler.ts";
import type { Signal } from "../signal.ts";
import { errorToString } from "../common.ts";
import { type ExecuteResult, getAbortedResult } from "../result.ts";

// setTimeout uses a 32-bit signed int internally, so larger values overflow
// and fire immediately (~1ms) in Node and Deno
const MAX_TIMEOUT_MS = 0x7fffffff;

export async function sleepCommand(context: CommandContext): Promise<ExecuteResult> {
  try {
    const ms = parseArgs(context.args);
    if (context.signal.aborted) {
      return getAbortedResult();
    }
    await new Promise<void>((resolve) => {
      let remaining = ms;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      context.signal.addListener(signalListener);

      function scheduleNext() {
        const step = Math.min(remaining, MAX_TIMEOUT_MS);
        remaining -= step;
        timeoutId = setTimeout(() => {
          if (remaining > 0 && !context.signal.aborted) {
            scheduleNext();
          } else {
            finish();
          }
        }, step);
      }

      function signalListener(_signal: Signal) {
        // finish if it was a signal that caused an abort, otherwise ignore
        if (context.signal.aborted) {
          finish();
        }
      }

      function finish() {
        if (timeoutId != null) {
          clearTimeout(timeoutId);
          timeoutId = undefined;
        }
        context.signal.removeListener(signalListener);
        resolve();
      }

      scheduleNext();
    });
    if (context.signal.aborted) {
      return getAbortedResult();
    }
    return { code: 0 };
  } catch (err) {
    return context.error(`sleep: ${errorToString(err)}`);
  }
}

export function parseArgs(args: string[]): number {
  // time to sleep is the sum of all the arguments
  let totalTimeMs = 0;
  if (args.length === 0) {
    throw new Error("missing operand");
  }
  for (const arg of args) {
    if (arg.startsWith("-")) {
      throw new Error(`unsupported: ${arg}`);
    }

    const match = /^(\d+\.?\d*|\.\d+)([smhd])?$/.exec(arg);
    if (match == null) {
      throw new Error(`error parsing argument '${arg}' to number.`);
    }
    const value = Number(match[1]);
    const unitMultiplier = match[2] === "m" ? 60 : match[2] === "h" ? 3600 : match[2] === "d" ? 86400 : 1;
    totalTimeMs += value * unitMultiplier * 1000;
    if (!Number.isFinite(totalTimeMs)) {
      throw new Error(`error parsing argument '${arg}' to number.`);
    }
  }
  return totalTimeMs;
}
