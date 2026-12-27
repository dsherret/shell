import * as fs from "node:fs";
import { getAbortedSignal } from "../command.ts";
import type { CommandContext, CommandHandler, CommandPipeReader, CommandPipeWriter } from "../commandHandler.ts";
import { errorToString } from "../common.ts";
import {
  pipeReadableToWriterSync,
  pipeReaderToWritable,
  type ShellPipeReaderKind,
  type ShellPipeWriterKind,
} from "../pipes.ts";
import type { ExecuteResult } from "../result.ts";
import type { Signal } from "../signal.ts";
import { spawnCommand, type SpawnedChildProcess } from "../spawn.ts";

const neverAbortedSignal = new AbortController().signal;

/** Options for {@link createExecutableCommand}. */
export interface CreateExecutableCommandOptions {
  /** Arguments to prepend to the arguments provided when invoking the command. */
  args?: string[];
}

/**
 * Creates a new command that runs the executable at the specified path.
 * @param resolvedPath A fully resolved path.
 * @param options Additional options for the command.
 * @returns Command handler that can be registered in a `CommandBuilder`.
 */
export function createExecutableCommand(
  resolvedPath: string,
  options?: CreateExecutableCommandOptions,
): CommandHandler {
  const prependArgs = options?.args;
  return async function executeCommandAtPath(
    context: CommandContext,
  ): Promise<ExecuteResult> {
    const pipeStringVals = {
      stdin: getStdioStringValue(context.stdin),
      stdout: getStdioStringValue(context.stdout.kind),
      stderr: getStdioStringValue(context.stderr.kind),
    };
    let p: SpawnedChildProcess;
    const cwd = context.cwd;
    const args = prependArgs != null && prependArgs.length > 0 ? [...prependArgs, ...context.args] : context.args;
    try {
      p = spawnCommand(resolvedPath, {
        args,
        cwd,
        env: context.env,
        ...pipeStringVals,
      });
    } catch (err) {
      throw checkMapCwdNotExistsError(cwd, err);
    }
    const processRegistration = p.pid != null ? context.registerProcess({ pid: p.pid, path: resolvedPath }) : undefined;
    if (processRegistration != null) {
      // unregister at actual process exit so the tracker reflects the OS
      // process lifetime rather than when this handler finishes draining
      // the output streams (the finally below is only a backstop)
      p.waitExitCode()
        .catch(() => {})
        .finally(() => processRegistration[Symbol.dispose]());
    }
    const listener = (signal: Signal) => p.kill(signal);
    context.signal.addListener(listener);
    // the listener only receives future kills, so a signal that was already
    // aborted by the time the process started would otherwise be missed and
    // leave the process running. replay its original signal rather than
    // defaulting to SIGTERM so the process sees the actual signal
    if (context.signal.aborted) {
      p.kill(getAbortedSignal(context.signal));
    }
    const completeController = new AbortController();
    const completeSignal = completeController.signal;
    let stdinError: unknown | undefined;
    const stdinPromise = writeStdin(context.stdin, p, completeSignal)
      .catch(async (err) => {
        // don't surface anything because it's already been aborted
        if (completeSignal.aborted) {
          return;
        }

        const maybePromise = context.stderr.writeLine(`stdin pipe broken. ${errorToString(err)}`);
        if (maybePromise != null) {
          await maybePromise;
        }
        stdinError = err;
        // kill the sub process
        try {
          p.kill("SIGKILL");
        } catch (err) {
          const code = (err as any)?.code;
          if (code !== "EACCES" && code !== "EPERM" && code !== "ENOENT") {
            throw err;
          }
        }
      });
    try {
      // don't abort stdout and stderr reads... ensure all of stdout/stderr is
      // read in case the process exits before this finishes
      const readStdoutTask = pipeStringVals.stdout === "piped"
        ? readStdOutOrErr(p.stdout(), context.stdout)
        : Promise.resolve();
      const readStderrTask = pipeStringVals.stderr === "piped"
        ? readStdOutOrErr(p.stderr(), context.stderr)
        : Promise.resolve();
      const waitExitTask = p.waitExitCode()
        .catch((err) => Promise.reject(checkMapCwdNotExistsError(cwd, err)));
      let exitCode: number;
      try {
        [exitCode] = await Promise.all([
          waitExitTask,
          readStdoutTask,
          readStderrTask,
        ]);
      } catch (err) {
        // if a pipe writer rejects (e.g. EPIPE or a broken WritableStream)
        // while the child is still running, kill and reap it before exiting so
        // it doesn't stay orphaned or unregister prematurely from ProcessTracker
        try {
          p.kill("SIGKILL");
        } catch {
          // ignore if already exited
        }
        await Promise.allSettled([waitExitTask, readStdoutTask, readStderrTask]);
        throw err;
      }
      if (stdinError != null) {
        return {
          code: 1,
          kind: "exit",
        };
      } else {
        return { code: exitCode };
      }
    } finally {
      processRegistration?.[Symbol.dispose]();
      completeController.abort();
      context.signal.removeListener(listener);

      // ensure this is done before exiting... it will never throw
      await stdinPromise;
    }
  };
}

async function writeStdin(stdin: CommandPipeReader, p: SpawnedChildProcess, signal: AbortSignal) {
  if (typeof stdin === "string") {
    return;
  }
  const processStdin = p.stdin();
  await pipeReaderToWritable(stdin, processStdin, signal);
  try {
    await processStdin.close();
  } catch {
    // ignore
  }
}

async function readStdOutOrErr(readable: ReadableStream<Uint8Array>, writer: CommandPipeWriter) {
  if (typeof writer === "string") {
    return;
  }
  // don't abort... ensure all of stdout/stderr is read in case the process
  // exits before this finishes
  await pipeReadableToWriterSync(readable, writer, neverAbortedSignal);
}

function getStdioStringValue(value: ShellPipeReaderKind | ShellPipeWriterKind) {
  if (value === "inheritPiped") {
    return "piped";
  } else if (value === "inherit" || value === "null" || value === "piped") {
    return value;
  } else {
    return "piped";
  }
}

function checkMapCwdNotExistsError(cwd: string, err: unknown) {
  if ((err as any).code === "ENOENT" && !fs.existsSync(cwd)) {
    throw new Error(`Failed to launch command because the cwd does not exist (${cwd}).`, {
      cause: err,
    });
  } else {
    throw err;
  }
}
