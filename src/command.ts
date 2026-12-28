import { FsFileWrapper, Path } from "@david/path";
import { staticText } from "@david/console-static-text";
import * as colors from "@std/fmt/colors";
import { Buffer } from "@std/io/buffer";
import { readerFromStreamReader } from "@std/io/reader-from-stream-reader";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { CommandHandler } from "./commandHandler.ts";
import { catCommand } from "./commands/cat.ts";
import { cdCommand } from "./commands/cd.ts";
import { cpCommand, mvCommand } from "./commands/cpMv.ts";
import { echoCommand } from "./commands/echo.ts";
import { exitCommand } from "./commands/exit.ts";
import { exportCommand } from "./commands/export.ts";
import { mkdirCommand } from "./commands/mkdir.ts";
import { printEnvCommand } from "./commands/printenv.ts";
import { pwdCommand } from "./commands/pwd.ts";
import { rmCommand } from "./commands/rm.ts";
import { setCommand } from "./commands/set.ts";
import { shoptCommand } from "./commands/shopt.ts";
import { sleepCommand } from "./commands/sleep.ts";
import { testCommand } from "./commands/test.ts";
import { touchCommand } from "./commands/touch.ts";
import { unsetCommand } from "./commands/unset.ts";
import { whichCommand } from "./commands/which.ts";
import {
  Box,
  type Delay,
  delayToMs,
  errorToString,
  getRealEnvVars,
  isWindows,
  LoggerTreeBox,
  symbols,
} from "./common.ts";
import { open } from "./fsFile.ts";
import type { ProcessTracker } from "./processTracker.ts";
import type { Signal } from "./signal.ts";
import {
  shouldPipeInheritedStdio,
  stderr as stderrStream,
  stderrAsyncWriter,
  stdout as stdoutStream,
  stdoutAsyncWriter,
} from "./streams.ts";
import { ByteRingBuffer } from "./byteRingBuffer.ts";
import {
  type AwaitableReadable,
  CapturingBufferWriter,
  CapturingBufferWriterSync,
  DEFAULT_ERROR_TAIL_BYTES,
  ErrorTailCaptureWriter,
  ErrorTailCaptureWriterSync,
  type ErrorTailOptions,
  InheritStaticTextBypassWriter,
  InheritTailWriter,
  type InheritTailWriterOptions,
  isStderrTty,
  NullPipeWriter,
  PipedBuffer,
  type Reader,
  type ShellPipeReaderKind,
  ShellPipeWriter,
  type ShellPipeWriterKind,
  type TailDisplayOptions,
  type Writer,
  type WriterSync,
} from "./pipes.ts";
import {
  type CommandRefInvoker,
  commandRefSentinel,
  parseCommand,
  replaceCommandRefSentinels,
  replaceCommandRefSentinelsInText,
  type SequentialList,
  ShellEvaluateError,
  type ShellOptionsState,
  spawn,
  type StreamFdReaderOpts,
  type StreamFdReaderStderr,
} from "./shell.ts";
import { StreamFds } from "./shell.ts";

type BufferStdio = "inherit" | "null" | "streamed" | Buffer;

/** Identifies one of the standard output streams of a command, or both
 * of them when combined. */
export type StreamKind = "stdout" | "stderr" | "combined";

class Deferred<T> {
  #create: (signal: KillSignal) => T | Promise<T>;
  constructor(create: (signal: KillSignal) => T | Promise<T>) {
    this.#create = create;
  }

  create(signal: KillSignal) {
    return this.#create(signal);
  }
}

interface ShellPipeWriterKindWithOptions {
  kind: ShellPipeWriterKind;
  options?: StreamPipeOptions;
}

export interface CommandBuilderStateCommand {
  text: string;
  fds: StreamFds | undefined;
  /** Command builders interpolated into the template literal, keyed by the
   * id found in their sentinel within the text. */
  commandRefs?: Map<number, CommandBuilder> | undefined;
  /** Command builders interpolated into an input redirect position, keyed by
   * the stream fd their output is wired to (ex. `` $`cat < ${$`echo 1`}` ``).
   *
   * Display-only: the executed text keeps the `<&<fd>` form that wires the fd
   * reader; this map lets the display path rewrite that back to a readable
   * `< $(...)`.
   */
  redirectCommandRefs?: Map<number, CommandBuilder> | undefined;
}

type DeferredStdinResource =
  | { stream: ReadableStream<Uint8Array>; dispose?: () => void | Promise<void> }
  | { reader: Reader; dispose?: () => void | Promise<void> };

interface CommandBuilderState {
  command: Readonly<CommandBuilderStateCommand> | undefined;
  stdin:
    | "inherit"
    | "null"
    | Box<Reader | ReadableStream<Uint8Array> | "consumed">
    | Deferred<ReadableStream<Uint8Array> | Reader | DeferredStdinResource>;
  combinedStdoutStderr: boolean;
  stdout: Readonly<ShellPipeWriterKindWithOptions>;
  stderr: Readonly<ShellPipeWriterKindWithOptions>;
  tailDisplay: false | Readonly<TailDisplayOptions>;
  errorTail: false | Readonly<ErrorTailOptions>;
  noThrow: boolean | readonly number[];
  env: Readonly<Record<string, string | undefined>>;
  commands: Readonly<Record<string, CommandHandler>>;
  cwd: string | undefined;
  clearEnv: boolean;
  exportEnv: boolean;
  printCommand: boolean;
  printCommandLogger: LoggerTreeBox;
  timeout: number | undefined;
  signals: readonly (KillSignal | AbortSignal)[] | undefined;
  processTracker: ProcessTracker | undefined;
  encoding: string | undefined;
  shellOptions: Readonly<Partial<ShellOptionsState>>;
  beforeCommand: readonly BeforeCommandCallback[] | undefined;
  beforeCommandSync: readonly BeforeCommandSyncCallback[] | undefined;
}

/** Synchronous variant of {@link BeforeCommandCallback}. Receives the current
 * builder and returns a (possibly modified) builder synchronously, or returns
 * nothing for a no-op.
 *
 * Unlike {@link BeforeCommandCallback}, this runs even on the `.spawn()` path
 * since no async work is involved.
 */
export type BeforeCommandSyncCallback = (
  builder: CommandBuilder,
) => CommandBuilder | void;

/** Callback invoked before a command is spawned.
 *
 * Receives the current builder and may return a (possibly modified) builder
 * to use for the spawn. Returning the builder unchanged — or returning
 * nothing — is a no-op.
 *
 * The builder passed to the callback is wrapped in a Proxy that hides its
 * `.then`, so it isn't detected as a thenable by the JavaScript Promise
 * machinery. That makes it safe to `return builder.env(...)` from an `async`
 * function without the runtime recursively unwrapping the thenable and
 * triggering a spawn. Methods like `.env(...)` that return a new builder
 * return another such wrapped Proxy.
 *
 * The return type is loose because TypeScript infers the async return type
 * by following `PromiseLike` (the same logic the runtime uses), so e.g.
 * `async b => b.env(...)` is inferred as `Promise<CommandResult>`.
 */
export type BeforeCommandCallback = (
  builder: CommandBuilder,
) =>
  | CommandBuilder
  | { commandBuilder: CommandBuilder }
  | Promise<CommandBuilder>
  | Promise<{ commandBuilder: CommandBuilder }>
  | Promise<CommandResult>
  | void
  | Promise<void>;

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();
const defaultInheritWriter: Readonly<ShellPipeWriterKindWithOptions> = Object.freeze({
  kind: "inherit",
});
const emptyEnv: Readonly<Record<string, string | undefined>> = Object.freeze({});
const emptyShellOptions: Readonly<Partial<ShellOptionsState>> = Object.freeze({});
const builtInCommands: Readonly<Record<string, CommandHandler>> = Object.freeze(
  Object.assign(Object.create(null), {
    cd: cdCommand,
    printenv: printEnvCommand,
    echo: echoCommand,
    cat: catCommand,
    exit: exitCommand,
    export: exportCommand,
    set: setCommand,
    shopt: shoptCommand,
    sleep: sleepCommand,
    test: testCommand,
    rm: rmCommand,
    mkdir: mkdirCommand,
    cp: cpCommand,
    mv: mvCommand,
    pwd: pwdCommand,
    touch: touchCommand,
    true: () => ({ code: 0 }),
    false: () => ({ code: 1 }),
    // POSIX null command: discards its arguments and always exits 0
    ":": () => ({ code: 0 }),
    unset: unsetCommand,
    which: whichCommand,
  }),
);

// handoff slot so internal clones bypass creating and discarding default state
// while keeping `new CommandBuilder()` a zero-arg public constructor
let nextBuilderState: Readonly<CommandBuilderState> | undefined;

/** @internal */
export const getRegisteredCommandNamesSymbol: unique symbol = Symbol();
/** @internal */
export const setCommandTextStateSymbol: unique symbol = Symbol();

// module-private accessors assigned in the class's static block so they
// can reach the private members
/** @internal */
export let getCommandBuilderState: (builder: CommandBuilder) => Readonly<CommandBuilderState>;
// replaces the builder's signal list with a single linked signal so
// `ownSignals` aren't attached a second time when spawned
let commandBuilderWithSignal: (builder: CommandBuilder, signal: KillSignal) => CommandBuilder;
// like `.spawn()`, but resolves async `beforeCommand` hooks first instead of
// throwing when any are registered (the child is wrapped because it's itself
// a promise and would otherwise be awaited by the caller's `await`)
let spawnCommandBuilderAsync: (builder: CommandBuilder) => Promise<{ child: CommandChild }>;
let resolveCommandBuilderState: (builder: CommandBuilder) => Promise<Readonly<CommandBuilderState>>;
// reads back the signal that caused an abort from the private state, assigned
// in KillSignal's static block so it can reach the private member
let getAbortedSignalOf: (signal: KillSignal) => Signal | undefined;

/** Gets the signal that caused a `KillSignal`'s abort, or `undefined` if it
 * is not aborted.
 *
 * @internal
 */
export function getAbortedSignal(signal: KillSignal): Signal | undefined {
  return getAbortedSignalOf(signal);
}

/**
 * Underlying builder API for executing commands.
 *
 * This is what `$` uses to execute commands. Using this provides
 * a way to provide a raw text command or an array of arguments.
 *
 * Command builders are immutable where each method call creates
 * a new command builder.
 *
 * ```ts
 * const builder = new CommandBuilder()
 *  .cwd("./src")
 *  .command("echo $MY_VAR");
 *
 * // outputs 5
 * console.log(await builder.env("MY_VAR", "5").text());
 * // outputs 6
 * console.log(await builder.env("MY_VAR", "6").text());
 * ```
 */
