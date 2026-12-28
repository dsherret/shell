import * as fs from "node:fs";
import * as path from "node:path";
import type { CommandContext } from "../commandHandler.ts";
import { errorToString, resolvePath, safeLstat, safeStat } from "../common.ts";
import type { ExecuteResult } from "../result.ts";
import { bailUnsupported, parseArgKinds } from "./args.ts";

export async function cpCommand(
  context: CommandContext,
): Promise<ExecuteResult> {
  try {
    await executeCp(context.cwd, context.args);
    return { code: 0 };
  } catch (err) {
    return context.error(`cp: ${errorToString(err)}`);
  }
}

interface PathWithSpecified {
  path: string;
  specified: string;
}

interface CopyFlags {
  recursive: boolean;
  operations: { from: PathWithSpecified; to: PathWithSpecified }[];
}

async function executeCp(cwd: string, args: string[]) {
  const flags = await parseCpArgs(cwd, args);
  for (const { from, to } of flags.operations) {
    await doCopyOperation(flags, from, to);
  }
}

export async function parseCpArgs(cwd: string, args: string[]): Promise<CopyFlags> {
  const paths = [];
  let recursive = false;
  for (const arg of parseArgKinds(args)) {
    if (arg.kind === "Arg") paths.push(arg.arg);
    else if (
      (arg.arg === "recursive" && arg.kind === "LongFlag")
      || (arg.arg === "r" && arg.kind == "ShortFlag")
      || (arg.arg === "R" && arg.kind === "ShortFlag")
    ) {
      recursive = true;
    } else bailUnsupported(arg);
  }
  if (paths.length === 0) throw Error("missing file operand");
  else if (paths.length === 1) throw Error(`missing destination file operand after '${paths[0]}'`);

  for (const from of paths.slice(0, -1)) {
    const basename = path.basename(from);
    // a trailing `..` would resolve the target to the destination's
    // parent directory, so refuse it like the guard in mv
    if (basename === "..") {
      throw Error(`cannot copy '${from}': refusing to copy '..'`);
    } else if (basename === "") {
      // an empty final component means the source is the root (ex. `/`),
      // which has no name to place inside the destination
      throw Error(`cannot copy '${from}': the source has no final path component`);
    }
  }
  return { recursive, operations: await getCopyAndMoveOperations(cwd, paths) };
}

async function doCopyOperation(
  flags: CopyFlags,
  from: PathWithSpecified,
  to: PathWithSpecified,
) {
  if (from.path === to.path) {
    // copying to the same path truncates the source's files
    throw Error(`'${from.specified}' and '${to.specified}' are the same file`);
  }
  // These are racy with the file system, but that's ok.
  // They only exists to give better error messages.
  const fromLstat = await safeLstat(from.path);
  const fromStat = fromLstat?.isSymbolicLink() ? await safeStat(from.path) : fromLstat;
  if (fromStat?.isDirectory()) {
    if (flags.recursive) {
      const toLstat = await safeLstat(to.path);
      const toStat = toLstat?.isSymbolicLink() ? await safeStat(to.path) : toLstat;
      if (toStat?.isFile()) {
        throw Error("destination was a file");
      } else if (toLstat?.isSymbolicLink() && !toStat?.isDirectory()) {
        throw Error("no support for copying to symlinks");
      } else {
        // canonicalize both ends symmetrically so macOS `/var` -> `/private/var`
        // and symlinked ancestors cannot bypass same-file or copy-into-self checks
        const copySource = await fs.promises.realpath(from.path);
        const copyDest = await canonicalizePath(to.path);
        if (copySource === copyDest) {
          throw Error(`'${from.specified}' and '${to.specified}' are the same file`);
        }
        const rel = path.relative(copySource, copyDest);
        if (rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
          throw Error(`cannot copy a directory, '${from.specified}', into itself, '${to.specified}'`);
        }
        // verbatimSymlinks matches GNU cp -r, which preserves a symlink's
        // target as written instead of resolving relative targets to
        // absolute paths pointing back into the source directory
        await fs.promises.cp(copySource, copyDest, { recursive: true, verbatimSymlinks: true });
      }
    } else {
      throw Error("source was a directory; maybe specify -r");
    }
  } else {
    if (fromStat != null && (await safeStat(to.path)) != null) {
      const realFrom = await fs.promises.realpath(from.path);
      const realTo = await fs.promises.realpath(to.path);
      if (realFrom === realTo) {
        throw Error(`'${from.specified}' and '${to.specified}' are the same file`);
      }
    }
    await fs.promises.copyFile(from.path, to.path);
  }
}

