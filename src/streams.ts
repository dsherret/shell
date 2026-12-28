import { getDenoGlobal, queryStdioNonBlockingLinux, writeAll, writeSyncAll } from "./fsFile.ts";
import type { Writer } from "./pipes.ts";

/** Process-level stdin abstraction. */
export interface Stdin {
  /** Reads up to `p.length` bytes into `p`, returning the number of bytes
   * read or `null` on EOF. When `signal` is provided and aborts before a
   * read completes, the returned promise rejects with `signal.reason` and
   * any bytes that arrive afterwards stay buffered for the next `read`. */
  read(p: Uint8Array, options?: { signal?: AbortSignal }): Promise<number | null>;
  /** A `ReadableStream` view of stdin, backed by {@link read} so it shares
   * the same fd without locking it. Cached so repeated access shares the
   * same stream until it is cancelled. */
  readonly readable: ReadableStream<Uint8Array>;
  /** Toggles raw mode on stdin when it is attached to a TTY. */
  setRaw(mode: boolean): void;
  /** Returns whether stdin is attached to a TTY. */
  isTerminal(): boolean;
}

/** Process-level stdout/stderr abstraction. */
export interface Stdout {
  /** Synchronously writes the provided bytes, returning how many were written. */
  writeSync(p: Uint8Array): number;
  /** Returns whether the stream is attached to a TTY. */
  isTerminal(): boolean;
}

/** Process-level stderr abstraction. Same shape as {@link Stdout}. */
export type Stderr = Stdout;

let cachedStdinReadable: ReadableStream<Uint8Array> | undefined;

function getStdinReadable(): ReadableStream<Uint8Array> {
  if (cachedStdinReadable !== undefined) return cachedStdinReadable;
  // Build the stream on top of `read` rather than `Readable.toWeb`, which
  // would permanently lock the fd to a web-stream adapter. Each pull reads in
  // paused mode and detaches, so accessing `.readable` then reading stdin
  // directly later still works. Cached so repeated access shares one stream.
  const abortController = new AbortController();
  return cachedStdinReadable = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const buf = new Uint8Array(16 * 1024);
      let bytesRead: number | null;
      try {
        bytesRead = await readStdin(buf, abortController.signal);
      } catch (err) {
        if (abortController.signal.aborted) return; // cancelled
        throw err;
      }
      if (bytesRead === null) controller.close();
      else controller.enqueue(buf.subarray(0, bytesRead));
    },
    cancel() {
      abortController.abort();
      cachedStdinReadable = undefined;
    },
  });
}

/** Default {@link Stdin} bound to the host process's stdin fd. */
export const stdin: Stdin = {
  read(p: Uint8Array, options?: { signal?: AbortSignal }): Promise<number | null> {
    return readStdin(p, options?.signal);
  },
  // todo: remove this as it's unused
  get readable(): ReadableStream<Uint8Array> {
    return getStdinReadable();
  },
  setRaw(mode: boolean): void {
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(mode);
    }
  },
  isTerminal(): boolean {
    return process.stdin.isTTY ?? false;
  },
};

/** Default {@link Stdout} bound to the host process's stdout fd. */
export const stdout: Stdout = {
  writeSync(p: Uint8Array): number {
    return writeSyncAll(1, p);
  },
  isTerminal(): boolean {
    return process.stdout.isTTY ?? false;
  },
};

/** Default {@link Stderr} bound to the host process's stderr fd. */
export const stderr: Stderr = {
  writeSync(p: Uint8Array): number {
    return writeSyncAll(2, p);
  },
  isTerminal(): boolean {
    return process.stderr.isTTY ?? false;
  },
};

/** Async writer forwarding directly to host stdout without buffering.
 * @internal */
export const stdoutAsyncWriter: Writer = {
  write(p: Uint8Array): Promise<number> {
    return writeAll(1, p);
  },
};

/** Async writer forwarding directly to host stderr without buffering.
 * @internal */
export const stderrAsyncWriter: Writer = {
  write(p: Uint8Array): Promise<number> {
    return writeAll(2, p);
  },
};

/** Returns whether inheriting the host's stdout/stderr fd directly in a child
 * process is unsafe under Deno and should instead be forwarded through an
 * async pipe without buffering.
 * @internal */
export function shouldPipeInheritedStdio(fd: 1 | 2): boolean {
  // Node's libuv `uv_spawn` clears O_NONBLOCK on inherited stdio fds before
  // exec, whereas Deno's subprocess layer inherits the fd flags as-is.
  const denoGlobal = getDenoGlobal();
  if (denoGlobal == null) {
    return false;
  }
  if (isDenoJupyter(denoGlobal)) {
    return true;
  }
  const isTty = fd === 1 ? stdout.isTerminal() : stderr.isTerminal();
  if (isTty) {
    return false;
  }
  return queryStdioNonBlockingLinux(fd) === true;
}

// reads directly from the `process.stdin` Node stream in paused mode rather
// than `Readable.toWeb`, which permanently locks the fd to a web-stream
// adapter and never releases it. Listening for a single `readable` event and
// detaching afterwards leaves stdin in a clean, handoff-able state — so a
// later reader (including one outside dax) still works — while remaining
// abortable: aborting just removes the listener, with no read syscall left
// outstanding to steal a byte.
function readStdin(p: Uint8Array, signal?: AbortSignal): Promise<number | null> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason);
  }
  if (p.length === 0) {
    return Promise.resolve(0);
  }
  const stream = process.stdin;
  if (stream.errored != null && stream.readableLength === 0) {
    return Promise.reject(stream.errored);
  }
  if ((stream.readableEnded || stream.destroyed) && stream.readableLength === 0) {
    return Promise.resolve(null);
  }
  return new Promise<number | null>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      stream.off("readable", onReadable);
      stream.off("end", onEnd);
      stream.off("close", onEnd);
      stream.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const onReadable = () => {
      if (settled) return;
      const chunk = stream.read() as Uint8Array | null;
      if (settled) return;
      if (chunk === null) {
        if (stream.errored != null) {
          settled = true;
          cleanup();
          reject(stream.errored);
        } else if (stream.readableEnded || stream.destroyed) {
          settled = true;
          cleanup();
          resolve(null);
        }
        return;
      }
      settled = true;
      cleanup();
      const len = Math.min(chunk.length, p.length);
      p.set(chunk.subarray(0, len));
      // put any bytes we didn't consume back into the stream rather than a
      // private buffer, so the next reader — including one outside dax —
      // still sees them.
      if (chunk.length > len) stream.unshift(chunk.subarray(len));
      resolve(len);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(null);
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal!.reason);
    };

    stream.on("readable", onReadable);
    stream.on("end", onEnd);
    stream.on("close", onEnd);
    stream.on("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
    // data may already be buffered (or the stream already ended), so attempt a read right away.
    onReadable();
  });
}

let cachedIsDenoJupyter: boolean | undefined;

function isDenoJupyter(denoGlobal: any): boolean {
  if (cachedIsDenoJupyter !== undefined) {
    return cachedIsDenoJupyter;
  }
  try {
    // Deno defines `Deno.jupyter` as a getter that throws outside `deno jupyter`.
    cachedIsDenoJupyter = denoGlobal.jupyter != null;
  } catch {
    cachedIsDenoJupyter = false;
  }
  return cachedIsDenoJupyter;
}