export class CommandBuilder implements PromiseLike<CommandResult> {
  static {
    getCommandBuilderState = (builder) => builder.#state;
    commandBuilderWithSignal = (builder, signal) =>
      builder.#newWithState((state) => {
        state.signals = [signal];
      });
    spawnCommandBuilderAsync = async (builder) => ({
      child: parseAndSpawnCommand(await builder.#resolveStateForSpawn()),
    });
    resolveCommandBuilderState = (builder) => builder.#resolveStateForSpawn();
  }

  #state: Readonly<CommandBuilderState>;

  constructor() {
    if (nextBuilderState !== undefined) {
      this.#state = nextBuilderState;
      nextBuilderState = undefined;
    } else {
      this.#state = createDefaultCommandBuilderState();
    }
  }

  static #fromState(state: Readonly<CommandBuilderState>): CommandBuilder {
    nextBuilderState = state;
    try {
      return new CommandBuilder();
    } finally {
      nextBuilderState = undefined;
    }
  }

  #getClonedState(): CommandBuilderState {
    // sub-objects (`commands`, `env`, `shellOptions`, `stdout`, `stderr`, etc.)
    // are immutable and replaced copy-on-write by the methods that modify them;
    // `printCommandLogger` creates a child node so `setPrintCommandLogger()`
    // mutations propagate only downward
    return {
      ...this.#state,
      printCommandLogger: this.#state.printCommandLogger.createChild(),
    };
  }

  #newWithState(action: (state: CommandBuilderState) => void): CommandBuilder {
    const state = this.#getClonedState();
    action(state);
    return CommandBuilder.#fromState(state);
  }

  /** Spawns the command and returns a promise resolving to the command result.
   *
   * Allows awaiting a `CommandBuilder` directly without calling `.spawn()`.
   */
  then<TResult1 = CommandResult, TResult2 = never>(
    onfulfilled?: ((value: CommandResult) => TResult1 | PromiseLike<TResult1>) | null | undefined,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null | undefined,
  ): PromiseLike<TResult1 | TResult2> {
    // capture the caller's stack here — after we enter the async executor in
    // parseAndSpawnCommand, the awaiter's frame is no longer reachable from
    // the thrown error's async chain.
    const callerStack = captureCallerStack(this.then);
    return this.#resolveStateForSpawn()
      .then((state) => {
        try {
          return parseAndSpawnCommand(state, callerStack);
        } catch (err) {
          // a synchronous throw (ex. no command set) must still reach
          // `onrejected` below — rethrowing inside the callback rejects the
          // chained promise, whereas the previous
          // `parseAndSpawnCommand(...).then(onfulfilled).catch(onrejected)`
          // shape never attached the handlers, leaving awaiters hanging
          attachCallerStack(err, callerStack);
          throw err;
        }
      })
      .then(onfulfilled, onrejected);
  }

  /**
   * Explicit way to spawn a command.
   *
   * This is an alias for awaiting the command builder or calling `.then(...)`
   */
  spawn(): CommandChild {
    if (this.#state.beforeCommand != null && this.#state.beforeCommand.length > 0) {
      throwBeforeCommandSpawnError();
    }
    // store a snapshot of the current command
    // in case someone wants to spawn multiple
    // commands with different state
    const callerStack = captureCallerStack(this.spawn);
    const state = this.#runSyncHooks();
    if (state.beforeCommand != null && state.beforeCommand.length > 0) {
      throwBeforeCommandSpawnError();
    }
    return parseAndSpawnCommand(state, callerStack);
  }

  #runSyncHooks(): Readonly<CommandBuilderState> {
    const callbacks = this.#state.beforeCommandSync;
    if (callbacks == null || callbacks.length === 0) {
      return this.#state;
    }
    let builder: CommandBuilder = this.#newWithState((state) => {
      state.beforeCommandSync = undefined;
    });
    for (const cb of callbacks) {
      const result = cb(builder);
      if (result instanceof CommandBuilder) {
        builder = result;
      }
    }
    return builder.#state;
  }

  async #resolveStateForSpawn(): Promise<Readonly<CommandBuilderState>> {
    // run sync hooks first (registration order within their kind), then async
    const syncCallbacks = this.#state.beforeCommandSync;
    let builder: CommandBuilder = syncCallbacks != null && syncCallbacks.length > 0
      ? CommandBuilder.#fromState(this.#runSyncHooks())
      : this;
    const callbacks = builder.#state.beforeCommand;
    if (callbacks == null || callbacks.length === 0) {
      return builder.#state;
    }
    // strip the hooks before running them so the builder passed to each callback
    // can't accidentally recurse by appending to its own beforeCommand list
    builder = builder.#newWithState((state) => {
      state.beforeCommand = undefined;
    });
    for (const cb of callbacks) {
      // wrap in a non-thenable Proxy so `return builder.env(...)` from an
      // async callback isn't unwrapped (and re-spawned) by Promise machinery
      const proxy = wrapCommandBuilderNonThenable(builder);
      const result = (await (cb(proxy) as any)) as unknown;
      builder = unwrapCommandBuilder(result) ?? builder;
    }
    return builder.#state;
  }

  /**
   * Register a command.
   */
  registerCommand(command: string, handleFn: CommandHandler): CommandBuilder {
    validateCommandName(command);
    return this.#newWithState((state) => {
      const next: Record<string, CommandHandler> = Object.assign(Object.create(null), state.commands);
      next[command] = handleFn;
      state.commands = next;
    });
  }

  /**
   * Register multilple commands.
   */
  registerCommands(commands: Record<string, CommandHandler>): CommandBuilder {
    const keys = Object.keys(commands);
    if (keys.length === 0) {
      return this;
    }
    for (const key of keys) {
      validateCommandName(key);
    }
    return this.#newWithState((state) => {
      const next: Record<string, CommandHandler> = Object.assign(Object.create(null), state.commands);
      for (const key of keys) {
        next[key] = commands[key];
      }
      state.commands = next;
    });
  }

  /**
   * Unregister a command.
   */
  unregisterCommand(command: string): CommandBuilder {
    return this.#newWithState((state) => {
      const next: Record<string, CommandHandler> = Object.assign(Object.create(null), state.commands);
      delete next[command];
      state.commands = next;
    });
  }

  /** Sets the raw command to execute. */
  command(command: string | string[]): CommandBuilder {
    return this.#newWithState((state) => {
      if (command instanceof Array) {
        command = command.map(escapeArg).join(" ");
      }
      assertNoNullChar(command, "Command text");
      state.command = {
        text: command,
        fds: undefined,
        commandRefs: undefined,
        redirectCommandRefs: undefined,
      };
    });
  }

  /** The command should not throw for the provided non-zero exit codes. */
  noThrow(exclusionExitCode: number, ...additional: number[]): CommandBuilder;
  /** The command should not throw when it fails or times out. */
  noThrow(value?: boolean): CommandBuilder;
  noThrow(value?: boolean | number, ...additional: number[]): CommandBuilder {
    return this.#newWithState((state) => {
      if (typeof value === "boolean" || value == null) {
        state.noThrow = value ?? true;
      } else {
        state.noThrow = [value, ...additional];
      }
    });
  }

  /** Registers a callback that runs just before each command is spawned.
   *
   * The callback receives the current builder and may return a (possibly
   * modified) builder to use for the spawn. Useful for asynchronously
   * resolving values such as auth tokens or env vars.
   *
   * ```ts
   * $`./build.sh`.beforeCommand(async (builder) => {
   *   return builder.env("AUTH_TOKEN", await getAccessToken());
   * });
   * ```
   *
   * Multiple `.beforeCommand(...)` calls compose: each registered callback runs
   * in the order it was added, with the builder produced by the previous one.
   *
   * The builder passed to the callback is in a special "passthrough" mode so
   * its `.then(...)` resolves with the builder itself (instead of spawning) —
   * this is what makes `return builder.env(...)` from an `async` function
   * safe. If you construct a fresh `new CommandBuilder()` inside the callback,
   * return it as `{ commandBuilder: ... }` to avoid an accidental spawn.
   *
   * Hooks are only resolved when the builder is awaited (or `.then()` is
   * called). Calling `.spawn()` on a builder with registered hooks throws.
   */
  beforeCommand(callback: BeforeCommandCallback): CommandBuilder {
    return this.#newWithState((state) => {
      state.beforeCommand = state.beforeCommand == null ? [callback] : [...state.beforeCommand, callback];
    });
  }

  /** Synchronous variant of {@link beforeCommand}. Unlike `.beforeCommand`,
   * sync hooks also run on the `.spawn()` path, so they're suitable when you
   * need streaming via `.spawn().stdout()` etc.
   *
   * The callback must return synchronously (`CommandBuilder` or nothing). The
   * thenable-unwrapping concern doesn't apply here because the return value
   * never passes through Promise machinery — `return builder.env(...)` is just
   * a function return.
   *
   * ```ts
   * const child = $`./build.sh`
   *   .beforeCommandSync((builder) => builder.env("BUILD_ID", crypto.randomUUID()))
   *   .spawn();
   * ```
   *
   * Sync hooks always run before async hooks during a single resolution pass.
   */
  beforeCommandSync(callback: BeforeCommandSyncCallback): CommandBuilder {
    return this.#newWithState((state) => {
      state.beforeCommandSync = state.beforeCommandSync == null ? [callback] : [...state.beforeCommandSync, callback];
    });
  }

  /** Sets the signal that will be passed to all commands
   * created with this command builder.
   *
   * Accepts a `KillSignal` or a standard `AbortSignal`. When an
   * `AbortSignal` is provided it is internally bridged to a
   * `KillSignal` that sends `SIGTERM` on abort.
   */
  signal(signal: KillSignal | AbortSignal): CommandBuilder {
    return this.#newWithState((state) => {
      state.signals = state.signals == null ? [signal] : [...state.signals, signal];
    });
  }

  /** Attaches a `ProcessTracker` for observing the OS processes spawned
   * by this command while it executes (see {@link ProcessTracker}). */
  processTracker(processTracker: ProcessTracker): CommandBuilder {
    return this.#newWithState((state) => {
      state.processTracker = processTracker;
    });
  }

  /**
   * Whether to capture a combined buffer of both stdout and stderr.
   *
   * This will set both stdout and stderr to "piped" if not already "piped"
   * or "inheritPiped".
   */
  captureCombined(value = true): CommandBuilder {
    return this.#newWithState((state) => {
      state.combinedStdoutStderr = value;
      if (value) {
        if (state.stdout.kind !== "piped" && state.stdout.kind !== "inheritPiped") {
          state.stdout = { kind: "piped", options: state.stdout.options };
        }
        if (state.stderr.kind !== "piped" && state.stderr.kind !== "inheritPiped") {
          state.stderr = { kind: "piped", options: state.stderr.options };
        }
      }
    });
  }

  /**
   * Sets the stdin to use for the command.
   *
   * @remarks If multiple launches of a command occurs, then stdin will only be
   * read from the first consumed reader or readable stream and error otherwise.
   * For this reason, if you are setting stdin to something other than "inherit" or
   * "null", then it's recommended to set this each time you spawn a command.
   */
  stdin(reader: ShellPipeReaderKind): CommandBuilder {
    return this.#newWithState((state) => {
      if (reader === "inherit" || reader === "null") {
        state.stdin = reader;
      } else if (reader instanceof Uint8Array) {
        state.stdin = new Deferred(() => new Buffer(reader));
      } else if (reader instanceof Path) {
        state.stdin = new Deferred(async () => {
          const file = await open(reader.toString(), { read: true });
          return {
            reader: file,
            dispose() {
              file.close();
            },
          };
        });
      } else if (reader instanceof CommandBuilder) {
        const upstreamBuilder = unwrapCommandBuilder(reader) ?? reader;
        state.stdin = new Deferred(async (signal) => {
          const linked = linkInterpolatedCommandSignals(upstreamBuilder, signal);
          let child: CommandChild | undefined;
          let stream: ReadableStream<Uint8Array>;
          try {
            ({ child } = await spawnCommandBuilderAsync(linked.builder.stdout("piped")));
            stream = child.stdout();
          } catch (err) {
            linked.unsubscribe();
            if (child != null) {
              // child spawned but its stdout can't be streamed (e.g.
              // captureCombined), so kill and reap it before surfacing the error
              child.kill();
              try {
                await child;
              } catch {
                // ignore
              }
            }
            throw err;
          }
          const spawnedChild = child;
          return {
            stream,
            async dispose() {
              linked.unsubscribe();
              // streamReader.cancel() already signals the child when the stream
              // was still open; wait for it to finish cleanly
              try {
                await spawnedChild;
              } catch {
                // ignore — upstream was killed because downstream finished
              }
            },
          };
        });
      } else if (isAwaitableReadable(reader)) {
        const awaitable = reader;
        state.stdin = new Deferred(async () => {
          const body = await awaitable;
          if (!(body?.readable instanceof ReadableStream)) {
            throw new TypeError(
              "When passing an awaitable to stdin, the resolved value must have a `readable` ReadableStream.",
            );
          }
          return body.readable;
        });
      } else {
        state.stdin = new Box(reader);
      }
    });
  }

  /**
   * Sets the stdin string to use for a command.
   *
   * @remarks See the remarks on stdin. The same applies here.
   */
  stdinText(text: string): CommandBuilder {
    return this.stdin(textEncoder.encode(text));
  }

  /** Set the stdout kind. */
  stdout(kind: ShellPipeWriterKind): CommandBuilder;
  /** Set the stdout to pipe to the provided WritableStream with optional pipe options. */
  stdout(kind: WritableStream<Uint8Array>, options?: StreamPipeOptions): CommandBuilder;
  stdout(kind: ShellPipeWriterKind, options?: StreamPipeOptions): CommandBuilder {
    return this.#newWithState((state) => {
      if (state.combinedStdoutStderr && kind !== "piped" && kind !== "inheritPiped") {
        throw new TypeError(
          "Cannot set stdout's kind to anything but 'piped' or 'inheritPiped' when combined is true.",
        );
      }
      if (options?.signal != null) {
        // not sure what this would mean
        throw new TypeError("Setting a signal for a stdout WritableStream is not yet supported.");
      }
      state.stdout = {
        kind,
        options,
      };
    });
  }

  /** Set the stderr kind. */
  stderr(kind: ShellPipeWriterKind): CommandBuilder;
  /** Set the stderr to pipe to the provided WritableStream with optional pipe options. */
  stderr(kind: WritableStream<Uint8Array>, options?: StreamPipeOptions): CommandBuilder;
  stderr(kind: ShellPipeWriterKind, options?: StreamPipeOptions): CommandBuilder {
    return this.#newWithState((state) => {
      if (state.combinedStdoutStderr && kind !== "piped" && kind !== "inheritPiped") {
        throw new TypeError(
          "Cannot set stderr's kind to anything but 'piped' or 'inheritPiped' when combined is true.",
        );
      }
      if (options?.signal != null) {
        // not sure what this would mean
        throw new TypeError("Setting a signal for a stderr WritableStream is not yet supported.");
      }
      state.stderr = {
        kind,
        options,
      };
    });
  }

  /**
   * Enables Docker-style partial scrolling for any `"inherit"` or
   * `"inheritPiped"` output: only the last few lines are shown in a
   * static region at the bottom of the terminal while the command
   * runs. When both stdout and stderr are being displayed, they
   * interleave into a single shared scrolling region with one header.
   *
   * On success the region is cleared (header promotes to scrollback);
   * on error the retained tail is flushed above so the user can see
   * what happened. Has no effect on non-TTY output or on streams
   * routed elsewhere (piped, null, WritableStream, Path, etc.).
   *
   * Pass an options object to customize the visible line count or header.
   *
   * @example
   * ```ts
   * await $`./build.sh`.tailDisplay();
   * await $`./build.sh`.tailDisplay({ maxLines: 2, header: false });
   * await $`./build.sh`.tailDisplay({
   *   maxLines: "50%",
   *   header: ({ command }) => `building ${command}...`,
   * });
   * ```
   */
  tailDisplay(value?: boolean): CommandBuilder;
  /** Enables Docker-style partial scrolling with the provided options. */
  tailDisplay(options: TailDisplayOptions): CommandBuilder;
  tailDisplay(valueOrOptions: boolean | TailDisplayOptions = true): CommandBuilder {
    return this.#newWithState((state) => {
      if (valueOrOptions === false) {
        state.tailDisplay = false;
      } else if (valueOrOptions === true) {
        state.tailDisplay = {};
      } else {
        state.tailDisplay = { ...valueOrOptions };
      }
    });
  }

  /**
   * Silently retains the trailing N bytes of stdout and/or stderr and
   * appends them to the thrown `Error.message` if the command exits with
   * a non-zero code. Targets the case where the stream is going somewhere
   * the user can't see — piped to another command, redirected to a file,
   * sent to a `WritableStream`, or discarded with `"null"` — so they
   * still get a glimpse of what was written when the command fails.
   *
   * Streams routed to the terminal (`"inherit"` / `"inheritPiped"`) are
   * skipped: the user already watched those bytes scroll by, so adding
   * them to the error message would just be noise.
   *
   * Has no effect when the command succeeds (the buffer is discarded) or
   * when `.noThrow()` swallows the failure.
   *
   * @example
   * ```ts
   * // when stdout is being captured for the return value (.text(),
   * // .json(), .bytes(), etc.), errorTail surfaces it in the thrown
   * // error if the command fails — without it the captured bytes vanish
   * // along with the result you never got.
   * const output = await $`./build.sh`.errorTail().text();
   * const output = await $`./build.sh`.errorTail({ maxBytes: 16 * 1024 }).text();
   * ```
   */
  errorTail(value?: boolean): CommandBuilder;
  /** Enables errorTail capture with the provided options. */
  errorTail(options: ErrorTailOptions): CommandBuilder;
  errorTail(valueOrOptions: boolean | ErrorTailOptions = true): CommandBuilder {
    return this.#newWithState((state) => {
      if (valueOrOptions === false) {
        state.errorTail = false;
      } else if (valueOrOptions === true) {
        state.errorTail = {};
      } else {
        state.errorTail = { ...valueOrOptions };
      }
    });
  }

  /** Pipes the current command to the provided command returning the
   * provided command builder. When chaining, it's important to call this
   * after you are done configuring the current command or else you will
   * start modifying the provided command instead.
   *
   * @example
   * ```ts
   * const lineCount = await $`echo 1 && echo 2`
   *  .pipe($`wc -l`)
   *  .text();
   * ```
   */
  pipe(builder: CommandBuilder): CommandBuilder {
    return builder.stdin(this.stdout("piped"));
  }

  /** Sets multiple environment variables to use at the same time via an object literal. */
  env(items: Record<string, string | undefined>): CommandBuilder;
  /** Sets a single environment variable to use. */
  env(name: string, value: string | undefined): CommandBuilder;
  env(nameOrItems: string | Record<string, string | undefined>, value?: string) {
    return this.#newWithState((state) => {
      const nextEnv: Record<string, string | undefined> = { ...state.env };
      if (typeof nameOrItems === "string") {
        setEnv(nextEnv, nameOrItems, value);
      } else {
        for (const key of Object.keys(nameOrItems)) {
          setEnv(nextEnv, key, nameOrItems[key]);
        }
      }
      state.env = nextEnv;
    });

    function setEnv(env: Record<string, string | undefined>, key: string, value: string | undefined) {
      if (isWindows) {
        key = key.toUpperCase();
      }
      env[key] = value;
    }
  }

  /** Sets the current working directory to use when executing this command. */
  cwd(dirPath: string | URL | Path): CommandBuilder {
    return this.#newWithState((state) => {
      state.cwd = dirPath instanceof URL
        ? fileURLToPath(dirPath)
        : dirPath instanceof Path
        ? dirPath.resolve().toString()
        : path.resolve(dirPath);
    });
  }

  /**
   * Exports the environment of the command to the executing process.
   *
   * So for example, changing the directory in a command or exporting
   * an environment variable will actually change the environment
   * of the executing process.
   *
   * ```ts
   * await $`cd src && export SOME_VALUE=5`;
   * console.log(process.env["SOME_VALUE"]); // 5
   * console.log(process.cwd()); // will be in the src directory
   * ```
   */
  exportEnv(value = true): CommandBuilder {
    return this.#newWithState((state) => {
      state.exportEnv = value;
    });
  }

  /**
   * Clear environmental variables from parent process.
   *
   * Doesn't guarantee that only `env` variables are present, as the OS may
   * set environmental variables for processes.
   */
  clearEnv(value = true): CommandBuilder {
    return this.#newWithState((state) => {
      state.clearEnv = value;
    });
  }

  /**
   * Prints the command text before executing the command.
   *
   * For example:
   *
   * ```ts
   * const text = "example";
   * await $`echo ${text}`.printCommand();
   * ```
   *
   * Outputs:
   *
   * ```
   * > echo example
   * example
   * ```
   */
  printCommand(value = true): CommandBuilder {
    return this.#newWithState((state) => {
      state.printCommand = value;
    });
  }

  /**
   * Mutates the command builder to change the logger used
   * for `printCommand()`.
   */
  setPrintCommandLogger(logger: (...args: any[]) => void): void {
    this.#state.printCommandLogger.setValue(logger);
  }

  /**
   * Ensures stdout and stderr are piped if they have the default behaviour or are inherited.
   *
   * ```ts
   * // ensure both stdout and stderr is not logged to the console
   * await $`echo 1`.quiet();
   * // ensure stdout is not logged to the console
   * await $`echo 1`.quiet("stdout");
   * // ensure stderr is not logged to the console
   * await $`echo 1`.quiet("stderr");
   * ```
   */
  quiet(kind: StreamKind | "both" = "combined"): CommandBuilder {
    kind = kind === "both" ? "combined" : kind;
    return this.#newWithState((state) => {
      if (kind === "combined" || kind === "stdout") {
        const nextKind = getQuietKind(state.stdout.kind);
        if (nextKind !== state.stdout.kind) {
          state.stdout = { kind: nextKind, options: state.stdout.options };
        }
      }
      if (kind === "combined" || kind === "stderr") {
        const nextKind = getQuietKind(state.stderr.kind);
        if (nextKind !== state.stderr.kind) {
          state.stderr = { kind: nextKind, options: state.stderr.options };
        }
      }
    });

    function getQuietKind(kind: ShellPipeWriterKind): ShellPipeWriterKind {
      if (typeof kind === "object") {
        return kind;
      }
      switch (kind) {
        case "inheritPiped":
        case "inherit":
          return "piped";
        case "null":
        case "piped":
          return kind;
        default: {
          const _assertNever: never = kind;
          throw new TypeError(`Unhandled kind ${kind}.`);
        }
      }
    }
  }

  /**
   * Specifies a timeout for the command. The command will exit with
   * exit code `124` (timeout) if it times out.
   *
   * Note that when using `.noThrow()` this won't cause an error to
   * be thrown when timing out.
   */
  timeout(delay: Delay | undefined): CommandBuilder {
    return this.#newWithState((state) => {
      state.timeout = delay == null ? undefined : delayToMs(delay);
    });
  }

  /**
   * Sets stdout as quiet, spawns the command, and gets stdout as a Uint8Array.
   *
   * Shorthand for:
   *
   * ```ts
   * const data = (await $`command`.quiet("stdout")).stdoutBytes;
   * ```
   */
  async bytes(kind: StreamKind = "stdout"): Promise<Uint8Array> {
    const command = kind === "combined" ? this.quiet(kind).captureCombined() : this.quiet(kind);
    return (await command)[`${kind}Bytes`];
  }

  /**
   * Sets the text decoder encoding to use for decoding stdout and stderr.
   *
   * This can be useful when the command output uses a specific character encoding
   * that differs from the default UTF-8 encoding.
   */
  encoding(encoding?: string): CommandBuilder {
    return this.#newWithState((state) => {
      state.encoding = encoding;
    });
  }

  /**
   * Sets whether pipefail is enabled. When enabled, a pipeline's exit code
   * is the rightmost non-zero exit code, or 0 if all commands succeed.
   *
   * ```ts
   * // without pipefail (default): exit code is from the last command (grep)
   * const code1 = await $`false | grep foo`.noThrow().code(); // 1 (grep's exit code)
   *
   * // with pipefail: exit code is from the first failing command
   * const code2 = await $`false | grep foo`.pipefail().noThrow().code(); // 1 (false's exit code)
   * ```
   */
  pipefail(value = true): CommandBuilder {
    return this.#newWithState((state) => {
      state.shellOptions = { ...state.shellOptions, pipefail: value };
    });
  }

  /**
   * Sets whether nullglob is enabled. When enabled, a glob pattern that
   * matches no files expands to nothing (empty) rather than being passed
   * through literally.
   *
   * Note: This also disables failglob since nullglob and failglob are
   * mutually exclusive behaviors.
   *
   * ```ts
   * // without nullglob (default): passes pattern literally
   * await $`echo *.nonexistent`; // outputs "*.nonexistent"
   *
   * // with nullglob: expands to nothing
   * await $`echo *.nonexistent`.nullglob(); // outputs empty line
   * ```
   */
  nullglob(value = true): CommandBuilder {
    return this.#newWithState((state) => {
      state.shellOptions = value
        // nullglob and failglob are mutually exclusive
        ? { ...state.shellOptions, nullglob: true, failglob: false }
        : { ...state.shellOptions, nullglob: false };
    });
  }

  /**
   * Sets whether failglob is enabled. When enabled, a glob pattern
   * that matches no files causes an error. When disabled (the default),
   * unmatched patterns are passed through literally.
   *
   * ```ts
   * // without failglob (default): passes pattern literally
   * await $`echo *.nonexistent`; // outputs "*.nonexistent"
   *
   * // with failglob: throws error if no matches
   * await $`echo *.nonexistent`.failglob(); // Error: glob: no matches found
   * ```
   */
  failglob(value = true): CommandBuilder {
    return this.#newWithState((state) => {
      state.shellOptions = { ...state.shellOptions, failglob: value };
    });
  }

  /**
   * Sets whether globstar is enabled. When enabled (the default), the pattern `**`
   * used in a pathname expansion context will match all files and zero or more
   * directories and subdirectories. When disabled, `**` is treated as `*`.
   *
   * ```ts
   * // with globstar (default): ** matches recursively
   * await $`echo **\/*.ts`; // matches all .ts files in all subdirectories
   *
   * // without globstar: ** is treated as *
   * await $`echo **\/*.ts`.globstar(false); // matches only .ts files one level deep
   * ```
   */
  globstar(value = true): CommandBuilder {
    return this.#newWithState((state) => {
      state.shellOptions = { ...state.shellOptions, globstar: value };
    });
  }

  /**
   * Sets whether questionGlob is enabled. When enabled, `?` matches any
   * single character in glob patterns. When disabled (the default), `?` is
   * treated literally.
   *
   * This option is only available via the builder API, not via `shopt` or `set`.
   *
   * ```ts
   * // without questionGlob (default): ? is literal
   * await $`echo a?c`; // outputs "a?c"
   *
   * // with questionGlob: ? matches any single character
   * await $`echo a?c`.questionGlob(); // matches files like "abc", "axc", etc.
   * ```
   */
  questionGlob(value = true): CommandBuilder {
    return this.#newWithState((state) => {
      state.shellOptions = { ...state.shellOptions, questionGlob: value };
    });
  }

  /**
   * Sets the provided stream (stdout by default) as quiet, spawns the command, and gets the stream as a string without the last newline.
   * Can be used to get stdout, stderr, or both.
   *
   * Shorthand for:
   *
   * ```ts
   * const data = (await $`command`.quiet("stdout")).stdout.replace(/\r?\n$/, "");
   * ```
   */
  async text(kind: StreamKind = "stdout"): Promise<string> {
    return (await this.#textRaw(kind)).replace(/\r?\n$/, "");
  }

  /**
   * Gets the text as an array of lines.
   *
   * Lines are split the same way as {@link CommandBuilder.linesIter} (matches
   * [Rust's `str::lines`](https://doc.rust-lang.org/std/primitive.str.html#method.lines)):
   * line terminators are not included, a trailing blank line caused by a final
   * line ending is excluded, and empty output yields no lines.
   */
  async lines(kind: StreamKind = "stdout"): Promise<string[]> {
    return splitLines(await this.#textRaw(kind));
  }

  async #textRaw(kind: StreamKind): Promise<string> {
    const command = kind === "combined" ? this.quiet(kind).captureCombined() : this.quiet(kind);
    return (await command)[kind];
  }

  /**
   * Streams the command's output and iterates over its lines without
   * buffering everything into memory.
   *
   * Lines are split at `\n` or `\r\n`. Line terminators are not included.
   * A trailing blank line caused by a final line ending is excluded (matches
   * [Rust's `str::lines`](https://doc.rust-lang.org/std/primitive.str.html#method.lines)).
   *
   * If iteration is abandoned before the end of the output is reached, the
   * child process is killed.
   *
   * ```ts
   * for await (const line of $`cat big.txt`.linesIter()) {
   *   console.log(line);
   * }
   * ```
   */
  linesIter(kind: Exclude<StreamKind, "combined"> = "stdout"): AsyncIterableIterator<string> {
    const callerStack = captureCallerStack(this.linesIter);
    return iterateLines(this.quiet(kind), kind, callerStack);
  }

  /**
   * Sets stream (stdout by default) as quiet, spawns the command, and gets stream as JSON.
   *
   * Shorthand for:
   *
   * ```ts
   * const data = (await $`command`.quiet("stdout")).stdoutJson;
   * ```
   */
  async json<TResult = any>(kind: Exclude<StreamKind, "combined"> = "stdout"): Promise<TResult> {
    return (await this.quiet(kind))[`${kind}Json`];
  }

  /**
   * Helper to get the exit code without throwing on non-zero exit codes.
   *
   * Shorthand for:
   *
   * ```ts
   * const code = (await $`command`.noThrow()).code;
   * ```
   */
  async code(): Promise<number> {
    const result = await this.noThrow();
    return result.code;
  }

  /** @internal */
  [getRegisteredCommandNamesSymbol](): string[] {
    return Object.keys(this.#state.commands);
  }

  /** @internal */
  [setCommandTextStateSymbol](textState: CommandBuilderStateCommand): CommandBuilder {
    return this.#newWithState((state) => {
      state.command = textState;
    });
  }
}

