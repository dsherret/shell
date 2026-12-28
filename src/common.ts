import * as fs from "node:fs";
import * as path from "node:path";
import { staticText } from "@david/console-static-text";
import { open } from "./fsFile.ts";
import type { Reader } from "./pipes.ts";

export const isWindows: boolean = process.platform === "win32";

/** A snapshot of `process.env` with `undefined` values filtered out. */
export function getRealEnvVars(): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of Object.keys(process.env)) {
    const value = process.env[key];
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

interface Symbols {
  /** Use this symbol to enable the provided object to be written to in
   * an output redirect within a template literal expression.
   *
   * @example
   * ```ts
   * class MyClass {
   *   [$.symbols.writable](): WritableStream<Uint8Array> {
   *     // return a WritableStream here
   *   }
   * }
   * const myObj = new MyClass();
   * await $`echo 1 > ${myObj}`;
   * ```
   */
  readonly writable: symbol;
  /** Use this symbol to enable the provided object to be read from in
   * an input redirect within a template literal expression.
   *
   * @example
   * ```ts
   * class MyClass {
   *   [$.symbols.readable](): ReadableStream<Uint8Array> {
   *     // return a ReadableStream here
   *   }
   * }
   * const myObj = new MyClass();
   * await $`gzip < ${myObj}`;
   * ```
   */
  readonly readable: symbol;
}

export const symbols: Symbols = {
  writable: Symbol.for("dax.writableStream"),
  readable: Symbol.for("dax.readableStream"),
};

/**
 * Delay used for certain actions.
 *
 * @remarks Providing just a number will use milliseconds.
 */
export type Delay =
  | number
  | `${number}ms`
  | `${number}s`
  | `${number}m`
  | `${number}m${number}s`
  | `${number}h`
  | `${number}h${number}m`
  | `${number}h${number}m${number}s`;

/** Converts a {@link Delay} value into the equivalent number of milliseconds. */
export function delayToMs(delay: Delay): number {
  if (typeof delay === "number") {
    if (!Number.isFinite(delay) || delay < 0) {
      throw new Error(`Invalid delay value: ${delay}`);
    }
    return delay;
  } else if (typeof delay === "string") {
    // code seems kind of repetitive
    const msMatch = delay.match(/^([0-9]+\.?[0-9]*)ms$/);
    if (msMatch != null) {
      return Math.round(parseFloat(msMatch[1]));
    }
    const secondsMatch = delay.match(/^([0-9]+\.?[0-9]*)s$/);
    if (secondsMatch != null) {
      return Math.round(parseFloat(secondsMatch[1]) * 1000);
    }
    const minutesMatch = delay.match(/^([0-9]+\.?[0-9]*)m$/);
    if (minutesMatch != null) {
      return Math.round(parseFloat(minutesMatch[1]) * 1000 * 60);
    }
    const minutesSecondsMatch = delay.match(/^([0-9]+\.?[0-9]*)m([0-9]+\.?[0-9]*)s$/);
    if (minutesSecondsMatch != null) {
      return Math.round(
        parseFloat(minutesSecondsMatch[1]) * 1000 * 60
          + parseFloat(minutesSecondsMatch[2]) * 1000,
      );
    }
    const hoursMatch = delay.match(/^([0-9]+\.?[0-9]*)h$/);
    if (hoursMatch != null) {
      return Math.round(parseFloat(hoursMatch[1]) * 1000 * 60 * 60);
    }
    const hoursMinutesMatch = delay.match(/^([0-9]+\.?[0-9]*)h([0-9]+\.?[0-9]*)m$/);
    if (hoursMinutesMatch != null) {
      return Math.round(
        parseFloat(hoursMinutesMatch[1]) * 1000 * 60 * 60
          + parseFloat(hoursMinutesMatch[2]) * 1000 * 60,
      );
    }
    const hoursMinutesSecondsMatch = delay.match(/^([0-9]+\.?[0-9]*)h([0-9]+\.?[0-9]*)m([0-9]+\.?[0-9]*)s$/);
    if (hoursMinutesSecondsMatch != null) {
      return Math.round(
        parseFloat(hoursMinutesSecondsMatch[1]) * 1000 * 60 * 60
          + parseFloat(hoursMinutesSecondsMatch[2]) * 1000 * 60
          + parseFloat(hoursMinutesSecondsMatch[3]) * 1000,
      );
    }
  }

  throw new Error(`Unknown delay value: ${delay}`);
}

export function resolvePath(cwd: string, arg: string) {
  return path.resolve(path.isAbsolute(arg) ? arg : path.join(cwd, arg));
}

export class Box<T> {
  constructor(public value: T) {
  }
}

export class TreeBox<T> {
  #value: T | TreeBox<T>;

  constructor(value: T | TreeBox<T>) {
    this.#value = value;
  }

  getValue(): T {
    let tree: TreeBox<T> = this;
    while (tree.#value instanceof TreeBox) {
      tree = tree.#value;
    }
    return tree.#value;
  }

  setValue(value: T): void {
    this.#value = value;
  }

  createChild(): TreeBox<T> {
    return new TreeBox(this);
  }
}

/** A special kind of tree box that wraps logging so that terminal static
 * text (e.g. a host's progress bars) is momentarily cleared during writes. */
export class LoggerTreeBox extends TreeBox<(...args: any[]) => void> {
  override getValue(): (...args: any[]) => void {
    const innerValue = super.getValue();
    return (...args: any[]) => {
      return staticText.withTempClear(() => {
        innerValue(...args);
      });
    };
  }

  override createChild(): LoggerTreeBox {
    return new LoggerTreeBox(this);
  }
}

/** Calls `stat` and returns `undefined` when the path is missing, has a non-directory parent, or hits a symlink loop. */
export async function safeStat(path: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.stat(path);
  } catch (err) {
    const code = (err as any)?.code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
      return undefined;
    } else {
      throw err;
    }
  }
}

