import * as fs from "node:fs";
import type { CommandContext } from "../commandHandler.ts";
import { errorToString, resolvePath } from "../common.ts";
import { open } from "../fsFile.ts";
import { bailUnsupported, parseArgKinds } from "./args.ts";

export async function touchCommand(context: CommandContext) {
  try {
    await executeTouch(context.args, context.cwd);
    return { code: 0 };
  } catch (err) {
    return context.error(`touch: ${errorToString(err)}`);
  }
}

async function executeTouch(args: string[], cwd: string) {
  const flags = parseArgs(args);
  const now = new Date();
  for (const filePath of flags.paths) {
    if (filePath.length === 0) {
      throw new Error("cannot touch '': no such file or directory");
    }
    const resolved = resolvePath(cwd, filePath);
    try {
      await fs.promises.utimes(resolved, now, now);
    } catch (err: any) {
      if (err?.code !== "ENOENT") {
        throw err;
      }
      // create without truncating so concurrent writers are preserved
      using _f = await open(resolved, { write: true, create: true });
    }
  }
}

interface TouchFlags {
  paths: string[];
}

export function parseArgs(args: string[]): TouchFlags {
  const paths = [];
  for (const arg of parseArgKinds(args)) {
    if (arg.kind === "Arg") paths.push(arg.arg);
    else bailUnsupported(arg);
  }

  if (paths.length === 0) throw Error("missing file operand");
  return { paths };
}