/** A spawned command. Awaiting it resolves to a `CommandResult` and it
 * exposes hooks to read piped output streams or send signals to the
 * underlying child process. */
export class CommandChild extends Promise<CommandResult> {
  #pipedStdoutBuffer: PipedBuffer | "consumed" | undefined;
  #pipedStderrBuffer: PipedBuffer | "consumed" | undefined;
  #killSignalController: KillController | undefined;

  /** @internal */
  constructor(executor: (resolve: (value: CommandResult) => void, reject: (reason?: any) => void) => void, options: {
    pipedStdoutBuffer: PipedBuffer | undefined;
    pipedStderrBuffer: PipedBuffer | undefined;
    killSignalController: KillController | undefined;
  } = { pipedStderrBuffer: undefined, pipedStdoutBuffer: undefined, killSignalController: undefined }) {
    super(executor);
    this.#pipedStdoutBuffer = options.pipedStdoutBuffer;
    this.#pipedStderrBuffer = options.pipedStderrBuffer;
    this.#killSignalController = options.killSignalController;
  }

  /** Send a signal to the executing command's child process. Note that SIGTERM,
   * SIGKILL, SIGABRT, SIGQUIT, SIGINT, or SIGSTOP will cause the entire command
   * to be considered "aborted" and if part of a command runs after this has occurred
   * it will return a 124 exit code. Other signals will just be forwarded to the command.
   *
   * Defaults to "SIGTERM".
   */
  kill(signal?: Signal): void {
    this.#killSignalController?.kill(signal);
  }

  /** Returns a `ReadableStream` of the running child's stdout. Requires the
   * stdout to have been set to `"piped"`. May only be consumed once. */
  stdout(): ReadableStream<Uint8Array> {
    const buffer = this.#pipedStdoutBuffer;
    this.#assertBufferStreamable("stdout", buffer);
    this.#pipedStdoutBuffer = "consumed";
    this.catch(() => {
      // observe and ignore
    });
    return this.#bufferToStream(buffer);
  }

