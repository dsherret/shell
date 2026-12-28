import type { CommandContext } from "../commandHandler.ts";
import { errorToString, resolvePath, safeLstat, safeStat } from "../common.ts";
import type { ExecuteResult } from "../result.ts";

export async function testCommand(context: CommandContext): Promise<ExecuteResult> {
  try {
    const [testFlag, testPath] = parseArgs(context.cwd, context.args);
    let result: boolean;
    switch (testFlag) {
      case "-f":
        result = (await safeStat(testPath))?.isFile() ?? false;
        break;

      case "-d":
        result = (await safeStat(testPath))?.isDirectory() ?? false;
        break;

      case "-e":
        result = (await safeStat(testPath)) != null;
        break;

      case "-s":
        result = ((await safeStat(testPath))?.size ?? 0) > 0;
        break;

      case "-L":
        result = (await safeLstat(testPath))?.isSymbolicLink() ?? false;
        break;

      default:
        throw new Error("unsupported test type");
    }
    return { code: result ? 0 : 1 };
  } catch (err) {
    // bash test returns 2 on error, e.g. -bash: test: -8: unary operator expected
    return context.error(2, `test: ${errorToString(err)}`);
  }
}

function parseArgs(cwd: string, args: string[]) {
  if (args.length !== 2) {
    throw new Error("expected 2 arguments");
  }

  if (args[0] == null || !args[0].startsWith("-")) {
    throw new Error("missing test type flag");
  }

  return [args[0], resolvePath(cwd, args[1])];
}
