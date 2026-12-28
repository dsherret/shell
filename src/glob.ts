import * as fs from "node:fs";
import * as nodePath from "node:path";
import { globToRegExp } from "@std/path/glob-to-regexp";
import { isWindows } from "./common.ts";

export interface ExpandGlobOptions {
  /** Directory to resolve relative glob patterns against. */
  root: string;
  /** Match path segments case-insensitively. */
  caseInsensitive?: boolean;
  /** When true, `**` matches zero or more path segments. */
  globstar?: boolean;
  /** When true, follow symlinks when descending and when matching. */
  followSymlinks?: boolean;
  /** When true, directories that match are yielded in addition to files. */
  includeDirs?: boolean;
}

export interface GlobEntry {
  path: string;
}

interface ResolvedOptions {
  caseInsensitive: boolean;
  globstar: boolean;
  followSymlinks: boolean;
  includeDirs: boolean;
}

const globEscapeChar = isWindows ? "`" : "\\";

/**
 * Expands a glob pattern into matching filesystem entries.
 *
 * Segment conversion (`*`, `?`, `[...]`, `{...}`, and `**`) is delegated to
 * `@std/path/glob-to-regexp`.
 */
export async function* expandGlob(pattern: string, options: ExpandGlobOptions): AsyncGenerator<GlobEntry> {
  const opts: ResolvedOptions = {
    caseInsensitive: options.caseInsensitive ?? false,
    globstar: options.globstar ?? true,
    followSymlinks: options.followSymlinks ?? false,
    includeDirs: options.includeDirs ?? true,
  };

  let startDir: string;
  let remaining: string;
  if (nodePath.isAbsolute(pattern)) {
    const parsed = nodePath.parse(pattern);
    startDir = parsed.root;
    remaining = pattern.slice(parsed.root.length);
  } else {
    startDir = options.root;
    remaining = pattern;
  }

  // only treat `\` as a path separator on Windows — on POSIX it's part of a filename (and the glob escape char)
  const sepRe = isWindows ? /[/\\]/ : /\//;
  const segments: string[] = [];
  let globstarCount = 0;
  let hasDotDot = false;
  for (const part of remaining.split(sepRe)) {
    if (part.length === 0) continue;
    if (part === "..") {
      hasDotDot = true;
    }
    // collapse consecutive `**` segments to avoid redundant traversal and duplicates
    if (opts.globstar && part === "**") {
      if (segments[segments.length - 1] === "**") continue;
      globstarCount++;
    }
    segments.push(part);
  }
  const yielded = globstarCount > 1 || hasDotDot ? new Set<string>() : undefined;
  yield* walkSegments(startDir, segments, 0, opts, yielded);
}

async function* walkSegments(
  dir: string,
  segments: string[],
  index: number,
  opts: ResolvedOptions,
  yielded: Set<string> | undefined,
): AsyncGenerator<GlobEntry> {
  if (index >= segments.length) {
    return;
  }
  const segment = segments[index];
  const isLast = index === segments.length - 1;

  if (segment === "**" && opts.globstar) {
    const ancestors = opts.followSymlinks ? await initAncestors(dir) : undefined;
    if (isLast) {
      yield* walkGlobstarAll(dir, opts, ancestors, yielded);
    } else {
      yield* walkGlobstar(dir, segments, index, opts, ancestors, yielded);
    }
    return;
  }

  if (!hasGlobSyntax(segment)) {
    if (opts.caseInsensitive && !isWindows && hasCase(segment)) {
      let entries: fs.Dirent[] | undefined;
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        // fall through to direct stat when the parent directory isn't readable
      }
      if (entries != null) {
        const lowered = segment.toLowerCase();
        let matched = false;
        for (const entry of entries) {
          if (entry.name.toLowerCase() !== lowered) continue;
          matched = true;
          yield* statLiteralAndDescend(nodePath.join(dir, entry.name), segments, index, isLast, opts, yielded);
        }
        // fall through to direct stat when no readdir entry matched (e.g. macOS
        // NFC/NFD Unicode normalization or unlisted autofs mount points)
        if (matched) return;
      }
    }
    yield* statLiteralAndDescend(nodePath.join(dir, segment), segments, index, isLast, opts, yielded);
    return;
  }

  const regex = globToRegExp(segment, {
    caseInsensitive: opts.caseInsensitive,
    globstar: opts.globstar,
    extended: false,
  });
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!regex.test(entry.name)) continue;
    yield* yieldOrDescend(nodePath.join(dir, entry.name), entry, segments, index, isLast, opts, yielded);
  }
}