  /** Returns a `ReadableStream` of the running child's stderr. Requires the
   * stderr to have been set to `"piped"`. May only be consumed once. */
  stderr(): ReadableStream<Uint8Array> {
    const buffer = this.#pipedStderrBuffer;
    this.#assertBufferStreamable("stderr", buffer);
    this.#pipedStderrBuffer = "consumed";
    this.catch(() => {
      // observe and ignore
    });
    return this.#bufferToStream(buffer);
  }

  #assertBufferStreamable(name: string, buffer: PipedBuffer | "consumed" | undefined): asserts buffer is PipedBuffer {
    if (buffer == null) {
      throw new Error(
        `No pipe available. Ensure ${name} is "piped" (not "inheritPiped") and combinedOutput is not enabled.`,
      );
    }
    if (buffer === "consumed") {
      throw new Error(`Streamable ${name} was already consumed. Use the previously acquired stream instead.`);
    }
  }

  #bufferToStream(buffer: PipedBuffer) {
    const self = this;
    let closed = false;
    // todo(dsherret): stdout and stderr should use a pull model
    return new ReadableStream<Uint8Array>({
      start(controller) {
        buffer.setListener({
          writeSync(data) {
            if (closed) {
              return data.length;
            }
            try {
              controller.enqueue(data);
            } catch {
              closed = true;
            }
            return data.length;
          },
          setError(err: Error) {
            if (closed) {
              return;
            }
            closed = true;
            try {
              controller.error(err);
            } catch {
              // ignore if already cancelled or closed
            }
          },
          close() {
            if (closed) {
              return;
            }
            closed = true;
            try {
              controller.close();
            } catch {
              // ignore if already cancelled or closed
            }
          },
        });
      },
      cancel(_reason) {
        closed = true;
        self.kill();
      },
    });
  }
}

export function parseAndSpawnCommand(state: Readonly<CommandBuilderState>, callerStack?: string) {
  if (state.command == null) {
    throw new Error("A command must be set before it can be spawned.");
  }

  if (state.printCommand) {
    // when tailDisplay is actively rendering a live header on a TTY, that
    // header already announces the command and gets promoted to scrollback on
    // finalize — skip the upfront log so we don't print twice. when header is
    // hidden/blank, stderr is not a TTY, or no stream is tailed, still log upfront.
    const canTailKind = (kind: ShellPipeWriterKind) => kind === "inherit" || kind === "inheritPiped";
    const headerOpt = state.tailDisplay === false ? false : state.tailDisplay.header;
    const hasLiveHeader = headerOpt !== false && (typeof headerOpt !== "string" || headerOpt.trim().length > 0);
    const tailHidesCommand = state.tailDisplay !== false
      && hasLiveHeader
      && isStderrTty()
      && (canTailKind(state.stdout.kind) || canTailKind(state.stderr.kind));
    if (!tailHidesCommand) {
      state.printCommandLogger.getValue()(getDisplayCommandText(state.command));
    }
  }

  const disposables: Disposable[] = [];
  const asyncDisposables: AsyncDisposable[] = [];
  const setupRollbacks: Disposable[] = [];
  const tailWriters: InheritTailWriter[] = [];

  const killSignalController = new KillController();
  let timedOut = false;
  let stdoutBuffer: ReturnType<typeof getBuffers>[0];
  let stderrBuffer: ReturnType<typeof getBuffers>[1];
  let stdoutResultBuffer: ReturnType<typeof getBuffers>[2];
  let stderrResultBuffer: ReturnType<typeof getBuffers>[3];
  let combinedBuffer: ReturnType<typeof getBuffers>[4];
  let stdoutErrorRing: ByteRingBuffer | undefined;
  let stderrErrorRing: ByteRingBuffer | undefined;
  let combinedErrorRing: ByteRingBuffer | undefined;
  let stdout: ShellPipeWriter;
  let stderr: ShellPipeWriter;
  const { text: commandText, fds, commandRefs } = state.command;
  const signal = killSignalController.signal;

  try {
    if (state.signals != null && state.signals.length > 0) {
      disposables.push(...attachParentSignals(state.signals, killSignalController));
    }
    if (state.timeout != null) {
      const timeoutId = setTimeout(() => {
        timedOut = true;
        killSignalController.kill();
      }, state.timeout);
      disposables.push({
        [Symbol.dispose]() {
          clearTimeout(timeoutId);
        },
      });
    }
    // resolve tail config up front so the InheritTailWriter is constructed in
    // its final state — applying header/errorHeader/promote AFTER the writer
    // has registered with the renderer can leave a one-tick window where the
    // pinned region paints without a header.
    const resolvedTailWriterOptions = state.tailDisplay !== false && isStderrTty()
      ? resolveTailWriterOptions(state.tailDisplay, getDisplayCommandText(state.command), Boolean(state.printCommand))
      : undefined;
    const hasProgressBars = staticText.hasText();
    const pipeInheritStdout = (state.stdout.kind === "inherit" || state.stdout.kind === "inheritPiped")
      && shouldPipeInheritedStdio(1);
    const pipeInheritStderr = (state.stderr.kind === "inherit" || state.stderr.kind === "inheritPiped")
      && shouldPipeInheritedStdio(2);
    [stdoutBuffer, stderrBuffer, stdoutResultBuffer, stderrResultBuffer, combinedBuffer] = getBuffers(
      resolvedTailWriterOptions,
      hasProgressBars,
      pipeInheritStdout,
      pipeInheritStderr,
    );
    // ring buffers retaining the trailing N bytes of each captured stream so
    // they can be appended to the thrown error message. allocated up front
    // (before the writer chain is built) so the tap can be inserted between
    // ShellPipeWriter and whatever the inner sink is — this is what makes
    // the capture work even when the user piped output to a child command,
    // a file, or a WritableStream where they otherwise wouldn't see it.
    // skipped for terminal-bound streams ("inherit" / "inheritPiped") since
    // the user already watched those bytes scroll by — surfacing them again
    // in the error would just be noise.
    const errorTail = state.errorTail;
    const errorTailMaxBytes = errorTail === false ? 0 : errorTail.maxBytes ?? DEFAULT_ERROR_TAIL_BYTES;
    const errorTailCombined = errorTail !== false && errorTail.combined === true;
    const captureStdout = shouldCaptureForErrorTail(errorTail, "stdout", state.stdout.kind);
    const captureStderr = shouldCaptureForErrorTail(errorTail, "stderr", state.stderr.kind);
    if (errorTailCombined && (captureStdout || captureStderr)) {
      combinedErrorRing = new ByteRingBuffer(errorTailMaxBytes);
      if (captureStdout) stdoutErrorRing = combinedErrorRing;
      if (captureStderr) stderrErrorRing = combinedErrorRing;
    } else {
      if (captureStdout) stdoutErrorRing = new ByteRingBuffer(errorTailMaxBytes);
      if (captureStderr) stderrErrorRing = new ByteRingBuffer(errorTailMaxBytes);
    }
    // when tailDisplay, errorTail, active staticText progress bars, or
    // non-blocking/Jupyter stdio forwarding needs to tap a stream that would
    // otherwise bypass our writer chain (an "inherit" stream connects the
    // child directly to the parent's fd; a "null" stream wires the child to
    // /dev/null at the OS level), force the shell-level kind to a piped
    // variant so the executable handler reads bytes back through our chain and
    // our wrapped writer gets a chance to handle them. user-facing
    // `state.stdout.kind` stays unchanged so callers observing the builder see
    // what they configured.
    const tailEnabled = tailWriters.length > 0;
    const stdoutShellKind = resolveShellKind(
      state.stdout.kind,
      tailEnabled,
      stdoutErrorRing != null,
      pipeInheritStdout || hasProgressBars,
    );
    const stderrShellKind = resolveShellKind(
      state.stderr.kind,
      tailEnabled,
      stderrErrorRing != null,
      pipeInheritStderr || hasProgressBars,
    );
    const stdoutInner = stdoutBuffer === "null"
      ? new NullPipeWriter()
      : stdoutBuffer === "inherit"
      ? stdoutStream
      : stdoutBuffer;
    const stderrInner = stderrBuffer === "null"
      ? new NullPipeWriter()
      : stderrBuffer === "inherit"
      ? stderrStream
      : stderrBuffer;
    stdout = new ShellPipeWriter(
      stdoutShellKind,
      stdoutErrorRing != null ? wrapWithErrorTailCapture(stdoutInner, stdoutErrorRing) : stdoutInner,
    );
    stderr = new ShellPipeWriter(
      stderrShellKind,
      stderrErrorRing != null ? wrapWithErrorTailCapture(stderrInner, stderrErrorRing) : stderrInner,
    );
  } catch (err) {
    // release any timers, signal listeners, fds, stream locks, or tail scopes
    // acquired before the setup failure (synchronously, without closing
    // caller-owned WritableStreams that were never written to)
    for (const tw of tailWriters) {
      try {
        tw.finalizeForError();
      } catch {
        // ignore
      }
    }
    for (const rollback of setupRollbacks) {
      try {
        rollback[Symbol.dispose]();
      } catch {
        // ignore
      }
    }
    for (const disposable of disposables) {
      try {
        disposable[Symbol.dispose]();
      } catch {
        // ignore
      }
    }
    throw err;
  }

  return new CommandChild(async (resolve, reject) => {
    try {
      let list: SequentialList;
      try {
        list = parseCommand(commandText, commandRefs == null);
      } catch (err) {
        // the parser echoes the offending text, so keep the raw sentinels of
        // any interpolated command out of the message
        throw replaceCommandRefSentinelsInError(err, commandRefs);
      }
      if (commandRefs != null) {
        replaceCommandRefSentinels(list);
      }
      const stdinHandle = await takeStdin();
      let code = await spawn(list, {
        stdin: stdinHandle.reader,
        stdout,
        stderr,
        env: buildEnv(state.env, state.clearEnv),
        unsetEnvVars: getUnsetEnvVars(state.env),
        commands: state.commands,
        cwd: state.cwd ?? process.cwd(),
        exportEnv: state.exportEnv,
        clearedEnv: state.clearEnv,
        signal,
        fds,
        commandRefs: buildCommandRefInvokers(commandRefs),
        shellOptions: state.shellOptions,
        processTracker: state.processTracker,
      });
      if (code !== 0) {
        if (timedOut) {
          // override the code in the case of a timeout that resulted in a failure
          code = 124;
        }
        const noThrow = state.noThrow instanceof Array ? state.noThrow.includes(code) : state.noThrow;
        if (!noThrow) {
          await stdinHandle.cancelOnFailure?.();
          throw new ShellError({
            exitCode: code,
            timedOut,
            aborted: signal.aborted,
            stdoutRing: stdoutErrorRing,
            stderrRing: stderrErrorRing,
            combinedRing: combinedErrorRing,
            encoding: state.encoding,
          });
        }
      }
      for (const tw of tailWriters) tw.finalize();
      const result = new CommandResult(
        code,
        finalizeCommandResultBuffer(stdoutResultBuffer),
        finalizeCommandResultBuffer(stderrResultBuffer),
        combinedBuffer instanceof Buffer ? combinedBuffer : undefined,
        state.encoding,
      );
      const maybeError = await cleanupDisposablesAndMaybeGetError(undefined);
      if (maybeError) {
        attachCallerStack(maybeError, callerStack);
        reject(maybeError);
      } else {
        resolve(result);
      }
    } catch (err) {
      for (const tw of tailWriters) tw.finalizeForError();
      finalizeCommandResultBufferForError(stdoutResultBuffer, err as Error);
      finalizeCommandResultBufferForError(stderrResultBuffer, err as Error);
      const rejectErr = await cleanupDisposablesAndMaybeGetError(err);
      attachCallerStack(rejectErr, callerStack);
      reject(rejectErr);
    }
  }, {
    pipedStdoutBuffer: stdoutBuffer instanceof PipedBuffer ? stdoutBuffer : undefined,
    pipedStderrBuffer: stderrBuffer instanceof PipedBuffer ? stderrBuffer : undefined,
    killSignalController,
  });

  async function cleanupDisposablesAndMaybeGetError(maybeError?: unknown) {
    const errors = [];
    if (maybeError) {
      errors.push(maybeError);
    }
    for (const disposable of disposables) {
      try {
        disposable[Symbol.dispose]();
      } catch (err) {
        errors.push(err);
      }
    }
    if (asyncDisposables.length > 0) {
      await Promise.all(asyncDisposables.map(async (d) => {
        try {
          await d[Symbol.asyncDispose]();
        } catch (err) {
          errors.push(err);
        }
      }));
    }
    if (errors.length === 1) {
      return errors[0];
    } else if (errors.length > 1) {
      return new AggregateError(errors);
    } else {
      return undefined;
    }
  }

  async function takeStdin(): Promise<{
    reader: "inherit" | "null" | Reader;
    cancelOnFailure?: () => Promise<void>;
  }> {
    if (state.stdin instanceof Box) {
      const stdin = state.stdin.value;
      if (stdin === "consumed") {
        throw new Error(
          "Cannot spawn command. Stdin was already consumed when a previous command using "
            + "the same stdin was spawned. You need to call `.stdin(...)` again with a new "
            + "value before spawning.",
        );
      }
      state.stdin.value = "consumed";
      if (stdin instanceof ReadableStream) {
        const streamReader = stdin.getReader();
        disposables.push({
          [Symbol.dispose]() {
            try {
              streamReader.releaseLock();
            } catch {
              // ignore if a read is still pending on the user-owned stream
            }
          },
        });
        return {
          reader: readerFromStreamReader(streamReader),
          async cancelOnFailure() {
            try {
              await streamReader.cancel();
            } catch {
              // ignore, the stream may have errored
            }
            try {
              streamReader.releaseLock();
            } catch {
              // ignore
            }
          },
        };
      }
      return { reader: stdin };
    } else if (state.stdin instanceof Deferred) {
      const created = await state.stdin.create(signal);
      if (created instanceof ReadableStream) {
        const streamReader = created.getReader();
        asyncDisposables.push({
          async [Symbol.asyncDispose]() {
            try {
              await streamReader.cancel();
            } catch {
              // ignore, the stream may have errored
            }
            try {
              streamReader.releaseLock();
            } catch {
              // ignore
            }
          },
        });
        return { reader: readerFromStreamReader(streamReader) };
      }
      if ("stream" in created) {
        let streamReader: ReadableStreamDefaultReader<Uint8Array>;
        try {
          streamReader = created.stream.getReader();
        } catch (err) {
          if (created.dispose != null) {
            try {
              await created.dispose();
            } catch {
              // ignore
            }
          }
          throw err;
        }
        asyncDisposables.push({
          async [Symbol.asyncDispose]() {
            try {
              await streamReader.cancel();
            } catch {
              // ignore, the stream may have errored
            }
            try {
              streamReader.releaseLock();
            } catch {
              // ignore
            }
            if (created.dispose != null) {
              await created.dispose();
            }
          },
        });
        return { reader: readerFromStreamReader(streamReader) };
      }
      if ("reader" in created) {
        if (created.dispose != null) {
          asyncDisposables.push({
            async [Symbol.asyncDispose]() {
              await created.dispose!();
            },
          });
        }
        return { reader: created.reader };
      }
      return { reader: created };
    } else {
      return { reader: state.stdin };
    }
  }

  function getBuffers(
    resolvedTailWriterOptions: InheritTailWriterOptions | undefined,
    hasProgressBars: boolean,
    pipeInheritStdout: boolean,
    pipeInheritStderr: boolean,
  ) {
    // when tailDisplay is on, wrap any terminal-bound stream in an
    // InheritTailWriter. when both stdout and stderr are tailed, share the
    // scrolling region between them so the two streams interleave into one
    // tail with a single header — mirrors how a user reads terminal output.
    const tailOpts = resolvedTailWriterOptions;
    const stdoutTail = tailOpts && canTail(state.stdout.kind)
      ? new InheritTailWriter(stdoutStream, tailOpts)
      : undefined;
    if (stdoutTail != null) tailWriters.push(stdoutTail);
    const stderrTail = tailOpts && canTail(state.stderr.kind)
      ? (stdoutTail != null
        ? new InheritTailWriter(stderrStream, stdoutTail)
        : new InheritTailWriter(stderrStream, tailOpts))
      : undefined;
    if (stderrTail != null) tailWriters.push(stderrTail);

    const stdoutBuffer = getOutputBuffer(stdoutStream, stdoutAsyncWriter, pipeInheritStdout, state.stdout, stdoutTail);
    const stderrBuffer = getOutputBuffer(stderrStream, stderrAsyncWriter, pipeInheritStderr, state.stderr, stderrTail);
    if (state.combinedStdoutStderr) {
      if (typeof stdoutBuffer === "string" || typeof stderrBuffer === "string") {
        throw new Error("Internal programming error. Expected writers for stdout and stderr.");
      }
      const combinedBuffer = new Buffer();
      return [
        getCapturingBuffer(stdoutBuffer, combinedBuffer),
        getCapturingBuffer(stderrBuffer, combinedBuffer),
        // keep the inner per-stream buffers for CommandResult.stdout / .stderr
        // so they only contain their own stream while .combined holds both
        stdoutBuffer,
        stderrBuffer,
        combinedBuffer,
      ] as const;
    }
    return [stdoutBuffer, stderrBuffer, stdoutBuffer, stderrBuffer, undefined] as const;

    function canTail(kind: ShellPipeWriterKind): boolean {
      return kind === "inherit" || kind === "inheritPiped";
    }

    function getCapturingBuffer(buffer: Writer | WriterSync, combinedBuffer: Buffer) {
      if ("write" in buffer) {
        return new CapturingBufferWriter(buffer, combinedBuffer);
      } else {
        return new CapturingBufferWriterSync(buffer, combinedBuffer);
      }
    }

    function getOutputBuffer(
      inheritWriter: WriterSync,
      asyncInheritWriter: Writer,
      pipeInherit: boolean,
      { kind, options }: ShellPipeWriterKindWithOptions,
      tail: InheritTailWriter | undefined,
    ) {
      if (typeof kind === "object") {
        if (kind instanceof Path) {
          const file = kind.openSync({ write: true, truncate: true, create: true });
          disposables.push({
            [Symbol.dispose]() {
              file.close();
            },
          });
          return file;
        } else if (kind instanceof WritableStream) {
          const streamWriter = kind.getWriter();
          setupRollbacks.push({
            [Symbol.dispose]() {
              streamWriter.releaseLock();
            },
          });
          asyncDisposables.push({
            async [Symbol.asyncDispose]() {
              streamWriter.releaseLock();
              if (!options?.preventClose) {
                try {
                  await kind.close();
                } catch {
                  // ignore, the stream have errored
                }
              }
            },
          });
          return writerFromStreamWriter(streamWriter);
        } else {
          return kind;
        }
      }
      switch (kind) {
        case "inherit":
          if (tail != null) {
            return tail;
          } else if (hasProgressBars) {
            return new InheritStaticTextBypassWriter(inheritWriter);
          } else if (pipeInherit) {
            return asyncInheritWriter;
          } else {
            return "inherit";
          }
        case "piped":
          return new PipedBuffer();
        case "inheritPiped":
          if (tail != null) {
            return new CapturingBufferWriterSync(tail, new Buffer());
          } else if (pipeInherit) {
            return new CapturingBufferWriter(asyncInheritWriter, new Buffer());
          } else {
            return new CapturingBufferWriterSync(inheritWriter, new Buffer());
          }
        case "null":
          return "null";
        default: {
          const _assertNever: never = kind;
          throw new TypeError("Unhandled.");
        }
      }
    }
  }

  function finalizeCommandResultBuffer(
    buffer:
      | PipedBuffer
      | "inherit"
      | "null"
      | CapturingBufferWriter
      | CapturingBufferWriterSync
      | InheritStaticTextBypassWriter
      | InheritTailWriter
      | Writer
      | WriterSync,
  ): BufferStdio {
    if (buffer instanceof CapturingBufferWriterSync || buffer instanceof CapturingBufferWriter) {
      return buffer.getBuffer();
    } else if (buffer instanceof InheritStaticTextBypassWriter) {
      buffer.flush(); // this is line buffered, so flush anything left
      return "inherit";
    } else if (buffer instanceof InheritTailWriter) {
      // already finalized via the tailWriters loop; there's no capture for
      // a plain inherit + tailDisplay stream so map it back to "inherit".
      return "inherit";
    } else if (buffer === stdoutAsyncWriter || buffer === stderrAsyncWriter) {
      return "inherit";
    } else if (buffer instanceof PipedBuffer) {
      buffer.close();
      return buffer.getBuffer() ?? "streamed";
    } else if (typeof buffer === "object") {
      return "streamed";
    } else {
      return buffer;
    }
  }

  function finalizeCommandResultBufferForError(
    buffer:
      | PipedBuffer
      | "inherit"
      | "null"
      | CapturingBufferWriter
      | CapturingBufferWriterSync
      | InheritStaticTextBypassWriter
      | InheritTailWriter
      | Writer
      | WriterSync,
    error: Error,
  ) {
    if (buffer instanceof InheritStaticTextBypassWriter) {
      buffer.flush(); // this is line buffered, so flush anything left
    } else if (buffer instanceof PipedBuffer) {
      buffer.setError(error);
    }
  }
}