export async function mvCommand(
  context: CommandContext,
): Promise<ExecuteResult> {
  try {
    await executeMove(context.cwd, context.args);
    return { code: 0 };
  } catch (err) {
    return context.error(`mv: ${errorToString(err)}`);
  }
}

interface MoveFlags {
  operations: { from: PathWithSpecified; to: PathWithSpecified }[];
}

async function executeMove(cwd: string, args: string[]) {
  const flags = await parseMvArgs(cwd, args);
  for (const { from, to } of flags.operations) {
    await movePath(from.path, to.path);
  }
}

/** Moves `fromPath` to `toPath`, falling back to staged copy + atomic rename +
 * remove when the OS returns `EXDEV` for cross-device moves.
 * @internal */
export async function movePath(
  fromPath: string,
  toPath: string,
  fsOps: {
    rename?: (oldPath: string, newPath: string) => Promise<void>;
    symlink?: (target: string, linkPath: string) => Promise<void>;
  } = {},
): Promise<void> {
  const rename = fsOps.rename ?? fs.promises.rename;
  const symlink = fsOps.symlink ?? fs.promises.symlink;
  try {
    await rename(fromPath, toPath);
  } catch (err: any) {
    if (err?.code !== "EXDEV") {
      throw err;
    }
    // cross-device rename isn't supported by the OS; stage onto the destination
    // filesystem and atomically rename into place before removing the source
    const fromLstat = await fs.promises.lstat(fromPath);
    const toLstat = await safeLstat(toPath);
    const tempPath = path.join(path.dirname(toPath), `.dax-mv-${process.pid}-${crypto.randomUUID()}`);

    if (fromLstat.isDirectory()) {
      if (toLstat != null) {
        if (!toLstat.isDirectory()) {
          throw Object.assign(
            new Error(`ENOTDIR: not a directory, rename '${fromPath}' -> '${toPath}'`),
            { code: "ENOTDIR" },
          );
        }
        const existingEntries = await fs.promises.readdir(toPath);
        if (existingEntries.length > 0) {
          throw Object.assign(
            new Error(`ENOTEMPTY: directory not empty, rename '${fromPath}' -> '${toPath}'`),
            { code: "ENOTEMPTY" },
          );
        }
      }
      try {
        await fs.promises.cp(fromPath, tempPath, { recursive: true, verbatimSymlinks: true });
        try {
          await fs.promises.rename(tempPath, toPath);
        } catch (renameErr: any) {
          // Windows refuses renaming a directory over an existing empty directory
          if (toLstat != null && (renameErr?.code === "EPERM" || renameErr?.code === "EEXIST")) {
            await fs.promises.rmdir(toPath);
            await fs.promises.rename(tempPath, toPath);
          } else {
            throw renameErr;
          }
        }
      } catch (stageErr) {
        await fs.promises.rm(tempPath, { recursive: true, force: true }).catch(() => {});
        throw stageErr;
      }
      await fs.promises.rm(fromPath, { recursive: true, force: true });
      return;
    }

    if (toLstat?.isDirectory()) {
      throw Object.assign(
        new Error(`EISDIR: illegal operation on a directory, rename '${fromPath}' -> '${toPath}'`),
        { code: "EISDIR" },
      );
    }
    try {
      if (fromLstat.isSymbolicLink()) {
        const target = await fs.promises.readlink(fromPath);
        await symlink(target, tempPath);
      } else {
        await fs.promises.copyFile(fromPath, tempPath);
      }
      await fs.promises.rename(tempPath, toPath);
    } catch (stageErr) {
      await fs.promises.unlink(tempPath).catch(() => {});
      throw stageErr;
    }
    await fs.promises.unlink(fromPath);
  }
}

