import * as path from "node:path";
import { RealEnvironment, which, type WhichOptions } from "which";
import { KillController, type KillSignal } from "./command.ts";
import type { CommandContext, CommandHandler, CommandPipeReader } from "./commandHandler.ts";
import { createExecutableCommand } from "./commands/executable.ts";
import { errorToString, getExecutableShebangFromPath, getRealEnvVars, isWindows, type ShebangInfo } from "./common.ts";
import { open } from "./fsFile.ts";
import { expandGlob } from "./glob.ts";
import * as wasmInstance from "./lib/rs_lib.js";
import {
  NullPipeReader,
  NullPipeWriter,
  PipeSequencePipe,
  type PipeWriter,
  type Reader,
  ShellPipeWriter,
} from "./pipes.ts";
import { Buffer } from "@std/io/buffer";
import { type ProcessTracker, registerTrackedProcess, type TrackedProcess } from "./processTracker.ts";
import { type EnvChange, type ExecuteResult, getAbortedResult, type ShellOption } from "./result.ts";
import { stdin as stdinStream } from "./streams.ts";

/** Error whose message and exit code become the failing command's, rather
 * than propagating out of the shell.
 * @internal
 */
export class ShellEvaluateError extends Error {
  readonly code: number;

  constructor(message: string, code = 1) {
    super(message);
    this.code = code;
  }
}

export interface SequentialList {
  items: SequentialListItem[];
}

export interface SequentialListItem {
  isAsync: boolean;
  endsLine: boolean;
  sequence: Sequence;
}

export type Sequence = ShellVar | Pipeline | BooleanList;

export interface ShellVar extends EnvVar {
  kind: "shellVar";
}

export interface EnvVar {
  name: string;
  value: Word;
}

export interface Pipeline {
  kind: "pipeline";
  negated: boolean;
  inner: PipelineInner;
}

export type PipelineInner = Command | PipeSequence;

export interface CommandNode {
  inner: CommandInner;
  redirect: Redirect | undefined;
}

export interface Command extends CommandNode {
  kind: "command";
}

export type CommandInner = SimpleCommand | Subshell;

export interface SimpleCommand {
  kind: "simple";
  envVars: EnvVar[];
  args: Word[];
}

export type Word = WordPart[];

export type WordPart = Text | Variable | StringPartCommand | Quoted | Tilde | Brace | CommandRef;
export type TextPart = Text | {
  kind: "quoted";
  value: string;
};

export interface Text {
  kind: "text";
  value: string;
}

export interface Variable {
  kind: "variable";
  value: string;
}

export interface StringPartCommand {
  kind: "command";
  value: SequentialList;
}

export interface Quoted {
  kind: "quoted";
  value: WordPart[];
}

export interface Tilde {
  kind: "tilde";
}

export interface Brace {
  kind: "brace";
  value: Word[];
}

/** Reference to a command builder interpolated into a template literal
 * (ex. `` $`echo ${$`echo 1`}` ``). Never produced by the parser — created
 * by {@link replaceCommandRefSentinels} after parsing. */
export interface CommandRef {
  kind: "commandRef";
  id: number;
}

export interface Subshell extends SequentialList {
  kind: "subshell";
}

export interface PipeSequence {
  kind: "pipeSequence";
  current: CommandNode;
  op: PipeSequenceOp;
  next: PipelineInner;
}

export type PipeSequenceOp = "stdout" | "stdoutStderr";

export type RedirectFd = RedirectFdFd | RedirectFdStdoutStderr;

export interface RedirectFdFd {
  kind: "fd";
  fd: number;
}

export interface RedirectFdStdoutStderr {
  kind: "stdoutStderr";
}

export type RedirectOp = RedirectOpInput | RedirectOpOutput;
export interface RedirectOpInput {
  kind: "input";
  value: "redirect";
}
export interface RedirectOpOutput {
  kind: "output";
  value: "overwrite" | "append";
}

export interface Redirect {
  maybeFd: RedirectFd | undefined;
  op: RedirectOp;
  ioFile: IoFile;
}

export type IoFile = IoFileWord | IoFileFd;

export interface IoFileWord {
  kind: "word";
  value: Word;
}

export interface IoFileFd {
  kind: "fd";
  value: number;
}

export type BooleanListOperator = "and" | "or";

export interface BooleanList {
  kind: "booleanList";
  current: Sequence;
  op: BooleanListOperator;
  next: Sequence;
}

interface Env {
  setCwd(cwd: string): void;
  getCwd(): string;
  setEnvVar(key: string, value: string | undefined): void;
  getEnvVar(key: string): string | undefined;
  getEnvVars(): Record<string, string>;
  clone(): Env;
}

class RealEnv implements Env {
  setCwd(cwd: string) {
    process.chdir(cwd);
    if (process.env.PWD !== undefined) {
      process.env.PWD = cwd;
    }
  }

  getCwd() {
    return process.cwd();
  }

  setEnvVar(key: string, value: string | undefined) {
    if (value == null) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  getEnvVar(key: string) {
    const val = process.env[key];
    return typeof val === "string" ? val : undefined;
  }

  getEnvVars() {
    return getRealEnvVars();
  }

  clone(): Env {
    return cloneEnv(this);
  }
}

interface ShellEnvOpts {
  cwd: string;
  env: {
    [key: string]: string;
  };
  unsetEnvVars?: string[];
}

class ShellEnv implements Env {
  #cwd: string | undefined;
  #envVars: Record<string, string>;
  #shared: boolean;

  constructor(envVars?: Record<string, string>, cwd?: string, shared = false) {
    this.#envVars = envVars ?? Object.create(null);
    this.#cwd = cwd;
    this.#shared = shared;
  }