/** Error thrown when a command exits with a non-zero code (and `.noThrow()`
 * is not set). Exposes structured properties (`exitCode`, `stdout`, `stderr`)
 * so callers can inspect the failure programmatically. The human-readable
 * `message` — including any captured error-tail output — is built lazily on
 * first access so the formatting cost is skipped when the error is caught
 * and only its properties are used. */
export class ShellError extends Error {
  override readonly name = "ShellError";
  /** The process exit code. */
  readonly exitCode: number;
  /** Whether the command was killed because its timeout elapsed. */
  readonly timedOut: boolean;
  /** Whether the command was aborted via its kill signal. */
  readonly aborted: boolean;
  /** Captured trailing stdout text from the error-tail ring buffer.
   * Empty string when stdout was not captured (e.g. routed to the
   * terminal, or errorTail disabled for stdout). */
  readonly stdout: string;
  /** Captured trailing stderr text from the error-tail ring buffer.
   * Empty string when stderr was not captured. */
  readonly stderr: string;

  #cachedMessage: string | undefined;
  #baseMessage: string;
  #isCombined: boolean;

  /** @internal */
  constructor(options: {
    exitCode: number;
    timedOut: boolean;
    aborted: boolean;
    stdoutRing: ByteRingBuffer | undefined;
    stderrRing: ByteRingBuffer | undefined;
    combinedRing: ByteRingBuffer | undefined;
    encoding?: string | undefined;
  }) {
    super();
    this.exitCode = options.exitCode;
    this.timedOut = options.timedOut;
    this.aborted = options.aborted;
    if (options.timedOut) {
      this.#baseMessage = `Timed out with exit code: ${options.exitCode}`;
    } else if (options.aborted) {
      this.#baseMessage = `Aborted with exit code: ${options.exitCode}`;
    } else {
      this.#baseMessage = `Exited with code: ${options.exitCode}`;
    }
    const decoder = options.encoding ? new TextDecoder(options.encoding) : textDecoder;
    // decode ring buffers eagerly into strings (cheap — bounded to maxBytes)
    // so we can drop the ring references and expose simple string properties.
    if (options.combinedRing != null) {
      this.#isCombined = true;
      const combined = options.combinedRing.size > 0 ? decoder.decode(options.combinedRing.toBytes()) : "";
      this.stdout = options.stdoutRing != null ? combined : "";
      this.stderr = options.stderrRing != null ? combined : "";
    } else {
      this.#isCombined = false;
      this.stdout = options.stdoutRing != null && options.stdoutRing.size > 0
        ? decoder.decode(options.stdoutRing.toBytes())
        : "";
      this.stderr = options.stderrRing != null && options.stderrRing.size > 0
        ? decoder.decode(options.stderrRing.toBytes())
        : "";
    }
    // delete the own `message` property set by `super()` so the prototype
    // getter is reached instead.
    delete (this as any).message;
  }

  override get message(): string {
    if (this.#cachedMessage == null) {
      this.#cachedMessage = this.#baseMessage + formatErrorTailSuffix(this.stdout, this.stderr, this.#isCombined);
    }
    return this.#cachedMessage;
  }

  override set message(value: string) {
    // allow external mutation (e.g. attachCallerStack modifying .stack)
    this.#cachedMessage = value;
  }
}

/** Result of running a command. */
export class CommandResult {
  #stdout: BufferStdio;
  #stderr: BufferStdio;
  #combined: Buffer | undefined;
  #textDecoder: TextDecoder;

  /** The exit code. */
  readonly code: number;

  /** @internal */
  constructor(
    code: number,
    stdout: BufferStdio,
    stderr: BufferStdio,
    combined: Buffer | undefined,
    encoding: string | undefined,
  ) {
    this.code = code;
    this.#stdout = stdout;
    this.#stderr = stderr;
    this.#combined = combined;
    this.#textDecoder = encoding ? new TextDecoder(encoding) : textDecoder;
  }

  #memoizedStdout: string | undefined;

  /** Raw decoded stdout text. */
  get stdout(): string {
    if (this.#memoizedStdout === undefined) {
      this.#memoizedStdout = this.#textDecoder.decode(this.stdoutBytes);
    }
    return this.#memoizedStdout;
  }

  #memoizedStdoutJson: any | undefined;
  #hasMemoizedStdoutJson = false;

  /**
   * Stdout text as JSON.
   *
   * @remarks Will throw if it can't be parsed as JSON.
   */
  get stdoutJson(): any {
    if (!this.#hasMemoizedStdoutJson) {
      this.#memoizedStdoutJson = JSON.parse(this.stdout);
      this.#hasMemoizedStdoutJson = true;
    }
    return this.#memoizedStdoutJson;
  }

  /** Raw stdout bytes. */
  get stdoutBytes(): Uint8Array {
    if (this.#stdout === "streamed") {
      throw new Error(
        `Stdout was streamed to another source and is no longer available.`,
      );
    }
    if (typeof this.#stdout === "string") {
      throw new Error(
        `Stdout was not piped (was ${this.#stdout}). Call .stdout("piped") or .stdout("inheritPiped") when building the command.`,
      );
    }
    return this.#stdout.bytes({ copy: false });
  }

  #memoizedStderr: string | undefined;

  /** Raw decoded stderr text. */
  get stderr(): string {
    if (this.#memoizedStderr === undefined) {
      this.#memoizedStderr = this.#textDecoder.decode(this.stderrBytes);
    }
    return this.#memoizedStderr;
  }

  #memoizedStderrJson: any | undefined;
  #hasMemoizedStderrJson = false;

  /**
   * Stderr text as JSON.
   *
   * @remarks Will throw if it can't be parsed as JSON.
   */
  get stderrJson(): any {
    if (!this.#hasMemoizedStderrJson) {
      this.#memoizedStderrJson = JSON.parse(this.stderr);
      this.#hasMemoizedStderrJson = true;
    }
    return this.#memoizedStderrJson;
  }

  /** Raw stderr bytes. */
  get stderrBytes(): Uint8Array {
    if (this.#stderr === "streamed") {
      throw new Error(
        `Stderr was streamed to another source and is no longer available.`,
      );
    }
    if (typeof this.#stderr === "string") {
      throw new Error(
        `Stderr was not piped (was ${this.#stderr}). Call .stderr("piped") or .stderr("inheritPiped") when building the command.`,
      );
    }
    return this.#stderr.bytes({ copy: false });
  }

  #memoizedCombined: string | undefined;

  /** Raw combined stdout and stderr text. */
  get combined(): string {
    if (this.#memoizedCombined === undefined) {
      this.#memoizedCombined = this.#textDecoder.decode(this.combinedBytes);
    }
    return this.#memoizedCombined;
  }

  /** Raw combined stdout and stderr bytes. */
  get combinedBytes(): Uint8Array {
    if (this.#combined == null) {
      throw new Error("Stdout and stderr were not combined. Call .captureCombined() when building the command.");
    }
    return this.#combined.bytes({ copy: false });
  }
}

/** Decide whether errorTail should capture the trailing bytes of a
 * given stream. Skipped when the user disabled it for this stream and
 * when the stream is going to the user's terminal — for "inherit" /
 * "inheritPiped" they already saw the bytes, so duplicating them in the
 * error message would just be noise. */
