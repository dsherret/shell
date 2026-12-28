import * as fs from "node:fs";
import * as nodePath from "node:path";
import type { CommandContext } from "../commandHandler.ts";
import { errorToString, resolvePath } from "../common.ts";
import type { ExecuteResult } from "../result.ts";
import { type ArgKind, parseArgKinds } from "./args.ts";

export async function rmCommand(
  context: CommandContext,
): Promise<ExecuteResult> {
  try {
    await executeRemove(context.cwd, context.args);
    return { code: 0 };
  } catch (err) {
    return context.error(`rm: ${errorToString(err)}`);
  }
}

interface RmFlags {
  force: boolean;
  recursive: boolean;
  dir: boolean;
  paths: string[];
}

async function executeRemove(cwd: string, args: string[]) {
  const flags = parseArgs(args);
  // validate and resolve every target upfront so an invalid path later in the
  // argument list doesn't leave earlier deletions half-applied
  const resolvedPaths: string[] = [];
  for (const specifiedPath of flags.paths) {
    if (specifiedPath.length === 0) {
      throw new Error("Bug in dax. Specified path should have not been empty.");
    }
    const resolved = resolvePath(cwd, specifiedPath);
    if (nodePath.parse(resolved).root === resolved) {
      // refuse filesystem roots (POSIX `/` and Windows drive/UNC roots)
      throw new Error("Cannot delete root directory. Maybe bug in dax? Please report this.");
    }
    resolvedPaths.push(resolved);
  }
  await Promise.all(resolvedPaths.map((resolved) =>
    removePath(resolved, flags.recursive).catch((err) => {
      if (flags.force && (err as any)?.code === "ENOENT") {
        return Promise.resolve();
      } else {
        return Promise.reject(err);
      }
    })
  ));
}

async function removePath(filePath: string, recursive: boolean): Promise<void> {
  if (recursive) {
    await fs.promises.rm(filePath, { recursive: true });
    return;
  }
  // allow removing files or empty directories — fs.rm refuses directories
  // without `recursive: true`, so fall back to rmdir on EISDIR rather than
  // stat-then-act, which would be racy.
  try {
    await fs.promises.rm(filePath);
  } catch (err: any) {
    if (err?.code !== "EISDIR" && err?.code !== "ERR_FS_EISDIR") {
      throw err;
    }
    await fs.promises.rmdir(filePath);
  }
}

export function parseArgs(args: string[]) {
  const result: RmFlags = {
    recursive: false,
    force: false,
    dir: false,
    paths: [],
  };

  for (const arg of parseArgKinds(args)) {
    if (
      (arg.arg === "recursive" && arg.kind === "LongFlag")
      || (arg.arg === "r" && arg.kind == "ShortFlag")
      || (arg.arg === "R" && arg.kind === "ShortFlag")
    ) {
      result.recursive = true;
    } else if (
      (arg.arg == "dir" && arg.kind === "LongFlag")
      || (arg.arg == "d" && arg.kind === "ShortFlag")
    ) {
      result.dir = true;
    } else if (
      (arg.arg == "force" && arg.kind === "LongFlag")
      || (arg.arg == "f" && arg.kind === "ShortFlag")
    ) {
      result.force = true;
    } else {
      if (arg.kind !== "Arg") bailUnsupported(arg);
      result.paths.push(arg.arg);
    }
  }
  if (result.paths.length === 0) {
    throw Error("missing operand");
  }
  return result;
}

function bailUnsupported(arg: ArgKind): never {
  switch (arg.kind) {
    case "Arg":
      throw Error(`unsupported argument: ${arg.arg}`);
    case "ShortFlag":
      throw Error(`unsupported flag: -${arg.arg}`);
    case "LongFlag":
      throw Error(`unsupported flag: --${arg.arg}`);
  }
}