  setCwd(cwd: string) {
    this.#cwd = cwd;
    if (Object.hasOwn(this.#envVars, "PWD") && this.#envVars["PWD"] !== cwd) {
      this.#ensureOwnEnvVars();
      this.#envVars["PWD"] = cwd;
    }
  }

  getCwd(): string {
    if (this.#cwd == null) {
      throw new Error("The cwd must be initialized.");
    }
    return this.#cwd;
  }

  setEnvVar(key: string, value: string | undefined) {
    if (isWindows) {
      key = key.toUpperCase();
    }
    if (value == null) {
      if (Object.hasOwn(this.#envVars, key)) {
        this.#ensureOwnEnvVars();
        delete this.#envVars[key];
      }
    } else if (!Object.hasOwn(this.#envVars, key) || this.#envVars[key] !== value) {
      this.#ensureOwnEnvVars();
      this.#envVars[key] = value;
    }
  }

  getEnvVar(key: string) {
    if (isWindows) {
      key = key.toUpperCase();
    }
    return Object.hasOwn(this.#envVars, key) ? this.#envVars[key] : undefined;
  }

  getEnvVars() {
    return { ...this.#envVars };
  }

  initialize(opts: ShellEnvOpts) {
    this.#cwd = opts.cwd;
    this.#shared = false;
    this.#envVars = Object.create(null);
    if (isWindows) {
      for (const key of Object.keys(opts.env)) {
        this.#envVars[key.toUpperCase()] = opts.env[key];
      }
      if (opts.unsetEnvVars != null) {
        for (const key of opts.unsetEnvVars) {
          delete this.#envVars[key.toUpperCase()];
        }
      }
    } else {
      Object.assign(this.#envVars, opts.env);
      if (opts.unsetEnvVars != null) {
        for (const key of opts.unsetEnvVars) {
          delete this.#envVars[key];
        }
      }
    }
    if (Object.hasOwn(this.#envVars, "PWD")) {
      this.#envVars["PWD"] = opts.cwd;
    }
  }

  clone(): Env {
    const cwd = this.getCwd();
    this.#shared = true;
    return new ShellEnv(this.#envVars, cwd, true);
  }

  #ensureOwnEnvVars() {
    if (this.#shared) {
      this.#envVars = Object.assign(Object.create(null), this.#envVars);
      this.#shared = false;
    }
  }
}

/**
 * Like {@link RealEnv} but any read actions will access values that were only set through it
 * or return undefined.
 */
class RealEnvWriteOnly implements Env {
  real = new RealEnv();
  shell = new ShellEnv();

  setCwd(cwd: string) {
    this.real.setCwd(cwd);
    this.shell.setCwd(cwd);
  }

  getCwd() {
    return this.shell.getCwd();
  }

  setEnvVar(key: string, value: string | undefined) {
    this.real.setEnvVar(key, value);
    this.shell.setEnvVar(key, value);
  }

  getEnvVar(key: string) {
    return this.shell.getEnvVar(key);
  }

  getEnvVars() {
    return this.shell.getEnvVars();
  }

  clone(): Env {
    return this.shell.clone();
  }
}

function initializeEnv(env: Env, opts: ShellEnvOpts) {
  if (env instanceof ShellEnv) {
    env.initialize(opts);
    return;
  }
  // set cwd before mutating env vars so an invalid cwd fails without partially
  // updating process.env under exportEnv()
  env.setCwd(opts.cwd);
  for (const key of Object.keys(opts.env)) {
    env.setEnvVar(key, opts.env[key]);
  }
  if (opts.unsetEnvVars != null) {
    for (const key of opts.unsetEnvVars) {
      env.setEnvVar(key, undefined);
    }
  }
  if (env.getEnvVar("PWD") != null) {
    env.setEnvVar("PWD", opts.cwd);
  }
}

function cloneEnv(env: Env) {
  const result = new ShellEnv();
  initializeEnv(result, {
    cwd: env.getCwd(),
    env: env.getEnvVars(),
  });
  return result;
}

export interface StreamFdReaderOpts {
  /** Signal of the command the stream is redirected into, so stream
   * factories that spawn work (ex. interpolated command builders) can be
   * killed along with it. */
  signal: KillSignal;
  /** Stderr of the command the stream is redirected into, so spawned work
   * writes there instead of to the process's stderr. */
  stderr: StreamFdReaderStderr;
}

/** Stderr a stream fd reader writes to. Narrower than `ShellPipeWriter` in
 * order to keep it out of the public API. */
export interface StreamFdReaderStderr {
  writeAll(data: Uint8Array): void | Promise<void>;
}

export class StreamFds {
  #readers = new Map<number, (opts: StreamFdReaderOpts) => Reader>();
  #writers = new Map<number, () => PipeWriter>();

  insertReader(fd: number, stream: (opts: StreamFdReaderOpts) => Reader) {
    this.#readers.set(fd, stream);
  }

  insertWriter(fd: number, stream: () => PipeWriter) {
    this.#writers.set(fd, stream);
  }

  getReader(fd: number, opts: StreamFdReaderOpts): Reader | undefined {
    return this.#readers.get(fd)?.(opts);
  }

  getWriter(fd: number): PipeWriter | undefined {
    return this.#writers.get(fd)?.();
  }
}

interface ContextOptions {
  stdin: CommandPipeReader;
  stdout: ShellPipeWriter;
  stderr: ShellPipeWriter;
  env: Env;
  shellVars: Record<string, string>;
  shellOptions: ShellOptionsState;
  lastExitCode?: number;
  static: StaticContextState;
}

/** Shell options state that can be modified via shopt/set commands. */
export interface ShellOptionsState {
  /** When set, a glob pattern that matches no files expands to nothing. */
  nullglob: boolean;
  /** When set, a glob pattern that matches no files causes an error. */
  failglob: boolean;
  /** When set, pipeline exit code is the rightmost non-zero exit code. */
  pipefail: boolean;
  /** When set, ** matches recursively across directories. */
  globstar: boolean;
  /** When set, ? matches any single character in glob patterns. */
  questionGlob: boolean;
  /** When set, abort a sequential list at the first non-zero command. */
  errexit: boolean;
}

/** Runs a command builder interpolated into a template literal, resolving
 * to its captured stdout text or a failure. Implemented by the command
 * layer and invoked lazily by the executor when word evaluation reaches
 * the corresponding {@link CommandRef}. */
export type CommandRefInvoker = (opts: CommandRefInvokerOpts) => Promise<CommandRefResult>;

export interface CommandRefInvokerOpts {
  /** The evaluating command's stderr for the interpolated command to
   * inherit. */
  stderr: ShellPipeWriter;
  /** Signal of the evaluating command so it can kill the interpolated
   * command. */
  signal: KillSignal;
}

export type CommandRefResult = {
  kind: "text";
  text: string;
} | {
  kind: "failure";
  message: string;
  code: number;
};

/** State that never changes across the entire execution of the shell. */
interface StaticContextState {
  signal: KillSignal;
  commands: Readonly<Record<string, CommandHandler>>;
  fds: StreamFds | undefined;
  commandRefs: Map<number, CommandRefInvoker> | undefined;
  processTracker: ProcessTracker | undefined;
}

export class Context {
  stdin: CommandPipeReader;
  stdout: ShellPipeWriter;
  stderr: ShellPipeWriter;
  #env: Env;
  #shellVars: Record<string, string>;
  #shellOptions: ShellOptionsState;
  #lastExitCode: number;
  #static: StaticContextState;

  constructor(opts: ContextOptions) {
    this.stdin = opts.stdin;
    this.stdout = opts.stdout;
    this.stderr = opts.stderr;
    this.#env = opts.env;
    this.#shellVars = Object.assign(Object.create(null), opts.shellVars);
    this.#shellOptions = opts.shellOptions;
    this.#lastExitCode = opts.lastExitCode ?? 0;
    this.#static = opts.static;
  }

  get signal() {
    return this.#static.signal;
  }

  setLastExitCode(code: number) {
    this.#lastExitCode = code;
  }

  applyChanges(changes: EnvChange[] | undefined) {
    if (changes == null) {
      return;
    }
    for (const change of changes) {
      switch (change.kind) {
        case "cd":
          this.#env.setCwd(change.dir);
          break;
        case "envvar":
          this.setEnvVar(change.name, change.value);
          break;
        case "shellvar":
          this.setShellVar(change.name, change.value);
          break;
        case "unsetvar":
          this.setShellVar(change.name, undefined);
          this.setEnvVar(change.name, undefined);
          break;
        case "setoption":
          this.setShellOption(change.option, change.value);
          break;
        default: {
          const _assertNever: never = change;
          throw new Error(`Not implemented env change: ${change}`);
        }
      }
    }
  }

  setEnvVar(key: string, value: string | undefined) {
    if (isWindows) {
      key = key.toUpperCase();
    }
    if (key === "PWD") {
      if (value != null && path.isAbsolute(value)) {
        this.#env.setCwd(path.resolve(value));
      }
    } else {
      delete this.#shellVars[key];
      this.#env.setEnvVar(key, value);
    }
  }

  setShellVar(key: string, value: string | undefined) {
    if (isWindows) {
      key = key.toUpperCase();
    }
    if (this.#env.getEnvVar(key) != null || key === "PWD") {
      this.setEnvVar(key, value);
    } else if (value == null) {
      delete this.#shellVars[key];
    } else {
      this.#shellVars[key] = value;
    }
  }

  getEnvVars() {
    return this.#env.getEnvVars();
  }

  getCwd() {
    return this.#env.getCwd();
  }

  getVar(key: string): string | undefined {
    if (key === "?") {
      return String(this.#lastExitCode);
    }
    if (isWindows) {
      key = key.toUpperCase();
    }
    if (key === "PWD") {
      return this.#env.getCwd();
    }
    return this.#env.getEnvVar(key) ?? (Object.hasOwn(this.#shellVars, key) ? this.#shellVars[key] : undefined);
  }

  getCommand(command: string) {
    return Object.hasOwn(this.#static.commands, command) ? this.#static.commands[command] : null;
  }

  getShellOptions(): ShellOptionsState {
    return this.#shellOptions;
  }

  setShellOption(option: ShellOption, value: boolean) {
    this.#shellOptions[option] = value;
  }

  registerProcess(process: TrackedProcess): Disposable {
    const tracker = this.#static.processTracker;
    return tracker != null ? registerTrackedProcess(tracker, process) : noopDisposable;
  }

  getFdReader(fd: number) {
    return this.#static.fds?.getReader(fd, { signal: this.#static.signal, stderr: this.stderr });
  }

  getFdWriter(fd: number) {
    return this.#static.fds?.getWriter(fd);
  }

  getCommandRefInvoker(id: number) {
    return this.#static.commandRefs?.get(id);
  }

  asCommandContext(args: string[]): CommandContext {
    const context = this;
    return {
      get args() {
        return args;
      },
      get cwd() {
        return context.getCwd();
      },
      get env() {
        return context.getEnvVars();
      },
      get stdin() {
        return context.stdin;
      },
      get stdout() {
        return context.stdout;
      },
      get stderr() {
        return context.stderr;
      },
      get signal() {
        return context.signal;
      },
      get shellOptions() {
        return { ...context.getShellOptions() };
      },
      registerProcess(process: TrackedProcess): Disposable {
        return context.registerProcess(process);
      },
      error(codeOrText: number | string, maybeText?: string): Promise<ExecuteResult> | ExecuteResult {
        return context.error(codeOrText, maybeText);
      },
    };
  }

  error(text: string): Promise<ExecuteResult> | ExecuteResult;
  error(code: number, text: string): Promise<ExecuteResult> | ExecuteResult;
  error(codeOrText: number | string, maybeText: string | undefined): Promise<ExecuteResult> | ExecuteResult;
  error(codeOrText: number | string, maybeText?: string): Promise<ExecuteResult> | ExecuteResult {
    let code: number;
    let text: string;
    if (typeof codeOrText === "number") {
      code = codeOrText;
      text = maybeText!;
    } else {
      code = 1;
      text = codeOrText;
    }
    const maybePromise = this.stderr.writeLine(text);
    if (maybePromise instanceof Promise) {
      return maybePromise.then(() => ({ code }));
    } else {
      return { code };
    }
  }

  withInner(opts: Partial<Pick<ContextOptions, "stdout" | "stderr" | "stdin">> & { signal?: KillSignal }) {
    return new Context({
      stdin: opts.stdin ?? this.stdin,
      stdout: opts.stdout ?? this.stdout,
      stderr: opts.stderr ?? this.stderr,
      env: this.#env.clone(),
      shellVars: this.#shellVars,
      shellOptions: { ...this.#shellOptions },
      lastExitCode: this.#lastExitCode,
      static: opts.signal != null ? { ...this.#static, signal: opts.signal } : this.#static,
    });
  }

  clone() {
    return new Context({
      stdin: this.stdin,
      stdout: this.stdout,
      stderr: this.stderr,
      env: this.#env.clone(),
      shellVars: this.#shellVars,
      // copy so option changes (ex. `set -e`) in the clone don't mutate the
      // parent's options by reference; option changes still propagate to the
      // parent through the returned `changes` where that is intended
      shellOptions: { ...this.#shellOptions },
      lastExitCode: this.#lastExitCode,
      static: this.#static,
    });
  }
}

const MAX_PARSE_CACHE_SIZE = 256;
const MAX_PARSE_CACHE_KEY_LENGTH = 4096;
const parseCommandCache = new Map<string, SequentialList>();
const textDecoder = new TextDecoder();

export function parseCommand(command: string, cacheable = true): SequentialList {
  // skip caching very large scripts and commands with command-ref sentinels,
  // whose AST is mutated in place by `replaceCommandRefSentinels`
  if (!cacheable || command.length > MAX_PARSE_CACHE_KEY_LENGTH || command.includes("\0")) {
    return wasmInstance.parse(command) as SequentialList;
  }
  const cached = parseCommandCache.get(command);
  if (cached !== undefined) {
    parseCommandCache.delete(command);
    parseCommandCache.set(command, cached);
    return cached;
  }
  const parsed = wasmInstance.parse(command) as SequentialList;
  if (parseCommandCache.size >= MAX_PARSE_CACHE_SIZE) {
    const oldestKey = parseCommandCache.keys().next().value;
    if (oldestKey !== undefined) {
      parseCommandCache.delete(oldestKey);
    }
  }
  parseCommandCache.set(command, parsed);
  return parsed;
}

/** Gets the text to substitute into a command for an interpolated command
 * builder. The executor later resolves it to a {@link CommandRef} via
 * {@link replaceCommandRefSentinels}. The NUL delimiters can't appear in
 * normal command text and the per-process random nonce makes the sentinel
 * impossible to forge from interpolated (escaped) user text. */
export function commandRefSentinel(id: number): string {
  return `\0${commandRefNonce}:${id}\0`;
}

const commandRefNonce = Array.from(
  crypto.getRandomValues(new Uint8Array(8)),
  (byte) => byte.toString(16).padStart(2, "0"),
).join("");
const commandRefSentinelPattern = new RegExp(`\0${commandRefNonce}:(\\d+)\0`, "g");

/** Replaces command ref sentinels in display text (ex. for `printCommand`). */
export function replaceCommandRefSentinelsInText(text: string, replacer: (id: number) => string): string {
  return text.replace(commandRefSentinelPattern, (_match, id) => replacer(Number(id)));
}

/** Replaces command ref sentinels found in the parsed AST's text word parts
 * with {@link CommandRef} word parts so the executor can lazily evaluate the
 * interpolated command builders. */
export function replaceCommandRefSentinels(list: SequentialList): void {
  visitList(list);

  function visitList(list: SequentialList) {
    for (const item of list.items) {
      visitSequence(item.sequence);
    }
  }

  function visitSequence(sequence: Sequence) {
    switch (sequence.kind) {
      case "shellVar":
        visitWord(sequence.value);
        break;
      case "pipeline":
        visitPipelineInner(sequence.inner);
        break;
      case "booleanList":
        visitSequence(sequence.current);
        visitSequence(sequence.next);
        break;
      default: {
        const _assertNever: never = sequence;
        break;
      }
    }
  }

  function visitPipelineInner(inner: PipelineInner) {
    if (inner.kind === "pipeSequence") {
      visitCommand(inner.current);
      visitPipelineInner(inner.next);
    } else {
      visitCommand(inner);
    }
  }

  function visitCommand(command: CommandNode) {
    if (command.redirect != null && command.redirect.ioFile.kind === "word") {
      visitWord(command.redirect.ioFile.value);
    }
    if (command.inner.kind === "simple") {
      for (const envVar of command.inner.envVars) {
        visitWord(envVar.value);
      }
      for (const arg of command.inner.args) {
        visitWord(arg);
      }
    } else {
      visitList(command.inner);
    }
  }

  function visitWord(word: Word) {
    const newParts = visitParts(word);
    word.splice(0, word.length, ...newParts);
  }

  function visitParts(parts: WordPart[]): WordPart[] {
    const result: WordPart[] = [];
    for (const part of parts) {
      switch (part.kind) {
        case "text":
          result.push(...splitTextPart(part));
          break;
        case "quoted":
          part.value = visitParts(part.value);
          result.push(part);
          break;
        case "brace":
          for (const word of part.value) {
            visitWord(word);
          }
          result.push(part);
          break;
        case "command":
          visitList(part.value);
          result.push(part);
          break;
        default:
          result.push(part);
          break;
      }
    }
    return result;
  }

  function splitTextPart(part: Text): WordPart[] {
    if (!part.value.includes("\0")) {
      return [part];
    }
    const result: WordPart[] = [];
    let lastIndex = 0;
    for (const match of part.value.matchAll(commandRefSentinelPattern)) {
      if (match.index > lastIndex) {
        result.push({ kind: "text", value: part.value.substring(lastIndex, match.index) });
      }
      result.push({ kind: "commandRef", id: Number(match[1]) });
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < part.value.length) {
      result.push({ kind: "text", value: part.value.substring(lastIndex) });
    }
    return result;
  }
}

export interface SpawnOpts {
  stdin: CommandPipeReader;
  stdout: ShellPipeWriter;
  stderr: ShellPipeWriter;
  env: Record<string, string>;
  unsetEnvVars?: string[];
  commands: Readonly<Record<string, CommandHandler>>;
  cwd: string;
  exportEnv: boolean;
  clearedEnv: boolean;
  signal: KillSignal;
  fds: StreamFds | undefined;
  commandRefs?: Map<number, CommandRefInvoker>;
  shellOptions?: Partial<ShellOptionsState>;
  processTracker?: ProcessTracker;
}

function getDefaultShellOptions(list: SequentialList): ShellOptionsState {
  return {
    nullglob: false,
    failglob: false, // default: pass unmatched globs through literally
    pipefail: false,
    globstar: true, // default: ** matches recursively
    questionGlob: false, // default: ? is literal
    // on by default for multi-line input so a failing line stops the rest;
    // single-line `a; b` keeps running through failures.
    errexit: isMultiLine(list),
  };
}

function isMultiLine(list: SequentialList): boolean {
  // only items before the final one can have another line after them; a
  // trailing newline followed by a comment sets `endsLine` on the last item
  // of an otherwise single-line script
  for (let i = 0; i < list.items.length - 1; i++) {
    if (list.items[i].endsLine) {
      return true;
    }
  }
  return false;
}

export async function spawn(list: SequentialList, opts: SpawnOpts) {
  const env = opts.exportEnv ? opts.clearedEnv ? new RealEnvWriteOnly() : new RealEnv() : new ShellEnv();
  initializeEnv(env, opts);
  const defaultOptions = getDefaultShellOptions(list);
  const context = new Context({
    env,
    stdin: opts.stdin,
    stdout: opts.stdout,
    stderr: opts.stderr,
    shellVars: {},
    shellOptions: {
      ...defaultOptions,
      ...opts.shellOptions,
    },
    static: {
      commands: opts.commands,
      fds: opts.fds,
      commandRefs: opts.commandRefs,
      signal: opts.signal,
      processTracker: opts.processTracker,
    },
  });
  const result = await executeSequentialList(list, context);
  return result.code;
}

async function executeSequentialList(list: SequentialList, context: Context): Promise<ExecuteResult> {
  let finalExitCode = 0;
  const finalChanges = [];
  for (const item of list.items) {
    if (item.isAsync) {
      throw new Error("Async commands are not supported. Run a command concurrently in the JS code instead.");
    }
    const result = await executeSequence(item.sequence, context);
    switch (result.kind) {
      case undefined:
        if (result.changes) {
          context.applyChanges(result.changes);
          finalChanges.push(...result.changes);
        }
        finalExitCode = result.code;
        context.setLastExitCode(finalExitCode);
        break;
      case "exit":
        return result;
      default: {
        const _assertNever: never = result;
      }
    }
    if (finalExitCode !== 0 && context.getShellOptions().errexit) {
      break;
    }
  }
  return {
    code: finalExitCode,
    changes: finalChanges,
  };
}

function executeSequence(sequence: Sequence, context: Context): Promise<ExecuteResult> | ExecuteResult {
  if (context.signal.aborted) {
    return Promise.resolve(getAbortedResult());
  }
  switch (sequence.kind) {
    case "pipeline":
      return executePipeline(sequence, context);
    case "booleanList":
      return executeBooleanList(sequence, context);
    case "shellVar":
      return executeShellVar(sequence, context);
    default: {
      const _assertNever: never = sequence;
      throw new Error(`Not implemented: ${sequence}`);
    }
  }
}

function executePipeline(pipeline: Pipeline, context: Context): Promise<ExecuteResult> {
  const output = executePipelineInner(pipeline.inner, context);
  if (pipeline.negated) {
    return Promise.resolve(output).then((result) => {
      if (result.kind === "exit") {
        return result;
      }
      if (context.signal.aborted) {
        return getAbortedResult();
      }
      return {
        ...result,
        code: result.code === 0 ? 1 : 0,
      };
    });
  }
  return output;
}

async function executeBooleanList(list: BooleanList, context: Context): Promise<ExecuteResult> {
  // apply each step's changes directly to `context` once in execution order
  // (rather than also returning them to be replayed by the outer sequential
  // list, which would double-apply `cd` / `export` under `exportEnv()`)
  const firstResult = await executeSequence(
    list.current,
    context,
  );
  let exitCode = 0;
  switch (firstResult.kind) {
    case "exit":
      return firstResult;
    case undefined:
      if (firstResult.changes) {
        context.applyChanges(firstResult.changes);
      }
      exitCode = firstResult.code;
      context.setLastExitCode(exitCode);
      break;
    default: {
      const _assertNever: never = firstResult;
      throw new Error("Not handled.");
    }
  }

  const next = findNextSequence(list, exitCode);
  if (next == null) {
    return { code: exitCode };
  } else {
    const nextResult = await executeSequence(
      next,
      context,
    );
    switch (nextResult.kind) {
      case "exit":
        return nextResult;
      case undefined:
        if (nextResult.changes) {
          context.applyChanges(nextResult.changes);
        }
        context.setLastExitCode(nextResult.code);
        return { code: nextResult.code };
      default: {
        const _assertNever: never = nextResult;
        throw new Error("Not Implemented");
      }
    }
  }

  function findNextSequence(current: BooleanList, exitCode: number) {
    if (opMovesNextForExitCode(current.op, exitCode)) {
      return current.next;
    } else {
      let next = current.next;
      while (next.kind === "booleanList") {
        if (opMovesNextForExitCode(next.op, exitCode)) {
          return next.next;
        } else {
          next = next.next;
        }
      }
      return undefined;
    }
  }

  function opMovesNextForExitCode(op: BooleanListOperator, exitCode: number) {
    switch (op) {
      case "or":
        return exitCode !== 0;
      case "and":
        return exitCode === 0;
    }
  }
}

async function executeShellVar(sequence: ShellVar, context: Context): Promise<ExecuteResult> {
  let value: string;
  try {
    value = await evaluateWord(sequence.value, context);
  } catch (err) {
    if (err instanceof ShellEvaluateError) {
      return context.error(err.code, err.message);
    } else {
      throw err;
    }
  }
  if (context.signal.aborted) {
    return getAbortedResult();
  }
  return {
    code: 0,
    changes: [{
      kind: "shellvar",
      name: sequence.name,
      value,
    }],
  };
}

function executePipelineInner(inner: PipelineInner, context: Context): Promise<ExecuteResult> {
  switch (inner.kind) {
    case "command":
      return executeCommand(inner, context);
    case "pipeSequence":
      return executePipeSequence(inner, context);
    default: {
      const _assertNever: never = inner;
      throw new Error(`Not implemented: ${(inner as PipelineInner).kind}`);
    }
  }
}

async function executeCommand(command: CommandNode, parentContext: Context): Promise<ExecuteResult> {
  if (command.redirect != null) {
    let redirectResult: ResolvedRedirectPipe | ExecuteResult;
    try {
      redirectResult = await resolveRedirectPipe(command.redirect, parentContext);
    } catch (err) {
      if (err instanceof ShellEvaluateError) {
        return parentContext.error(err.code, err.message);
      } else {
        throw err;
      }
    }
    let context: Context;
    let ownedRedirectPipe: Reader | PipeWriter | undefined;
    if (redirectResult.kind === "input") {
      const { pipe, owned } = redirectResult;
      context = parentContext.withInner({
        stdin: pipe,
      });
      if (owned) ownedRedirectPipe = pipe;
    } else if (redirectResult.kind === "output") {
      const { pipe, toFd, owned } = redirectResult;
      const writer = new ShellPipeWriter("piped", pipe);
      if (owned) ownedRedirectPipe = pipe;
      if (toFd === 1) {
        context = parentContext.withInner({
          stdout: writer,
        });
      } else if (toFd === 2) {
        context = parentContext.withInner({
          stderr: writer,
        });
      } else if (toFd === "&") {
        context = parentContext.withInner({
          stdout: writer,
          stderr: writer,
        });
      } else {
        const _assertNever: never = toFd;
        throw new Error(`Not handled fd: ${toFd}`);
      }
    } else {
      return redirectResult;
    }
    let result: ExecuteResult;
    try {
      result = await executeCommandInner(command.inner, context);
    } catch (err) {
      // the pipe must still be disposed when the command didn't complete
      // normally, otherwise anything it owns (ex. an interpolated command's
      // subprocess) is left running
      if (ownedRedirectPipe != null) {
        await disposeRedirectPipe(ownedRedirectPipe).catch(() => {
          // ignore, the original error is more useful
        });
      }
      throw err;
    }
    if (ownedRedirectPipe != null) {
      try {
        await disposeRedirectPipe(ownedRedirectPipe);
      } catch (err) {
        if (result.code === 0) {
          if (err instanceof ShellEvaluateError) {
            return parentContext.error(err.code, err.message);
          }
          return parentContext.error(`failed disposing redirected pipe. ${errorToString(err)}`);
        }
      }
    }
    return result;
  } else {
    return executeCommandInner(command.inner, parentContext);
  }
}

async function disposeRedirectPipe(redirectPipe: Reader | PipeWriter) {
  if (isAsyncDisposable(redirectPipe)) {
    await redirectPipe[Symbol.asyncDispose]();
  } else if (isDisposable(redirectPipe)) {
    redirectPipe[Symbol.dispose]();
  }
}

type ResolvedRedirectPipe = ResolvedRedirectPipeInput | ResolvedRedirectPipeOutput;
interface ResolvedRedirectPipeInput {
  kind: "input";
  pipe: Reader;
  owned: boolean;
}
interface ResolvedRedirectPipeOutput {
  kind: "output";
  pipe: PipeWriter;
  toFd: 1 | 2 | "&";
  owned: boolean;
}

async function resolveRedirectPipe(
  redirect: Redirect,
  context: Context,
): Promise<ResolvedRedirectPipe | ExecuteResult> {
  function handleFileOpenError(outputPath: string, err: any) {
    return context.error(`failed opening file for redirect (${outputPath}). ${errorToString(err)}`);
  }

  let toFd: 1 | 2 | "&" | undefined;
  if (redirect.op.kind === "input") {
    const maybeFd = redirect.maybeFd;
    if (maybeFd != null && (maybeFd.kind !== "fd" || maybeFd.fd !== 0)) {
      return context.error(`only redirecting to stdin (0) is supported`);
    }
  } else {
    const resolved = resolveRedirectToFd(redirect, context);
    if (typeof resolved !== "number" && resolved !== "&") {
      return resolved;
    }
    toFd = resolved;
  }
  const { ioFile } = redirect;
  if (ioFile.kind === "fd") {
    switch (redirect.op.kind) {
      case "input": {
        if (ioFile.value === 0) {
          return {
            kind: "input",
            pipe: getStdinReader(context.stdin),
            owned: false,
          };
        } else if (ioFile.value === 1 || ioFile.value === 2) {
          return context.error(`redirecting stdout or stderr to a command input is not supported`);
        } else {
          const pipe = context.getFdReader(ioFile.value);
          if (pipe == null) {
            return context.error(`could not find fd reader: ${ioFile.value}`);
          } else {
            return {
              kind: "input",
              pipe,
              owned: true,
            };
          }
        }
      }
      case "output": {
        if (ioFile.value === 0) {
          return context.error(`redirecting output to stdin is not supported`);
        } else if (ioFile.value === 1) {
          return {
            kind: "output",
            pipe: context.stdout.inner,
            toFd: toFd!,
            owned: false,
          };
        } else if (ioFile.value === 2) {
          return {
            kind: "output",
            pipe: context.stderr.inner,
            toFd: toFd!,
            owned: false,
          };
        } else {
          const pipe = context.getFdWriter(ioFile.value);
          if (pipe == null) {
            return context.error(`could not find fd: ${ioFile.value}`);
          } else {
            return {
              kind: "output",
              pipe,
              toFd: toFd!,
              owned: true,
            };
          }
        }
      }
      default: {
        const _assertNever: never = redirect.op;
        throw new Error("not implemented redirect op.");
      }
    }
  } else if (ioFile.kind === "word") {
    const words = await evaluateWordParts(ioFile.value, context);
    if (context.signal.aborted) {
      return getAbortedResult();
    }
    // edge case that's not supported
    if (words.length === 0) {
      return context.error("redirect path must be 1 argument, but found 0");
    } else if (words.length > 1) {
      return context.error(
        `redirect path must be 1 argument, but found ${words.length} (${words.join(" ")}). `
          + `Did you mean to quote it (ex. "${words.join(" ")}")?`,
      );
    }

    switch (redirect.op.kind) {
      case "input": {
        if (words[0] === "/dev/null") {
          return {
            kind: "input",
            pipe: new NullPipeReader(),
            owned: false,
          };
        }
        const outputPath = path.isAbsolute(words[0]) ? words[0] : path.join(context.getCwd(), words[0]);
        try {
          const file = await open(outputPath, {
            read: true,
          });
          return {
            kind: "input",
            pipe: file,
            owned: true,
          };
        } catch (err) {
          return handleFileOpenError(outputPath, err);
        }
      }
      case "output": {
        if (words[0] === "/dev/null") {
          return {
            kind: "output",
            pipe: new NullPipeWriter(),
            toFd: toFd!,
            owned: false,
          };
        }
        const outputPath = path.isAbsolute(words[0]) ? words[0] : path.join(context.getCwd(), words[0]);
        try {
          const file = await open(outputPath, {
            write: true,
            create: true,
            append: redirect.op.value === "append",
            truncate: redirect.op.value !== "append",
          });
          return {
            kind: "output",
            pipe: file,
            toFd: toFd!,
            owned: true,
          };
        } catch (err) {
          return handleFileOpenError(outputPath, err);
        }
      }
      default: {
        const _assertNever: never = redirect.op;
        throw new Error("not implemented redirect op.");
      }
    }
  } else {
    const _assertNever: never = ioFile;
    throw new Error("not implemented redirect io file.");
  }
}

function getStdinReader(stdin: CommandPipeReader): Reader {
  if (stdin === "inherit") {
    return stdinStream;
  } else if (stdin === "null") {
    return new NullPipeReader();
  } else {
    return stdin;
  }
}

function resolveRedirectToFd(
  redirect: Redirect,
  context: Context,
): ExecuteResult | Promise<ExecuteResult> | 1 | 2 | "&" {
  const maybeFd = redirect.maybeFd;
  if (maybeFd == null) {
    return 1; // stdout
  }
  if (maybeFd.kind === "stdoutStderr") {
    return "&";
  }
  if (maybeFd.fd !== 1 && maybeFd.fd !== 2) {
    return context.error(`only redirecting to stdout (1) and stderr (2) is supported`);
  } else {
    return maybeFd.fd;
  }
}

function executeCommandInner(command: CommandInner, context: Context): Promise<ExecuteResult> {
  switch (command.kind) {
    case "simple":
      return executeSimpleCommand(command, context);
    case "subshell":
      return executeSubshell(command, context);
    default: {
      const _assertNever: never = command;
      throw new Error(`Not implemented: ${(command as CommandInner).kind}`);
    }
  }
}

async function executeSimpleCommand(command: SimpleCommand, parentContext: Context) {
  const hasEnvVars = command.envVars.length > 0;
  // only clone the context when prefix env assignments need an isolated scope;
  // command handlers cannot mutate `parentContext` directly through `CommandContext`
  const context = hasEnvVars ? parentContext.clone() : parentContext;
  try {
    // apply the prefix assignments to the clone so that later assignments and
    // the args can reference earlier ones (ex. `FOO=1 BAR=$FOO $(true)`), while
    // capturing the evaluated pairs in case the command word expands to nothing
    const assignments = hasEnvVars ? [] as { name: string; value: string }[] : undefined;
    if (hasEnvVars) {
      for (const envVar of command.envVars) {
        const value = await evaluateWord(envVar.value, context);
        context.setEnvVar(envVar.name, value);
        assignments!.push({ name: envVar.name, value });
      }
    }
    const commandArgs = await evaluateArgs(command.args, context);
    if (context.signal.aborted) {
      return getAbortedResult();
    }
    if (commandArgs.length === 0) {
      // the command word expanded to nothing (ex. `FOO=1 $(true)`), so per POSIX
      // the assignments affect the current execution environment exactly as a
      // bare `FOO=1` would. they become shell variables (not exported), matching
      // bash. (note: bash would also adopt the exit status of the last command
      // substitution here, but dax discards that separately and returns 0.)
      return {
        code: 0,
        changes: assignments != null
          ? assignments.map(({ name, value }) => ({ kind: "shellvar" as const, name, value }))
          : undefined,
      };
    }
    return await executeCommandArgs(commandArgs, context);
  } catch (err) {
    if (err instanceof ShellEvaluateError) {
      return context.error(err.code, err.message);
    } else {
      throw err;
    }
  }
}

function executeCommandArgs(commandArgs: string[], context: Context): Promise<ExecuteResult> {
  // a command that expanded to nothing (ex. `$(true)` or an interpolated
  // command with empty output) is a no-op like in other shells
  if (commandArgs.length === 0) {
    return Promise.resolve({ code: 0 });
  }
  // look for a registered command first
  const commandName = commandArgs.shift()!;
  const command = context.getCommand(commandName);
  if (command != null) {
    return Promise.resolve(command(context.asCommandContext(commandArgs)));
  }

  // fall back to trying to resolve the command on the fs
  const unresolvedCommand: UnresolvedCommand = {
    name: commandName,
    baseDir: context.getCwd(),
  };
  return executeUnresolvedCommand(unresolvedCommand, commandArgs, context);
}

const MAX_SHEBANG_DEPTH = 16;

async function executeUnresolvedCommand(
  unresolvedCommand: UnresolvedCommand,
  commandArgs: string[],
  context: Context,
  shebangDepth = 0,
): Promise<ExecuteResult> {
  const resolvedCommand = await resolveCommand(unresolvedCommand, context);
  if (resolvedCommand === false) {
    return await context.error(127, `dax: ${unresolvedCommand.name}: command not found`);
  }
  if (resolvedCommand.kind === "aborted") {
    return getAbortedResult();
  }
  if (resolvedCommand.kind === "shebang") {
    if (shebangDepth >= MAX_SHEBANG_DEPTH) {
      return await context.error(126, `dax: ${unresolvedCommand.name}: too many levels of shebang recursion`);
    }
    return executeUnresolvedCommand(
      resolvedCommand.command,
      [...resolvedCommand.args, ...commandArgs],
      context,
      shebangDepth + 1,
    );
  }
  const _assertIsPath: "path" = resolvedCommand.kind;
  return createExecutableCommand(resolvedCommand.path)(context.asCommandContext(commandArgs));
}

async function executeSubshell(subshell: Subshell, context: Context): Promise<ExecuteResult> {
  // run the body in an isolated clone so env, cwd, shell variable, and shell
  // option changes made inside the subshell are visible within it but do not
  // leak to the enclosing shell (POSIX subshell semantics)
  const result = await executeSequentialList(subshell, context.clone());
  // sub shells do not change the environment or cause an exit
  return { code: result.code };
}

type ResolvedCommand = ResolvedPathCommand | ResolvedShebangCommand | { kind: "aborted" } | false;

interface ResolvedPathCommand {
  kind: "path";
  path: string;
}

interface ResolvedShebangCommand {
  kind: "shebang";
  command: UnresolvedCommand;
  args: string[];
}

interface UnresolvedCommand {
  name: string;
  baseDir: string;
}

async function resolveCommand(unresolvedCommand: UnresolvedCommand, context: Context): Promise<ResolvedCommand> {
  if (unresolvedCommand.name.includes("/") || isWindows && unresolvedCommand.name.includes("\\")) {
    const absolutePath = path.isAbsolute(unresolvedCommand.name)
      ? unresolvedCommand.name
      : path.resolve(unresolvedCommand.baseDir, unresolvedCommand.name);
    // on Windows, this resolves `./foo` to `./foo.exe` when `./foo` itself
    // doesn't exist but an executable with a PATHEXT extension does
    const commandPath = await whichFromContext(absolutePath, context, {
      // scripts are run by reading their shebang, so they don't need to
      // be marked as executable. Don't bother checking for backwards
      // compatibility and to not cause needless build failures
      requireExecutable: false,
    });
    if (commandPath == null) {
      return false;
    }
    // only bother checking for a shebang when the path has a slash
    // in it because for global commands someone on Windows likely
    // won't have a script with a shebang in it on Windows
    const result = await getExecutableShebangFromPath(commandPath);
    if (result === false) {
      return false;
    } else if (result != null) {
      const args = await parseShebangArgs(result, context);
      if (context.signal.aborted) {
        return { kind: "aborted" };
      }
      if (args.length === 0 || args[0].length === 0) {
        throw new ShellEvaluateError(`dax: ${unresolvedCommand.name}: invalid shebang`, 126);
      }
      const name = args.shift()!;
      args.push(commandPath);
      return {
        kind: "shebang",
        command: {
          name,
          baseDir: path.dirname(commandPath),
        },
        args,
      };
    } else {
      const _assertUndefined: undefined = result;
      return {
        kind: "path",
        path: commandPath,
      };
    }
  }

  const commandPath = await whichFromContext(unresolvedCommand.name, context);
  if (commandPath == null) {
    return false;
  }
  return {
    kind: "path",
    path: commandPath,
  };
}

/** `RealEnvironment` extension used by `which` lookups. Adds a Deno
 * permission request hook so command resolution can read directories on
 * `PATH` without prompting per-entry. */
export class WhichEnv extends RealEnvironment {
  /** Requests read permission for the provided directory under Deno. */
  requestPermission(folderPath: string): void {
    // only relevant under Deno — Node has no permissions API
    // dnt-shim-ignore
    const denoGlobal = (globalThis as any).Deno;
    denoGlobal?.permissions?.requestSync?.({
      name: "read",
      path: folderPath,
    });
  }
}
/** Default `WhichEnv` instance reused across the library. */
export const whichRealEnv: WhichEnv = new WhichEnv();

export async function whichFromContext(commandName: string, context: {
  getVar(key: string): string | undefined;
}, options?: WhichOptions) {
  return await which(commandName, {
    isWindows,
    stat: whichRealEnv.stat,
    lstat: whichRealEnv.lstat,
    readLink: whichRealEnv.readLink,
    env(key) {
      return context.getVar(key);
    },
    requestPermission: whichRealEnv.requestPermission,
  }, options);
}

async function executePipeSequence(sequence: PipeSequence, context: Context): Promise<ExecuteResult> {
  // collect and validate all stages before spawning any command so an invalid
  // operator later in the pipeline doesn't orphan already-started stages
  const stages: { command: CommandNode; op: PipeSequenceOp | undefined }[] = [];
  let nextInner: PipelineInner | undefined = sequence;
  while (nextInner != null) {
    switch (nextInner.kind) {
      case "pipeSequence":
        if (nextInner.op !== "stdout" && nextInner.op !== "stdoutStderr") {
          const _assertNever: never = nextInner.op;
          return context.error(`not implemented pipe sequence op: ${nextInner.op}`);
        }
        stages.push({ command: nextInner.current, op: nextInner.op });
        nextInner = nextInner.next;
        break;
      case "command":
        stages.push({ command: nextInner, op: undefined });
        nextInner = undefined;
        break;
    }
  }

  const pipeController = new KillController();
  const signalLink = context.signal.linkChild(pipeController.signal);
  if (context.signal.aborted) {
    pipeController.kill();
  }

  const waitTasks: Promise<ExecuteResult>[] = [];
  let lastOutput = context.stdin;
  for (let i = 0; i < stages.length; i++) {
    const stage = stages[i];
    const isLast = i === stages.length - 1;
    const buffer = isLast ? undefined : new PipeSequencePipe();
    const pipeWriter = buffer != null ? new ShellPipeWriter("piped", buffer) : context.stdout;
    const newContext = stage.op === "stdoutStderr"
      ? context.withInner({
        stdout: pipeWriter,
        stderr: pipeWriter,
        stdin: lastOutput,
        signal: pipeController.signal,
      })
      : context.withInner({
        stdout: pipeWriter,
        stdin: lastOutput,
        signal: pipeController.signal,
      });
    // if one stage rejects, kill sibling stages so they don't keep running or
    // leak timers/processes while we wait for everything to settle
    const commandPromise = executeCommand(stage.command, newContext)
      .catch((err) => {
        pipeController.kill();
        throw err;
      })
      .finally(() => {
        buffer?.close();
      });
    waitTasks.push(commandPromise);
    if (buffer != null) {
      lastOutput = buffer;
    }
  }

  let results: ExecuteResult[];
  try {
    const settled = await Promise.allSettled(waitTasks);
    results = [];
    let firstError: unknown;
    let hasError = false;
    for (const outcome of settled) {
      if (outcome.status === "rejected") {
        if (!hasError) {
          hasError = true;
          firstError = outcome.reason;
        }
      } else {
        results.push(outcome.value);
      }
    }
    if (hasError) {
      throw firstError;
    }
  } finally {
    signalLink.unsubscribe();
  }

  // determine exit code based on pipefail option
  const shellOptions = context.getShellOptions();
  let exitCode: number;
  if (shellOptions.pipefail) {
    // with pipefail: return the rightmost non-zero exit code, or 0 if all succeeded
    exitCode = 0;
    for (let i = results.length - 1; i >= 0; i--) {
      const code = results[i].code;
      if (code !== 0) {
        exitCode = code;
        break;
      }
    }
  } else {
    // without pipefail: return the last command's exit code
    exitCode = results[results.length - 1].code;
  }

  return { code: exitCode };
}

async function parseShebangArgs(info: ShebangInfo, context: Context): Promise<string[]> {
  function throwUnsupported(): never {
    throw new Error("Unsupported shebang. Please report this as a bug.");
  }

  if (!info.stringSplit) {
    return [info.command];
  }

  // todo: move shebang parsing into deno_task_shell and investigate actual shebang parsing behaviour
  const command = parseCommand(info.command);
  if (command.items.length !== 1) {
    throwUnsupported();
  }
  const item = command.items[0];
  if (item.sequence.kind !== "pipeline" || item.isAsync) {
    throwUnsupported();
  }
  const sequence = item.sequence;
  if (sequence.negated) {
    throwUnsupported();
  }
  if (sequence.inner.kind !== "command" || sequence.inner.redirect != null) {
    throwUnsupported();
  }
  const innerCommand = sequence.inner.inner;
  if (innerCommand.kind !== "simple") {
    throwUnsupported();
  }
  if (innerCommand.envVars.length > 0) {
    throwUnsupported();
  }
  return await evaluateArgs(innerCommand.args, context);
}

async function evaluateArgs(args: Word[], context: Context) {
  const result = [];
  for (const arg of args) {
    result.push(...await evaluateWordParts(arg, context));
  }
  return result;
}

async function evaluateWord(word: Word, context: Context) {
  const result = await evaluateWordParts(word, context);
  return result.join(" ");
}

async function evaluateWordParts(wordParts: WordPart[], context: Context) {
  if (!hasBracePart(wordParts)) {
    return await evaluateWordPartsInner(wordParts, context, false);
  }
  // brace alternatives are expanded first into a list of brace-free part
  // lists (one per cartesian-product combination), then each is evaluated
  const result: string[] = [];
  for (const expanded of expandBraces(wordParts)) {
    result.push(...await evaluateWordPartsInner(expanded, context, false));
  }
  return result;
}

function hasBracePart(parts: WordPart[]): boolean {
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].kind === "brace") {
      return true;
    }
  }
  return false;
}

// expands a flat list of word parts containing any number of brace
// alternatives into a list of brace-free part lists, one per
// cartesian-product combination of the alternatives (mirrors
// deno_task_shell's `expand_braces`)
function expandBraces(parts: WordPart[]): WordPart[][] {
  let results: WordPart[][] = [[]];
  for (const part of parts) {
    if (part.kind === "brace") {
      const expanded = part.value.flatMap((word) => expandBraces(word));
      if (expanded.length === 0) {
        continue;
      }
      const next: WordPart[][] = [];
      for (const prefix of results) {
        for (const alt of expanded) {
          next.push([...prefix, ...alt]);
        }
      }
      results = next;
    } else {
      for (const r of results) {
        r.push(part);
      }
    }
  }
  return results;
}

async function evaluateWordPartsInner(wordParts: WordPart[], context: Context, quoted: boolean) {
  function hasGlobChar(text: string, questionGlob: boolean) {
    for (let i = 0; i < text.length; i++) {
      switch (text[i]) {
        case "?":
          if (questionGlob) return true;
          break;
        case "*":
        case "[":
          return true;
        default:
          break;
      }
    }
    return false;
  }

  function textPartsToString(textParts: TextPart[]) {
    return textParts.map((p) => p.value).join("");
  }

  async function evaluateWordText(
    textParts: TextPart[],
    isQuoted: boolean,
  ) {
    const questionGlob = context.getShellOptions().questionGlob;
    if (!isQuoted && textParts.some((part) => part.kind === "text" && hasGlobChar(part.value, questionGlob))) {
      let currentText = "";
      const globEscapeChar = isWindows ? "`" : "\\";
      for (const textPart of textParts) {
        switch (textPart.kind) {
          case "quoted":
            for (let i = 0; i < textPart.value.length; i++) {
              const char = textPart.value[i];
              switch (char) {
                case "?":
                case "*":
                case "[":
                case "]":
                case "{":
                case "}":
                case globEscapeChar:
                  // escape because it was quoted
                  currentText += `${globEscapeChar}${char}`;
                  break;
                default:
                  currentText += char;
                  break;
              }
            }
            break;
          case "text": {
            // escape literal globEscapeChar (`\` on POSIX, `` ` `` on Windows)
            // before introducing escapes for `[[]`, `[]]`, `?`, `{`, or `}` so
            // existing escape chars in unquoted text (e.g. from variable
            // expansion) don't double-escape and re-enable glob/brace syntax
            const rawText = textPart.value.replaceAll(globEscapeChar, `${globEscapeChar}${globEscapeChar}`);
            const textPartValue = rawText
              .replaceAll("[]]", `${globEscapeChar}]`)
              .replaceAll("[[]", `${globEscapeChar}[`);
            for (let i = 0; i < textPartValue.length; i++) {
              const char = textPartValue[i];
              switch (char) {
                case "?":
                  if (!questionGlob) {
                    currentText += `${globEscapeChar}${char}`;
                  } else {
                    currentText += char;
                  }
                  break;
                case "{":
                case "}":
                  currentText += `${globEscapeChar}${char}`;
                  break;
                default:
                  currentText += char;
                  break;
              }
            }
            break;
          }
          default: {
            const _assertNever: never = textPart;
            break;
          }
        }
      }
      const cwd = context.getCwd();
      const shellOptions = context.getShellOptions();
      const isAbsolute = path.isAbsolute(currentText);

      // pass relative patterns directly with `root: cwd` so glob metacharacters
      // in `cwd` itself (e.g. `[id]`) are not interpreted as pattern syntax
      const entries = await Array.fromAsync(expandGlob(currentText, {
        // be the same on all operating systems
        caseInsensitive: true,
        followSymlinks: false,
        globstar: shellOptions.globstar,
        root: cwd,
        includeDirs: false,
      }));
      // sort so output is deterministic across runtimes / filesystems (matches bash)
      entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      if (entries.length === 0) {
        if (shellOptions.failglob) {
          // failglob - error when set
          const displayPattern = isAbsolute ? currentText : path.join(cwd, currentText);
          throw new ShellEvaluateError(
            `glob: no matches found '${displayPattern}' (run \`shopt -u failglob\` to pass unmatched glob patterns literally)`,
          );
        } else if (shellOptions.nullglob) {
          // nullglob - return empty array (pattern expands to nothing)
          return [];
        } else {
          // default bash behavior - return pattern literally
          return [textPartsToString(textParts)];
        }
      }
      if (isAbsolute) {
        return entries.map((e) => e.path);
      } else {
        return entries.map((e) => path.relative(cwd, e.path));
      }
    } else {
      return [textPartsToString(textParts)];
    }
  }

  // not implemented mostly, and copying from deno_task_shell
  const result: string[] = [];
  let currentText: TextPart[] = [];
  for (const stringPart of wordParts) {
    let evaluationResult: string | undefined = undefined;
    switch (stringPart.kind) {
      case "text":
        currentText.push(stringPart);
        break;
      case "variable":
        evaluationResult = context.getVar(stringPart.value); // value is name
        break;
      case "quoted": {
        const text = (await evaluateWordPartsInner(stringPart.value, context, true)).join(" ");
        currentText.push({
          kind: "quoted",
          value: text,
        });
        continue;
      }
      case "tilde": {
        const envVarName = isWindows ? "USERPROFILE" : "HOME";
        const homeDirEnv = context.getVar(envVarName);
        if (homeDirEnv == null) {
          throw new Error(`Failed resolving home directory for tilde expansion ('${envVarName}' env var not set).`);
        }
        // treat expanded home dir as literal (no word-splitting on spaces like
        // Windows `USERPROFILE` and no glob expansion on metacharacters)
        currentText.push({
          kind: "quoted",
          value: homeDirEnv,
        });
        continue;
      }
      case "command":
        evaluationResult = await evaluateCommandSubstitution(stringPart.value, context);
        break;
      case "commandRef":
        evaluationResult = await evaluateCommandRef(stringPart.id, context);
        break;
      case "brace":
        // brace parts are expanded by `expandBraces` before we ever reach here
        throw new Error("brace parts must be expanded before evaluation");
    }

    if (evaluationResult != null) {
      if (quoted) {
        currentText.push({
          kind: "quoted",
          value: evaluationResult,
        });
      } else {
        const trimmed = evaluationResult.trim();
        if (trimmed.length === 0) {
          // whitespace-only expansion still separates adjacent text parts
          if (evaluationResult.length > 0 && currentText.length > 0) {
            result.push(...await evaluateWordText(currentText, quoted));
            currentText = [];
          }
        } else {
          const startsWithWhitespace = /^\s/.test(evaluationResult);
          const endsWithWhitespace = /\s$/.test(evaluationResult);
          if (startsWithWhitespace && currentText.length > 0) {
            result.push(...await evaluateWordText(currentText, quoted));
            currentText = [];
          }
          const tokens = trimmed.split(/\s+/);
          currentText.push({ kind: "text", value: tokens[0] });
          if (tokens.length > 1) {
            result.push(...await evaluateWordText(currentText, quoted));
            for (let i = 1; i < tokens.length - 1; i++) {
              result.push(...await evaluateWordText([{ kind: "text", value: tokens[i] }], quoted));
            }
            currentText = [{ kind: "text", value: tokens[tokens.length - 1] }];
          }
          if (endsWithWhitespace) {
            result.push(...await evaluateWordText(currentText, quoted));
            currentText = [];
          }
        }
      }
    }
  }
  if (currentText.length !== 0) {
    result.push(...await evaluateWordText(currentText, quoted));
  }
  return result;
}

async function evaluateCommandSubstitution(list: SequentialList, context: Context): Promise<string> {
  const buffer = new Buffer();
  const subContext = context.withInner({
    stdout: new ShellPipeWriter("piped", buffer),
  });
  await executeSequentialList(list, subContext);
  const text = textDecoder.decode(buffer.bytes({ copy: false }));
  return text.replace(/\s+/g, " ").trim();
}

async function evaluateCommandRef(id: number, context: Context): Promise<string> {
  const invoker = context.getCommandRefInvoker(id);
  if (invoker == null) {
    throw new ShellEvaluateError(`failed resolving interpolated command with id ${id}`);
  }
  let result: CommandRefResult;
  try {
    result = await invoker({
      stderr: context.stderr,
      signal: context.signal,
    });
  } catch (err) {
    throw new ShellEvaluateError(`failed evaluating interpolated command. ${errorToString(err)}`);
  }
  if (result.kind === "failure") {
    throw new ShellEvaluateError(result.message, result.code);
  }
  // normalize whitespace the same way as command substitution
  return result.text.replace(/\s+/g, " ").trim();
}

function isDisposable(value: unknown): value is Disposable {
  return value != null && typeof (value as any)[Symbol.dispose] === "function";
}

function isAsyncDisposable(value: unknown): value is AsyncDisposable {
  return value != null && typeof (value as any)[Symbol.asyncDispose] === "function";
}

const noopDisposable: Disposable = {
  [Symbol.dispose]() {
    // do nothing
  },
};