function shouldCaptureForErrorTail(
  errorTail: false | ErrorTailOptions,
  stream: "stdout" | "stderr",
  kind: ShellPipeWriterKind,
): boolean {
  if (errorTail === false) return false;
  if (errorTail[stream] === false) return false;
  if (kind === "inherit" || kind === "inheritPiped") return false;
  return true;
}

/** Resolve the shell-level pipe kind given the user-facing kind and whether
 * any tap (`tailDisplay` / `errorTail`) or non-blocking/Jupyter stdio
 * forwarding (`pipeInherit`) needs the bytes to flow through our writer chain.
 * "inherit" and "null" both bypass our chain at the OS level, so they need to
 * be promoted to a piped variant when something will tap or forward them. */
function resolveShellKind(
  userKind: ShellPipeWriterKind,
  tailEnabled: boolean,
  errorTailEnabled: boolean,
  pipeInherit: boolean,
): ShellPipeWriterKind {
  if (userKind === "inherit" && (tailEnabled || errorTailEnabled || pipeInherit)) {
    return "inheritPiped";
  }
  if (userKind === "null" && errorTailEnabled) {
    return "piped";
  }
  return userKind;
}

function buildCommandRefInvokers(
  commandRefs: ReadonlyMap<number, CommandBuilder> | undefined,
): Map<number, CommandRefInvoker> | undefined {
  if (commandRefs == null) {
    return undefined;
  }
  const invokers = new Map<number, CommandRefInvoker>();
  for (const [id, refBuilder] of commandRefs) {
    invokers.set(id, async ({ stderr, signal }) => {
      const linked = linkInterpolatedCommandSignals(refBuilder, signal);
      try {
        const result = await withInterpolatedCommandOutput(linked.builder, stderr);
        return { kind: "text", text: result.stdout };
      } catch (err) {
        return {
          kind: "failure",
          message: interpolatedCommandFailureMessage(refBuilder, err),
          code: interpolatedCommandFailureCode(err),
        };
      } finally {
        linked.unsubscribe();
      }
    });
  }
  return invokers;
}

/** Streams an interpolated command builder's stdout into an input redirect
 * (ex. `` $`cat < ${$`echo 1`}` ``).
 *
 * A failure never surfaces from `read` — the stream just ends — because the
 * reading command would then be blamed for it with its own exit code.
 * Instead it's reported when the redirect is disposed, so the interpolated
 * command's exit code and stderr match the argument position's. It's only
 * reported when the reading command consumed the output to the end, since
 * otherwise the command was cut short like the left side of a pipe. */
function createInterpolatedCommandRedirectReader(
  refBuilder: CommandBuilder,
  opts: StreamFdReaderOpts,
): Reader & AsyncDisposable {
  const linked = linkInterpolatedCommandSignals(refBuilder, opts.signal);
  // start eagerly so the command still runs when the reading command reads
  // nothing, but keep the rejection observed so it's never unhandled
  const started = (async () => {
    const { child } = await spawnCommandBuilderAsync(withInterpolatedCommandOutput(linked.builder, opts.stderr));
    let streamReader: ReadableStreamDefaultReader<Uint8Array>;
    try {
      streamReader = child.stdout().getReader();
    } catch (err) {
      // the child spawned, but its output can't be read, so it's of no use to
      // anyone — kill it and observe it here because nothing else will
      child.catch(() => {
        // observe and ignore
      });
      linked.kill();
      throw err;
    }
    return { child, streamReader, reader: readerFromStreamReader(streamReader) };
  })();
  started.catch(() => {
    // observed via `read` and dispose below
  });
  let reachedEnd = false;

  return {
    async read(p: Uint8Array): Promise<number | null> {
      if (reachedEnd) {
        return null;
      }
      try {
        const size = await (await started).reader.read(p);
        if (size == null) {
          reachedEnd = true;
        }
        return size;
      } catch {
        // spawning failed or the command errored mid-stream — end the stream
        // and let dispose report it
        reachedEnd = true;
        return null;
      }
    },
    async [Symbol.asyncDispose]() {
      try {
        const cutShort = !reachedEnd;
        if (cutShort) {
          linked.kill();
        }
        let child: CommandChild;
        try {
          ({ child } = await started);
        } catch (err) {
          // failing to spawn is a configuration error rather than a command
          // that got cut short, so always report it
          throw new ShellEvaluateError(
            interpolatedCommandFailureMessage(refBuilder, err),
            interpolatedCommandFailureCode(err),
          );
        }
        try {
          await child;
        } catch (err) {
          if (!cutShort) {
            throw new ShellEvaluateError(
              interpolatedCommandFailureMessage(refBuilder, err),
              interpolatedCommandFailureCode(err),
            );
          }
        }
      } finally {
        linked.unsubscribe();
        await started.then(({ streamReader }) => streamReader.cancel(), () => {}).catch(() => {
          // ignore, the stream may have errored
        });
      }
    },
  };
}

/** Captures an interpolated command's stdout and, when it would otherwise go
 * to the process's stderr, routes its stderr to the evaluating command's. */
function withInterpolatedCommandOutput(
  builder: CommandBuilder,
  stderr: StreamFdReaderStderr | undefined,
): CommandBuilder {
  const result = builder.stdout("piped");
  const stderrKind = getCommandBuilderState(builder).stderr.kind;
  if (stderr == null || stderrKind !== "inherit" && stderrKind !== "inheritPiped") {
    return result;
  }
  return result.stderr(writableStreamFromShellPipeWriter(stderr));
}

function interpolatedCommandFailureMessage(refBuilder: CommandBuilder, err: unknown): string {
  const refCommand = getCommandBuilderState(refBuilder).command;
  const displayText = refCommand == null ? undefined : getDisplayCommandText(refCommand);
  return `failed evaluating interpolated command${displayText == null ? "" : ` \`${displayText}\``}. `
    + errorToString(err);
}

function interpolatedCommandFailureCode(err: unknown): number {
  return err instanceof ShellError ? err.exitCode : 1;
}

/** Gives an interpolated command builder a fresh signal that gets killed by
 * the evaluating command's signal and the builder's own signal (but not the
 * other way around), with the links removable once the invocation finishes.
 *
 * @internal
 */
export function linkInterpolatedCommandSignals(
  refBuilder: CommandBuilder,
  outerSignal: KillSignal | undefined,
): { builder: CommandBuilder; kill(): void; unsubscribe(): void } {
  const controller = new KillController();
  const parentSignals: (KillSignal | AbortSignal)[] = [];
  // outer signal comes first so its abort reason wins when both are already aborted
  if (outerSignal != null) {
    parentSignals.push(outerSignal);
  }
  const ownSignals = getCommandBuilderState(refBuilder).signals;
  if (ownSignals != null) {
    parentSignals.push(...ownSignals);
  }
  const links = attachParentSignals(parentSignals, controller);
  return {
    builder: commandBuilderWithSignal(refBuilder, controller.signal),
    kill() {
      controller.kill();
    },
    unsubscribe() {
      for (const link of links) {
        link[Symbol.dispose]();
      }
    },
  };
}

/** Gets the command text with any command ref sentinels replaced with the
 * interpolated command's text (ex. for `printCommand` output). */
function getDisplayCommandText(command: Readonly<CommandBuilderStateCommand>): string {
  return getDisplayText(command.text, command.commandRefs, command.redirectCommandRefs);
}

/** Rewrites the sentinels the parser echoes back in its errors (it's handed
 * the text before they're resolved), which are otherwise unreadable NULs. */
function replaceCommandRefSentinelsInError(
  err: unknown,
  commandRefs: ReadonlyMap<number, CommandBuilder> | undefined,
): unknown {
  if (commandRefs == null) {
    return err;
  }
  // the parser throws strings rather than errors
  if (typeof err === "string") {
    return getDisplayText(err, commandRefs);
  }
  if (err instanceof Error) {
    err.message = getDisplayText(err.message, commandRefs);
  }
  return err;
}

function getDisplayText(
  text: string,
  commandRefs: ReadonlyMap<number, CommandBuilder> | undefined,
  redirectCommandRefs?: ReadonlyMap<number, CommandBuilder> | undefined,
): string {
  // resolve this command's own redirect fds BEFORE injecting arg-ref display
  // text below. an arg-ref's resolved text can contain a residual `<&<fd>` (a
  // non-builder stream it reads from correctly keeps its fd form), and fd
  // numbers collide across nesting levels since each `templateInner` restarts
  // at 3 — running this after injection would let this rewrite clobber the
  // inner's identically-numbered fd. running first, it only ever sees this
  // command's own `<&<fd>`, each unique within one level.
  if (redirectCommandRefs != null) {
    // an interpolated command in an input redirect executes as `<&<fd>` (the
    // reader is wired to that fd), which is meaningless to a reader — rewrite
    // it back to `cat < $(echo 1)`. only the fds we generated for a command
    // builder are rewritten, so a user-written `<&N`/`>&N` or a non-builder
    // stream reader keeps its fd form. a single left-to-right pass (rather than
    // one global replace per fd) ensures an fd's injected display text is never
    // re-scanned — otherwise a later fd could match an identical number inside
    // it (ex. a nested non-builder `<&4` vs an outer redirect at fd 4).
    text = text.replace(/<&(\d+)(?![0-9])/g, (match, fdText) => {
      const refBuilder = redirectCommandRefs.get(Number(fdText));
      if (refBuilder == null) {
        return match;
      }
      const refCommand = getCommandBuilderState(refBuilder).command;
      return `< $(${refCommand == null ? "<unresolved>" : getDisplayCommandText(refCommand)})`;
    });
  }
  if (commandRefs != null) {
    text = replaceCommandRefSentinelsInText(text, (id) => {
      const refBuilder = commandRefs.get(id);
      const refCommand = refBuilder == null ? undefined : getCommandBuilderState(refBuilder).command;
      return `$(${refCommand == null ? "<unresolved>" : getDisplayCommandText(refCommand)})`;
    });
  }
  return text;
}

function writableStreamFromShellPipeWriter(writer: StreamFdReaderStderr): WritableStream<Uint8Array> {
  return new WritableStream({
    async write(chunk) {
      await writer.writeAll(chunk);
    },
  });
}

/** Wrap a writer with the right sync/async error-context tap based on
 * whether the inner exposes async `write` or sync `writeSync` — mirrors
 * the same dispatch `ShellPipeWriter.write` uses, so the wrapper appears
 * to be the same kind of writer as its inner. */
function wrapWithErrorTailCapture(
  inner: Writer | WriterSync,
  ring: ByteRingBuffer,
): Writer | WriterSync {
  if ("write" in inner) {
    return new ErrorTailCaptureWriter(inner, ring);
  }
  return new ErrorTailCaptureWriterSync(inner, ring);
}

/** Format the suffix appended to the error message from the already-decoded
 * stdout/stderr strings. In combined mode, the output is rendered without
 * stream labels. Returns `""` when both are empty. */
function formatErrorTailSuffix(
  stdoutText: string,
  stderrText: string,
  isCombined: boolean,
): string {
  if (stdoutText.length === 0 && stderrText.length === 0) return "";
  if (isCombined) {
    const combined = stdoutText.length > 0 ? stdoutText : stderrText;
    return `\n\n${stripTrailingNewline(combined)}`;
  }
  // when only one stream has content, surface it without a label so the
  // common case (just stderr) reads naturally. when both have content,
  // prefix each so the reader can tell which is which.
  let suffix = "";
  if (stderrText.length > 0 && stdoutText.length > 0) {
    suffix += `\n\nstderr:\n${stripTrailingNewline(stderrText)}`;
    suffix += `\n\nstdout:\n${stripTrailingNewline(stdoutText)}`;
  } else if (stderrText.length > 0) {
    suffix += `\n\n${stripTrailingNewline(stderrText)}`;
  } else {
    suffix += `\n\n${stripTrailingNewline(stdoutText)}`;
  }
  return suffix;
}

function stripTrailingNewline(text: string): string {
  if (text.endsWith("\r\n")) return text.slice(0, -2);
  if (text.endsWith("\n")) return text.slice(0, -1);
  return text;
}

/** Translate the user-facing `TailDisplayOptions` plus the surrounding
 * command context into the constructor-ready shape `InheritTailWriter`
 * expects. The user's `header` callback (if any) is pre-bound with the
 * command text here so the renderer (which only knows `size`) can call
 * it uniformly per draw. */
function resolveTailWriterOptions(
  display: TailDisplayOptions,
  command: string,
  promoteHeaderOnSuccess: boolean,
): InheritTailWriterOptions {
  const headerOpt = display.header;
  let header: InheritTailWriterOptions["header"];
  let headerVerbatim = false;
  if (headerOpt === false) {
    header = undefined;
  } else if (typeof headerOpt === "function") {
    header = ({ size }) => headerOpt({ command, size });
    headerVerbatim = true;
  } else if (typeof headerOpt === "string") {
    header = headerOpt;
    headerVerbatim = true;
  } else {
    header = command;
  }
  return {
    maxLines: display.maxLines,
    header,
    headerVerbatim,
    errorHeader: command,
    promoteHeaderOnSuccess,
  };
}

export function buildEnv(
  env: Readonly<Record<string, string | undefined>>,
  clearEnv: boolean,
  caseInsensitive = isWindows,
  baseEnv?: Record<string, string>,
) {
  const result = clearEnv ? {} : baseEnv ? { ...baseEnv } : getRealEnvVars();
  const envKeys = Object.keys(env);
  if (envKeys.length === 0) {
    return result;
  }
  let upperToKey: Map<string, string> | undefined;
  if (caseInsensitive) {
    upperToKey = new Map();
    for (const key of Object.keys(result)) {
      upperToKey.set(key.toUpperCase(), key);
    }
  }
  for (const key of envKeys) {
    const value = env[key];
    if (upperToKey != null) {
      const upper = key.toUpperCase();
      const existing = upperToKey.get(upper);
      if (existing != null && existing !== key) {
        delete result[existing];
      }
      if (value == null) {
        delete result[key];
        upperToKey.delete(upper);
      } else {
        result[key] = value;
        upperToKey.set(upper, key);
      }
    } else if (value == null) {
      delete result[key];
    } else {
      result[key] = value;
    }
  }
  return result;
}

function getUnsetEnvVars(env: Readonly<Record<string, string | undefined>>): string[] | undefined {
  let unset: string[] | undefined;
  for (const key of Object.keys(env)) {
    if (env[key] == null) {
      unset ??= [];
      unset.push(key);
    }
  }
  return unset;
}

/** Escapes a single argument for safe interpolation into a shell command. */
export function escapeArg(arg: string): string {
  // very basic for now
  if (/^[A-Za-z0-9]+$/.test(arg)) {
    return arg;
  } else {
    return `'${arg.replaceAll("'", `'"'"'`)}'`;
  }
}