async function* walkGlobstar(
  dir: string,
  segments: string[],
  index: number,
  opts: ResolvedOptions,
  ancestors: Set<string> | undefined,
  yielded: Set<string> | undefined,
): AsyncGenerator<GlobEntry> {
  // match zero segments — advance past the `**`
  yield* walkSegments(dir, segments, index + 1, opts, yielded);
  // match one or more — descend and re-match `**`
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const entryPath = nodePath.join(dir, entry.name);
    if (!(await isDirectory(entry, entryPath, opts.followSymlinks))) {
      continue;
    }
    if (ancestors != null) {
      const real = await tryRealpath(entryPath);
      if (real == null || ancestors.has(real)) {
        continue;
      }
      ancestors.add(real);
      try {
        yield* walkGlobstar(entryPath, segments, index, opts, ancestors, yielded);
      } finally {
        ancestors.delete(real);
      }
    } else {
      yield* walkGlobstar(entryPath, segments, index, opts, undefined, yielded);
    }
  }
}

async function* walkGlobstarAll(
  dir: string,
  opts: ResolvedOptions,
  ancestors: Set<string> | undefined,
  yielded: Set<string> | undefined,
): AsyncGenerator<GlobEntry> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const entryPath = nodePath.join(dir, entry.name);
    const kind = await classifyEntry(entry, entryPath, opts.followSymlinks, true);
    if (kind == null) continue;
    if (kind.isFile || (kind.isDir && opts.includeDirs)) {
      if (yielded == null || !yielded.has(entryPath)) {
        yielded?.add(entryPath);
        yield { path: entryPath };
      }
    }
    if (kind.isDir) {
      if (ancestors != null) {
        const real = await tryRealpath(entryPath);
        if (real == null || ancestors.has(real)) {
          continue;
        }
        ancestors.add(real);
        try {
          yield* walkGlobstarAll(entryPath, opts, ancestors, yielded);
        } finally {
          ancestors.delete(real);
        }
      } else {
        yield* walkGlobstarAll(entryPath, opts, undefined, yielded);
      }
    }
  }
}

async function* statLiteralAndDescend(
  nextPath: string,
  segments: string[],
  index: number,
  isLast: boolean,
  opts: ResolvedOptions,
  yielded: Set<string> | undefined,
): AsyncGenerator<GlobEntry> {
  // always stat (follow symlinks) for literal segments — otherwise intermediate symlinked
  // directories (e.g. macOS `/var` → `/private/var`) would abort traversal.
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(nextPath);
  } catch {
    return;
  }
  if (isLast) {
    if (stat.isFile() || (stat.isDirectory() && opts.includeDirs)) {
      if (yielded == null || !yielded.has(nextPath)) {
        yielded?.add(nextPath);
        yield { path: nextPath };
      }
    }
  } else if (stat.isDirectory()) {
    yield* walkSegments(nextPath, segments, index + 1, opts, yielded);
  }
}

async function* yieldOrDescend(
  entryPath: string,
  entry: fs.Dirent,
  segments: string[],
  index: number,
  isLast: boolean,
  opts: ResolvedOptions,
  yielded: Set<string> | undefined,
): AsyncGenerator<GlobEntry> {
  const kind = await classifyEntry(entry, entryPath, opts.followSymlinks, isLast);
  if (kind == null) return;
  if (isLast) {
    if (kind.isFile || (kind.isDir && opts.includeDirs)) {
      if (yielded == null || !yielded.has(entryPath)) {
        yielded?.add(entryPath);
        yield { path: entryPath };
      }
    }
  } else if (kind.isDir) {
    yield* walkSegments(entryPath, segments, index + 1, opts, yielded);
  }
}

async function classifyEntry(
  entry: fs.Dirent,
  entryPath: string,
  followSymlinks: boolean,
  isLast: boolean,
): Promise<{ isFile: boolean; isDir: boolean } | undefined> {
  let isFile = entry.isFile();
  let isDir = entry.isDirectory();
  if (entry.isSymbolicLink()) {
    if (followSymlinks) {
      try {
        const s = await fs.promises.stat(entryPath);
        isFile = s.isFile();
        isDir = s.isDirectory();
      } catch {
        return undefined;
      }
    } else if (isLast) {
      // report unresolved symlinks as files at the terminal position
      isFile = true;
    }
  }
  return { isFile, isDir };
}

async function isDirectory(entry: fs.Dirent, entryPath: string, followSymlinks: boolean): Promise<boolean> {
  if (entry.isDirectory()) return true;
  if (followSymlinks && entry.isSymbolicLink()) {
    try {
      return (await fs.promises.stat(entryPath)).isDirectory();
    } catch {
      return false;
    }
  }
  return false;
}

async function initAncestors(dir: string): Promise<Set<string>> {
  const ancestors = new Set<string>();
  const real = await tryRealpath(dir);
  if (real != null) {
    ancestors.add(real);
  }
  return ancestors;
}

async function tryRealpath(targetPath: string): Promise<string | undefined> {
  try {
    return await fs.promises.realpath(targetPath);
  } catch {
    return undefined;
  }
}

function hasCase(segment: string): boolean {
  return segment.toLowerCase() !== segment.toUpperCase();
}

function hasGlobSyntax(segment: string): boolean {
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (ch === "*" || ch === "?" || ch === "[" || ch === "{" || ch === globEscapeChar) {
      return true;
    }
  }
  return false;
}
