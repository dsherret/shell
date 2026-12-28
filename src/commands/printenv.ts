import type { CommandContext } from "../commandHandler.ts";
import { errorToString, isWindows } from "../common.ts";
import type { ExecuteResult } from "../result.ts";

export function printEnvCommand(context: CommandContext): ExecuteResult | Promise<ExecuteResult> {
  try {
    const { result, code } = executePrintEnv(context.env, context.args);
    const maybePromise = context.stdout.writeLine(result);
    if (maybePromise instanceof Promise) {
      return maybePromise.then(() => ({ code })).catch((err) => handleError(context, err));
    } else {
      return { code };
    }
  } catch (err) {
    return handleError(context, err);
  }
}

function handleError(context: CommandContext, err: any): ExecuteResult | Promise<ExecuteResult> {
  return context.error(`printenv: ${errorToString(err)}`);
}

/**
 * follows printenv on linux:
 * - if arguments are provided, return a string containing a list of all env variables as `repeat(KEY=VALUE\n)`
 * - if no arguments are provided, return a string containing a list of the values of the provided env vars as `repeat(VALUE\n)`
 */
function executePrintEnv(env: Record<string, string>, args: string[]): { result: string; code: number } {
  if (args.length === 0) {
    const result = Object.entries(env)
      // on windows, env vars are case insensitive
      .map(([key, val]) => `${isWindows ? key.toUpperCase() : key}=${val}`)
      .join("\n");
    return { result, code: 0 };
  }
  let lookup: Record<string, string> = env;
  if (isWindows) {
    // handle mixed-case keys (e.g. from RealEnv under exportEnv())
    lookup = Object.create(null);
    for (const [key, val] of Object.entries(env)) {
      lookup[key.toUpperCase()] = val;
    }
  }
  const values: string[] = [];
  let code = 0;
  for (const arg of args) {
    const key = isWindows ? arg.toUpperCase() : arg;
    if (Object.hasOwn(lookup, key)) {
      values.push(lookup[key]);
    } else {
      code = 1;
    }
  }
  return { result: values.join("\n"), code };
}