/** Wraps a value so that it is interpolated into a template literal command
 * without being shell-escaped. Use {@link rawArg} to construct one. */
export class RawArg<T> {
  #value: T;

  /** Creates a new `RawArg` wrapping the provided value. */
  constructor(value: T) {
    this.#value = value;
  }

  /** The wrapped value that will be used as-is during template substitution. */
  get value(): T {
    return this.#value;
  }
}

/** Creates a `RawArg` wrapping the provided value so it bypasses shell
 * argument escaping when interpolated into a template literal command. */
export function rawArg<T>(arg: T): RawArg<T> {
  return new RawArg(arg);
}

const commandNamePattern = /^[a-zA-Z0-9-_]+$/;

function validateCommandName(command: string) {
  if (!commandNamePattern.test(command)) {
    throw new TypeError("Invalid command name");
  }
}

const SHELL_SIGNAL_CTOR_SYMBOL = Symbol();

interface KillSignalState {
  abortedCode: number | undefined;
  // the signal that caused the abort, retained so a later catch-up can replay
  // the exact signal rather than defaulting to SIGTERM and losing the code
  abortedSignal: Signal | undefined;
  listeners: ((signal: Signal) => void)[];
}

/** Similar to an AbortController, but for sending signals to commands. */
export class KillController {
  #state: KillSignalState;
  #killSignal: KillSignal;

  constructor() {
    this.#state = {
      abortedCode: undefined,
      abortedSignal: undefined,
      listeners: [],
    };
    this.#killSignal = new KillSignal(SHELL_SIGNAL_CTOR_SYMBOL, this.#state);
  }

  /** The associated `KillSignal` to attach to commands. */
  get signal(): KillSignal {
    return this.#killSignal;
  }

  /** Send a signal to the downstream child process. Note that SIGTERM,
   * SIGKILL, SIGABRT, SIGQUIT, SIGINT, or SIGSTOP will cause all the commands
   * to be considered "aborted" and will return a 124 exit code, while other
   * signals will just be forwarded to the commands.
   */
  kill(signal: Signal = "SIGTERM") {
    sendSignalToState(this.#state, signal);
  }
}

/** Listener for when a KillSignal is killed. */
export type KillSignalListener = (signal: Signal) => void;

/** Similar to `AbortSignal`, but for OS signals.
 *
 * A `KillSignal` is considered aborted if its controller
 * receives SIGTERM, SIGKILL, SIGABRT, SIGQUIT, SIGINT, or SIGSTOP.
 *
 * These can be created via a `KillController`.
 */
export class KillSignal {
  static {
    getAbortedSignalOf = (signal) => signal.#state.abortedSignal;
  }

  #state: KillSignalState;

  /** @internal */
  constructor(symbol: Symbol, state: KillSignalState) {
    if (symbol !== SHELL_SIGNAL_CTOR_SYMBOL) {
      throw new Error("Constructing instances of KillSignal is not permitted.");
    }
    this.#state = state;
  }

  /** Returns if the command signal has ever received a SIGTERM,
   * SIGKILL, SIGABRT, SIGQUIT, SIGINT, or SIGSTOP
   */
  get aborted(): boolean {
    return this.#state.abortedCode !== undefined;
  }

  /** Gets the exit code to use if aborted. */
  get abortedExitCode(): number | undefined {
    return this.#state.abortedCode;
  }

  /**
   * Causes the provided kill signal to be triggered when this
   * signal receives a signal.
   */
  linkChild(killSignal: KillSignal): { unsubscribe(): void } {
    const listener = (signal: Signal) => {
      sendSignalToState(killSignal.#state, signal);
    };
    this.addListener(listener);
    return {
      unsubscribe: () => {
        this.removeListener(listener);
      },
    };
  }

  /** Registers a listener that will be invoked whenever a signal is sent. */
  addListener(listener: KillSignalListener) {
    this.#state.listeners.push(listener);
  }

  /** Removes a previously registered listener. */
  removeListener(listener: KillSignalListener) {
    const index = this.#state.listeners.indexOf(listener);
    if (index >= 0) {
      this.#state.listeners.splice(index, 1);
    }
  }
}

/** Attaches parent `KillSignal` / `AbortSignal` sources to `controller`,
 * replaying the first already-aborted signal and returning disposables that
 * detach every registered listener. */
function attachParentSignals(
  signals: readonly (KillSignal | AbortSignal)[],
  controller: KillController,
): Disposable[] {
  const disposables: Disposable[] = [];
  let abortedSignal: Signal | undefined;
  for (const parent of signals) {
    if (parent instanceof KillSignal) {
      const listener = (sig: Signal) => {
        controller.kill(sig);
      };
      parent.addListener(listener);
      disposables.push({
        [Symbol.dispose]() {
          parent.removeListener(listener);
        },
      });
      if (abortedSignal == null && parent.aborted) {
        abortedSignal = getAbortedSignal(parent) ?? "SIGTERM";
      }
    } else {
      if (parent.aborted) {
        abortedSignal ??= "SIGTERM";
      } else {
        const listener = () => {
          controller.kill("SIGTERM");
        };
        parent.addEventListener("abort", listener, { once: true });
        disposables.push({
          [Symbol.dispose]() {
            parent.removeEventListener("abort", listener);
          },
        });
      }
    }
  }
  if (abortedSignal != null) {
    controller.kill(abortedSignal);
  }
  return disposables;
}

function sendSignalToState(state: KillSignalState, signal: Signal) {
  const code = getSignalAbortCode(signal);
  if (code !== undefined) {
    state.abortedCode = code;
    state.abortedSignal = signal;
  }
  // copy in case a listener adds/removes listeners while being invoked
  for (const listener of [...state.listeners]) {
    try {
      listener(signal);
    } catch (err) {
      // a throwing listener must not prevent the remaining listeners from
      // receiving the signal (ex. the ones forwarding the kill to child
      // processes), so surface it as an uncaught error instead
      queueMicrotask(() => {
        throw err;
      });
    }
  }
}

export function getSignalAbortCode(signal: Signal) {
  // consider the command aborted if the signal is any one of these
  switch (signal) {
    case "SIGTERM":
      return 128 + 15;
    case "SIGKILL":
      return 128 + 9;
    case "SIGABRT":
      return 128 + 6;
    case "SIGQUIT":
      return 128 + 3;
    case "SIGINT":
      return 128 + 2;
    case "SIGSTOP":
      // should SIGSTOP be considered an abort?
      return 128 + 19;
    default:
      return undefined;
  }
}

export function template(strings: TemplateStringsArray, exprs: TemplateExpr[]): CommandBuilderStateCommand {
  return templateInner(strings, exprs, escapeArg);
}

export function templateRaw(strings: TemplateStringsArray, exprs: TemplateExpr[]): CommandBuilderStateCommand {
  return templateInner(strings, exprs, undefined);
}

/** A template expression that can be substituted into a command outside of
 * an input/output redirect context. */
export type NonRedirectTemplateExpr =
  | string
  | number
  | boolean
  | Path
  | Uint8Array
  | CommandResult
  | CommandBuilder
  | RawArg<NonRedirectTemplateExpr>
  | { toString(): string; catch?: never };
/** Any value that may be interpolated into a `$` template literal command. */
export type TemplateExpr =
  | NonRedirectTemplateExpr
  | NonRedirectTemplateExpr[]
  | ReadableStream<Uint8Array>
  | {
    // type is unfortunately not that great
    [readable: symbol]: () => ReadableStream<Uint8Array>;
  }
  | (() => ReadableStream<Uint8Array>)
  // for input redirects only
  | {
    // type is unfortunately not that great
    [writable: symbol]: () => WritableStream<Uint8Array>;
  }
  | WritableStream<Uint8Array>
  | (() => WritableStream<Uint8Array>);

function templateInner(
  strings: TemplateStringsArray,
  exprs: TemplateExpr[],
  escape: ((arg: string) => string) | undefined,
): CommandBuilderStateCommand {
  let nextStreamFd = 3;
  let text = "";
  let streams: StreamFds | undefined;
  let commandRefs: Map<number, CommandBuilder> | undefined;
  let redirectCommandRefs: Map<number, CommandBuilder> | undefined;
  const exprsCount = exprs.length;
  const redirectScanner = createRedirectScanner();
  const registerCommandRef = (builder: CommandBuilder): string => {
    commandRefs ??= new Map();
    const id = commandRefs.size;
    commandRefs.set(id, builder);
    return commandRefSentinel(id);
  };
  for (let i = 0; i < Math.max(strings.length, exprs.length); i++) {
    if (strings.length > i) {
      const segment = strings[i];
      // the engine cooks the template when it parses the literal, leaving a
      // segment undefined if its escape sequences aren't valid JavaScript—so
      // this is settled before templateInner ever runs. The raw segment is
      // always a string in that case, so quote it: it's the only signal the
      // user gets about where the offending backslash is. Every backslash in it
      // needs escaping, not just the ones that failed to cook, because the rest
      // silently cook to something else (ex. `\t` in a Windows path).
      if (segment === undefined) {
        throw new TypeError(
          `Command text contains an invalid JavaScript escape sequence in \`${strings.raw[i]}\`. `
            + "Escape each backslash in it to use them literally (ex. `\\\\unicode`), or "
            + "interpolate the value instead (ex. a path via the `$.path(...)` API).",
        );
      }
      assertNoNullChar(segment, "Command text");
      text += segment;
    }
    if (exprs.length > i) {
      try {
        const expr = exprs[i];
        if (expr == null) {
          throw "Expression was null or undefined.";
        }
        const inputOrOutputRedirect = redirectScanner.scan(text);
        if (inputOrOutputRedirect === "<") {
          if (expr instanceof Path) {
            text += templateLiteralExprToString(expr, escape, registerCommandRef);
          } else if (expr instanceof CommandBuilder) {
            handleCommandBuilderRedirect(unwrapCommandBuilder(expr) ?? expr);
          } else if (typeof expr === "string") {
            handleReadableStream(() =>
              new ReadableStream({
                start(controller) {
                  controller.enqueue(textEncoder.encode(expr));
                  controller.close();
                },
              })
            );
          } else if (expr instanceof ReadableStream) {
            handleReadableStream(() => expr);
          } else if ((expr as any)?.[symbols.readable]) {
            handleReadableStream(() => {
              const stream = (expr as any)[symbols.readable]?.();
              if (!(stream instanceof ReadableStream)) {
                throw new TypeError(
                  "Expected a ReadableStream or an object with a [$.symbols.readable] method "
                    + `that returns a ReadableStream at expression ${i + 1}/${exprsCount}.`,
                );
              }
              return stream;
            });
          } else if (expr instanceof FsFileWrapper) {
            handleReadableStream(() => expr.readable);
          } else if (expr instanceof Uint8Array) {
            handleReadableStream(() => {
              return new ReadableStream({
                start(controller) {
                  controller.enqueue(expr);
                  controller.close();
                },
              });
            });
          } else if (expr instanceof Response) {
            handleReadableStream(() => {
              return expr.body ?? new ReadableStream({
                start(controller) {
                  controller.close();
                },
              });
            });
          } else if (expr instanceof Function) {
            handleReadableStream(() => {
              try {
                const result = expr();
                if (!(result instanceof ReadableStream)) {
                  throw new TypeError("Function did not return a ReadableStream.");
                }
                return result;
              } catch (err) {
                throw new Error(
                  `Error getting ReadableStream from function at `
                    + `expression ${i + 1}/${exprsCount}. ${errorToString(err)}`,
                );
              }
            });
          } else {
            throw new TypeError("Unsupported object provided to input redirect.");
          }
        } else if (inputOrOutputRedirect === ">") {
          if (expr instanceof Path) {
            text += templateLiteralExprToString(expr, escape, registerCommandRef);
          } else if (expr instanceof WritableStream) {
            handleWritableStream(() => expr);
          } else if (expr instanceof Uint8Array) {
            handleWritableStream(() => {
              let pos = 0;
              return new WritableStream<Uint8Array>({
                write(chunk) {
                  const nextPos = chunk.length + pos;
                  if (nextPos > expr.length) {
                    const chunkLength = expr.length - pos;
                    expr.set(chunk.subarray(0, chunkLength), pos); // fill as much as we can
                    throw new Error(`Overflow writing ${nextPos} bytes to Uint8Array (length: ${expr.length}).`);
                  }
                  expr.set(chunk, pos);
                  pos = nextPos;
                },
              });
            });
          } else if (expr instanceof FsFileWrapper) {
            handleWritableStream(() => expr.writable);
          } else if ((expr as any)?.[symbols.writable]) {
            handleWritableStream(() => {
              const stream = (expr as any)[symbols.writable]?.();
              if (!(stream instanceof WritableStream)) {
                throw new TypeError(
                  `Expected a WritableStream or an object with a [$.symbols.writable] method `
                    + `that returns a WritableStream at expression ${i + 1}/${exprsCount}.`,
                );
              }
              return stream;
            });
          } else if (expr instanceof Function) {
            handleWritableStream(() => {
              try {
                const result = expr();
                if (!(result instanceof WritableStream)) {
                  throw new TypeError("Function did not return a WritableStream.");
                }
                return result;
              } catch (err) {
                throw new Error(
                  `Error getting WritableStream from function at `
                    + `expression ${i + 1}/${exprsCount}. ${errorToString(err)}`,
                );
              }
            });
          } else if (typeof expr === "string") {
            throw new TypeError(
              "Cannot provide strings to output redirects. Did you mean to provide a path instead via the `$.path(...)` API?",
            );
          } else {
            throw new TypeError("Unsupported object provided to output redirect.");
          }
        } else {
          text += templateLiteralExprToString(expr, escape, registerCommandRef);
        }
      } catch (err) {
        const startMessage = exprsCount === 1
          ? "Failed resolving expression in command."
          : `Failed resolving expression ${i + 1}/${exprsCount} in command.`;
        const message = `${startMessage} ${errorToString(err)}`;
        if (err instanceof TypeError) {
          throw new TypeError(message);
        } else {
          throw new Error(message);
        }
      }
    }
  }
  return {
    text,
    fds: streams,
    commandRefs,
    redirectCommandRefs,
  };

  function handleReadableStream(createStream: () => ReadableStream) {
    streams ??= new StreamFds();
    const fd = nextStreamFd++;
    streams.insertReader(fd, () => {
      const reader = createStream().getReader();
      return {
        ...readerFromStreamReader(reader),
        [Symbol.dispose]() {
          reader.releaseLock();
        },
      };
    });
    appendStreamFd(fd);
  }

  function handleWritableStream(createStream: () => WritableStream) {
    streams ??= new StreamFds();
    const fd = nextStreamFd++;
    streams.insertWriter(fd, () => {
      const stream = createStream();
      const writer = stream.getWriter();
      return {
        ...writerFromStreamWriter(writer),
        async [Symbol.asyncDispose]() {
          writer.releaseLock();
          try {
            await stream.close();
          } catch {
            // ignore, the stream may have errored
          }
        },
      };
    });
    appendStreamFd(fd);
  }

  function handleCommandBuilderRedirect(builder: CommandBuilder) {
    streams ??= new StreamFds();
    const fd = nextStreamFd++;
    streams.insertReader(fd, (opts) => createInterpolatedCommandRedirectReader(builder, opts));
    // remember the builder so the display path can render `<&<fd>` back as a
    // readable `< $(...)` (the executed text keeps the fd form)
    redirectCommandRefs ??= new Map();
    redirectCommandRefs.set(fd, builder);
    appendStreamFd(fd);
  }

  /** Makes the pending redirect operator target the stream's fd
   * (ex. `cat < ` becomes `cat <&3`). */
  function appendStreamFd(fd: number) {
    text = text.trimEnd() + "&" + fd;
    redirectScanner.resyncAfterRedirect(text);
  }
}

/** Creates a scanner that detects a trailing redirect operator that the next
 * expression redirects to. Quoted operators are literal text rather than a
 * redirect (ex. the `<` in `` $`echo 'a < ${expr}'` ``), so the quoting is
 * tracked to the end.
 *
 * Scanning is incremental because the text grows with every expression and
 * an expression may be megabytes large—rescanning from the start each time
 * would make building a command quadratic.
 */
export function createRedirectScanner(): {
  scan(text: string): "<" | ">" | undefined;
  resyncAfterRedirect(text: string): void;
} {
  let quoteChar: '"' | "'" | undefined;
  let escaped = false;
  let inComment = false;
  let atWordStart = true;
  let redirect: "<" | ">" | undefined;
  let scannedLength = 0;
  return {
    /** Scans whatever text was appended since the previous call and returns
     * the redirect operator that an expression substituted here would
     * redirect to. */
    scan(text: string): "<" | ">" | undefined {
      for (let i = scannedLength; i < text.length; i++) {
        const char = text[i];
        if (inComment) {
          if (char === "\n") {
            inComment = false;
            atWordStart = true;
          }
          continue;
        }
        if (quoteChar === "'") {
          // a backslash isn't an escape within single quotes
          if (char === "'") {
            quoteChar = undefined;
          }
          atWordStart = false;
          redirect = undefined;
        } else if (escaped) {
          escaped = false; // the escaped character is literal text
          atWordStart = false;
          redirect = undefined;
        } else if (char === "\\") {
          escaped = true;
          atWordStart = false;
          redirect = undefined;
        } else if (quoteChar === '"') {
          if (char === '"') {
            quoteChar = undefined;
          }
          atWordStart = false;
          redirect = undefined;
        } else if (char === "#" && atWordStart) {
          inComment = true;
          redirect = undefined;
        } else if (char === '"' || char === "'") {
          quoteChar = char;
          atWordStart = false;
          redirect = undefined;
        } else if (char === "<" || char === ">") {
          redirect = char;
          atWordStart = true;
        } else if (isWhitespace(char)) {
          // newlines and other whitespace may separate a redirect operator from its target
          atWordStart = true;
        } else if (char === ";" || char === "&" || char === "|" || char === "(" || char === ")") {
          redirect = undefined;
          atWordStart = true;
        } else {
          atWordStart = false;
          redirect = undefined;
        }
      }
      scannedLength = text.length;
      return redirect;
    },
    /** Resyncs after the pending redirect's trailing whitespace was replaced
     * with a stream's fd (ex. `cat < ` becomes `cat <&3`).
     *
     * Only call this with the text of a redirect that {@link scan} just
     * returned—the text may now be shorter than what was scanned, so resuming
     * from its end is only correct because everything up to the operator was
     * already scanned.
     *
     * None of the rewrite can affect the quoting: a redirect is only pending
     * outside of quotes with no escape pending, only whitespace is removed,
     * and the appended `&<fd>` is plain text that satisfies the redirect. */
    resyncAfterRedirect(text: string) {
      redirect = undefined;
      atWordStart = false;
      scannedLength = text.length;
    },
  };
}

/** Equivalent to `/\s/`, but avoids the regex for the ascii characters that
 * make up nearly all command text. */
function isWhitespace(char: string) {
  const code = char.charCodeAt(0);
  if (code < 0x80) {
    // space, tab, line feed, vertical tab, form feed and carriage return
    return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  }
  return /\s/.test(char);
}

function templateLiteralExprToString(
  expr: TemplateExpr,
  escape: ((arg: string) => string) | undefined,
  registerCommandRef: (builder: CommandBuilder) => string,
): string {
  let result: string;
  if (typeof expr === "string") {
    result = expr;
  } else if (expr instanceof Array) {
    return expr.map((e) => templateLiteralExprToString(e, escape, registerCommandRef)).join(" ");
  } else if (expr instanceof CommandResult) {
    // remove last newline
    result = expr.stdout.replace(/\r?\n$/, "");
  } else if (expr instanceof CommandBuilder) {
    // substitute a sentinel that the executor lazily resolves to the
    // command builder's stdout when evaluating the surrounding word
    // (unwrapping the non-thenable proxy handed to beforeCommand callbacks)
    return registerCommandRef(unwrapCommandBuilder(expr) ?? expr);
  } else if (expr instanceof RawArg) {
    return templateLiteralExprToString(expr.value, undefined, registerCommandRef);
  } else if (typeof expr === "object" && expr.toString === Object.prototype.toString) {
    if (expr instanceof Promise) {
      throw new TypeError("Provided object was a Promise. Please await it before providing it.");
    } else {
      throw new TypeError("Provided object does not override `toString()`.");
    }
  } else {
    result = `${expr}`;
  }
  assertNoNullChar(result, "Provided value");
  return escape ? escape(result) : result;
}

/** Command ref sentinels are delimited by NUL, so NUL must never reach the
 * command text from a value, otherwise a value that happened to contain a
 * sentinel would be resolved as an interpolated command. It's never valid in
 * a command anyway. */
function assertNoNullChar(text: string, subject: string): void {
  if (text.includes("\0")) {
    throw new TypeError(`${subject} cannot contain the NUL character (\\0).`);
  }
}

function writerFromStreamWriter(
  streamWriter: WritableStreamDefaultWriter<Uint8Array>,
): Writer {
  return {
    async write(p: Uint8Array): Promise<number> {
      await streamWriter.ready;
      await streamWriter.write(p);
      return p.length;
    },
  };
}

function isAwaitableReadable(value: unknown): value is AwaitableReadable {
  return value != null
    && (typeof value === "object" || typeof value === "function")
    && typeof (value as { then?: unknown }).then === "function";
}

// V8's zero-cost async stack traces follow the await chain. Once the
// rejection path enters an async executor and calls `reject(err)`, the
// awaiter is no longer reachable — so errors thrown from a failed command
// don't include the user's `await $\`cmd\`` frame. To work around this we
// snapshot the caller's stack at the library entry point (`.then`/`.spawn`)
// while the user's frame is still on the call stack, and append it to the
// error's stack right before rejecting.
function captureCallerStack(skipUpTo: (...args: never[]) => unknown): string | undefined {
  const captureFn = (Error as { captureStackTrace?: (target: object, skipUpTo: Function) => void }).captureStackTrace;
  if (captureFn == null) {
    return new Error().stack;
  }
  const holder: { stack?: string } = {};
  captureFn(holder, skipUpTo);
  return holder.stack;
}

// maps a non-thenable Proxy back to the real CommandBuilder it wraps
const proxyToCommandBuilder = new WeakMap<CommandBuilder, CommandBuilder>();

/** Wraps a `CommandBuilder` in a Proxy that hides `.then`, so it isn't detected
 * as a thenable by Promise machinery. Methods that return another
 * `CommandBuilder` (e.g. `.env(...)`) return a similarly wrapped Proxy, so
 * chaining inside a `beforeCommand` callback stays "non-thenable" all the way
 * through. Methods called on the proxy run with `this === target`, so private
 * fields keep working. */
function wrapCommandBuilderNonThenable(builder: CommandBuilder): CommandBuilder {
  const proxy = new Proxy(builder, {
    get(target, prop, _receiver) {
      // hide `.then` so Promise.resolve / await don't see a thenable here
      if (prop === "then") return undefined;
      const value = Reflect.get(target, prop, target);
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          const result = (value as (...a: unknown[]) => unknown).apply(target, args);
          if (result instanceof CommandBuilder) {
            return wrapCommandBuilderNonThenable(result);
          }
          return result;
        };
      }
      return value;
    },
  }) as CommandBuilder;
  proxyToCommandBuilder.set(proxy, builder);
  return proxy;
}