/** Calls `lstat` and returns `undefined` when the path is missing or has a non-directory parent. */
export async function safeLstat(path: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.lstat(path);
  } catch (err) {
    const code = (err as any)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return undefined;
    } else {
      throw err;
    }
  }
}

/**
 * Gets an executable shebang from the provided file path.
 * @returns
 * - An object outlining information about the shebang.
 * - `undefined` if the file exists, but doesn't have a shebang.
 * - `false` if the file does NOT exist.
 */
export async function getExecutableShebangFromPath(path: string) {
  try {
    const file = await open(path, { read: true });
    try {
      return await getExecutableShebang(file);
    } finally {
      try {
        file.close();
      } catch {
        // ignore
      }
    }
  } catch (err) {
    const code = (err as any)?.code;
    if (code === "ENOENT") {
      return false;
    }
    // execute-only binaries (e.g. mode 0111) cannot be opened for reading, so
    // treat unreadable or directory targets as having no shebang and let OS
    // execution handle them directly
    if (code === "EACCES" || code === "EPERM" || code === "EISDIR") {
      return undefined;
    }
    throw err;
  }
}

export interface ShebangInfo {
  stringSplit: boolean;
  command: string;
}

const decoder = new TextDecoder();
export async function getExecutableShebang(reader: Reader): Promise<ShebangInfo | undefined> {
  const text = "#!/usr/bin/env ";
  const buffer = new Uint8Array(text.length);
  let offset = 0;
  while (offset < text.length) {
    const bytesReadCount = await reader.read(buffer.subarray(offset));
    if (bytesReadCount == null || bytesReadCount === 0) {
      return undefined;
    }
    offset += bytesReadCount;
  }
  if (decoder.decode(buffer) !== text) {
    return undefined;
  }
  const line = (await readFirstLine(reader)).trim();
  if (line.length === 0) {
    return undefined;
  }
  const dashS = "-S ";
  if (line.startsWith(dashS)) {
    return {
      stringSplit: true,
      command: line.slice(dashS.length),
    };
  } else {
    return {
      stringSplit: false,
      command: line,
    };
  }
}

async function readFirstLine(reader: Reader) {
  const chunkSize = 1024;
  const chunkBuffer = new Uint8Array(chunkSize);
  const collectedChunks: Uint8Array[] = [];
  let totalLength = 0;

  while (true) {
    const bytesRead = await reader.read(chunkBuffer);
    if (bytesRead == null || bytesRead === 0) {
      break;
    }
    const currentChunk = chunkBuffer.subarray(0, bytesRead);
    const newlineIndex = currentChunk.indexOf(0x0A);

    if (newlineIndex !== -1) {
      if (collectedChunks.length === 0) {
        return decoder.decode(currentChunk.subarray(0, newlineIndex));
      }
      collectedChunks.push(currentChunk.subarray(0, newlineIndex));
      totalLength += newlineIndex;
      break;
    } else {
      // copy out of the reused chunkBuffer so subsequent reads don't overwrite it
      collectedChunks.push(currentChunk.slice());
      totalLength += bytesRead;
    }
  }

  const finalBytes = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of collectedChunks) {
    finalBytes.set(chunk, offset);
    offset += chunk.length;
  }
  return decoder.decode(finalBytes);
}

export function abortSignalToPromise(signal: AbortSignal) {
  const { resolve, promise } = Promise.withResolvers<void>();
  if (signal.aborted) {
    resolve();
    return {
      [Symbol.dispose]() {},
      promise,
    };
  }

  const listener = () => {
    signal.removeEventListener("abort", listener);
    resolve();
  };
  signal.addEventListener("abort", listener);
  return {
    [Symbol.dispose]() {
      signal.removeEventListener("abort", listener);
    },
    promise,
  };
}

// matches Node's libuv error prefix — "ENOENT: ...", "EISDIR: ...", etc.
const nodeErrorPrefix = /^E[A-Z0-9_]+: /;

export function errorToString(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(nodeErrorPrefix, "");
}
