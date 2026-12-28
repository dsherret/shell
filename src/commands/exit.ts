import type { CommandContext } from "../commandHandler.ts";
import { errorToString } from "../common.ts";
import type { ExecuteResult } from "../result.ts";

export function exitCommand(context: CommandContext): ExecuteResult | Promise<ExecuteResult> {
  try {
    const code = parseArgs(context.args);
    return {
      kind: "exit",
      code,
    };
  } catch (err) {
    return context.error(2, `exit: ${errorToString(err)}`);
  }
}

function parseArgs(args: string[]) {
  // no explicit code defaults to 1
  if (args.length === 0) return 1;
  if (args.length > 1) throw new Error("too many arguments");
  const trimmed = args[0].trim();
  if (!/^[+-]?\d+$/.test(trimmed)) {
    throw new Error("numeric argument required.");
  }
  const mod = Number(BigInt(trimmed) % 256n);
  return (mod + 256) % 256;
}