function unwrapCommandBuilder(result: unknown): CommandBuilder | undefined {
  if (result instanceof CommandBuilder) {
    return proxyToCommandBuilder.get(result) ?? result;
  }
  if (result != null && typeof result === "object" && "commandBuilder" in result) {
    const inner = (result as { commandBuilder: unknown }).commandBuilder;
    if (inner instanceof CommandBuilder) {
      return proxyToCommandBuilder.get(inner) ?? inner;
    }
  }
  return undefined;
}

function attachCallerStack(err: unknown, callerStack: string | undefined): void {
  if (callerStack == null || !(err instanceof Error)) {
    return;
  }
  // callerStack is of the form "Error\n    at ...\n    at ..." — drop the
  // leading "Error" marker so the frames concatenate cleanly. older V8
  // versions (before https://crrev.com/c/6826001) don't propagate async
  // frames through thenable `.then` calls, leaving us with just "Error"
  // and nothing useful to append.
  const newlineIdx = callerStack.indexOf("\n");
  if (newlineIdx === -1) return;
  const frames = callerStack.slice(newlineIdx + 1);
  if (frames.length === 0) return;
  err.stack = err.stack == null ? frames : `${err.stack}\n${frames}`;
}

function splitLines(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  while (true) {
    const nl = text.indexOf("\n", start);
    if (nl === -1) break;
    // strip \r when it immediately precedes \n
    const end = nl > start && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    lines.push(text.substring(start, end));
    start = nl + 1;
  }
  // a final line ending does not produce a trailing blank line
  if (start < text.length) lines.push(text.substring(start));
  return lines;
}

function throwBeforeCommandSpawnError(): never {
  // hooks may be async, but `.spawn()` is synchronous and must hand back a
  // CommandChild whose pipedStdout/pipedStderr buffers and kill controller
  // are already wired up. resolve async hooks via `await` instead, or use
  // `.beforeCommandSync()` for sync-only hooks that work with `.spawn()`.
  throw new Error(
    ".spawn() cannot be used when .beforeCommand() hooks are registered; "
      + "await the builder, call .then(), or use .beforeCommandSync() instead.",
  );
}

async function* iterateLines(
  builder: CommandBuilder,
  kind: "stdout" | "stderr",
  callerStack: string | undefined,
): AsyncIterableIterator<string> {
  let decoder: TextDecoder;
  let child: CommandChild;
  try {
    const state = await resolveCommandBuilderState(builder);
    // construct TextDecoder before spawning so an invalid encoding fails fast
    // without spawning and leaking a child process
    decoder = state.encoding ? new TextDecoder(state.encoding) : new TextDecoder();
    child = parseAndSpawnCommand(state, callerStack);
  } catch (err) {
    attachCallerStack(err, callerStack);
    throw err;
  }
  let stream: ReadableStream<Uint8Array>;
  try {
    stream = kind === "stdout" ? child.stdout() : child.stderr();
  } catch (err) {
    child.kill();
    try {
      await child;
    } catch {
      // ignore
    }
    attachCallerStack(err, callerStack);
    throw err;
  }
  const reader = stream.getReader();
  let buffer = "";
  let completed = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length === 0) continue;
      buffer += decoder.decode(value, { stream: true });
      let start = 0;
      while (true) {
        const nl = buffer.indexOf("\n", start);
        if (nl === -1) break;
        // strip \r when it immediately precedes \n
        const end = nl > start && buffer.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
        yield buffer.substring(start, end);
        start = nl + 1;
      }
      if (start > 0) buffer = buffer.substring(start);
    }
    buffer += decoder.decode();
    // a final line ending does not produce a trailing blank line
    if (buffer !== "") yield buffer;
    completed = true;
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
    if (!completed) {
      child.kill();
      try {
        await child;
      } catch {
        // swallow — the child was killed because iteration was abandoned
      }
    } else {
      await child;
    }
  }
}

function defaultPrintCommandLogger(cmd: string) {
  // deno-lint-ignore no-console
  console.error(colors.white(">"), colors.blue(cmd));
}

function createDefaultCommandBuilderState(): CommandBuilderState {
  return {
    command: undefined,
    combinedStdoutStderr: false,
    stdin: "inherit",
    stdout: defaultInheritWriter,
    stderr: defaultInheritWriter,
    tailDisplay: false,
    errorTail: false,
    noThrow: false,
    env: emptyEnv,
    cwd: undefined,
    commands: builtInCommands,
    clearEnv: false,
    exportEnv: false,
    printCommand: false,
    printCommandLogger: new LoggerTreeBox(defaultPrintCommandLogger),
    timeout: undefined,
    signals: undefined,
    processTracker: undefined,
    encoding: undefined,
    shellOptions: emptyShellOptions,
    beforeCommand: undefined,
    beforeCommandSync: undefined,
  };
}