/** Resolves symlinks along `targetPath` even when its final segment(s) do not
 * exist yet, by canonicalizing the deepest existing ancestor and rejoining. */
async function canonicalizePath(targetPath: string): Promise<string> {
  const trailing: string[] = [];
  let current = targetPath;
  while (true) {
    try {
      const real = await fs.promises.realpath(current);
      return trailing.length === 0 ? real : path.join(real, ...trailing.reverse());
    } catch (err: any) {
      if (err?.code !== "ENOENT") {
        throw err;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return targetPath;
      }
      trailing.push(path.basename(current));
      current = parent;
    }
  }
}

export async function parseMvArgs(cwd: string, args: string[]): Promise<MoveFlags> {
  const paths = [];

  for (const arg of parseArgKinds(args)) {
    if (arg.kind === "Arg") paths.push(arg.arg);
    else bailUnsupported(arg);
  }

  if (paths.length === 0) throw Error("missing operand");
  else if (paths.length === 1) throw Error(`missing destination file operand after '${paths[0]}'`);

  for (const from of paths.slice(0, -1)) {
    const basename = path.basename(from);
    // matches GNU mv, which errors renaming these (ex. `mv public/. dist`)
    if (basename === "." || basename === "..") {
      throw Error(`cannot move '${from}': refusing to move '.' or '..'`);
    } else if (basename === "") {
      // an empty final component means the source is the root (ex. `/`),
      // which has no name to place inside the destination
      throw Error(`cannot move '${from}': the source has no final path component`);
    }
  }
  return { operations: await getCopyAndMoveOperations(cwd, paths) };
}

async function getCopyAndMoveOperations(
  cwd: string,
  paths: string[],
) {
  // copy and move share the same logic
  const specified_destination = paths.splice(paths.length - 1, 1)[0];
  const destination = resolvePath(cwd, specified_destination);
  const fromArgs = paths;
  const operations = [];
  if (fromArgs.length > 1) {
    if (!await safeStat(destination).then((p) => p?.isDirectory())) {
      throw Error(`target '${specified_destination}' is not a directory`);
    }
    for (const from of fromArgs) {
      const fromPath = resolvePath(cwd, from);
      const toPath = calculateDestinationPath(destination, from);
      operations.push(
        {
          from: {
            specified: from,
            path: fromPath,
          },
          to: {
            specified: specified_destination,
            path: toPath,
          },
        },
      );
    }
  } else {
    const fromPath = resolvePath(cwd, fromArgs[0]);

    const toPath = await safeStat(destination).then((p) => p?.isDirectory())
      ? calculateDestinationPath(destination, fromArgs[0])
      : destination;

    operations.push({
      from: {
        specified: fromArgs[0],
        path: fromPath,
      },
      to: {
        specified: specified_destination,
        path: toPath,
      },
    });
  }
  return operations;
}

/**  Calculates destination path
 * destination should be a directory and from should be
 * the path as specified on the command line
 * example:
 *          destination: /dir/a
 *          from       : /path/file
 *          returns    : /dir/a/file
 *
 * The basename is taken from the path as specified rather than
 * the resolved path so that a trailing `.` resolves to the
 * destination itself like GNU cp (ex. `cp -r public/. dist`
 * copies the contents of `public` into `dist`).
 *
 * Sources with no final path component (a trailing `..` or the
 * root) are refused by both cp and mv before getting here, so
 * the basename is never empty.
 */
function calculateDestinationPath(destination: string, from: string) {
  return path.join(destination, path.basename(from));
}
