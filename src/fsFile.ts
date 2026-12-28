import * as fs from "node:fs";
import { setImmediate } from "node:timers";
import * as nodeUtil from "node:util";

const openAsync = nodeUtil.promisify(fs.open);

/** Options for writing a file, used by `RequestBuilder#pipeToPath`. */
export interface WriteFileOptions {
  /** Append to the file rather than truncating it. */
  append?: boolean;
  /** Create the file if it does not already exist. */
  create?: boolean;
  /** Fail if the file already exists. */
  createNew?: boolean;
  /** File mode (Unix permission bits) applied when creating. */
  mode?: number;
  /** Signal that aborts the write. */
  signal?: AbortSignal;
}

/** Options for opening a file via {@link open}. */
export interface OpenOptions {
  /** Open the file for reading. */
  read?: boolean;
  /** Open the file for writing. */
  write?: boolean;
  /** Create the file if it does not already exist. */
  create?: boolean;
  /** Truncate the file to zero length when opening. */
  truncate?: boolean;
  /** Append to the file rather than truncating it. */
  append?: boolean;
}

/** File handle implementing Reader/Writer/WriterSync/Closer interfaces. */
export class FsFile {
  #fd: number;
  #closed = false;
  #pendingReads = 0;
  #fdClosed = false;

  /** Wraps an existing open file descriptor. */
  constructor(fd: number) {
    this.#fd = fd;
  }

  /** Reads up to `p.length` bytes into `p`, returning the number of bytes
   * read or `null` on EOF. */
  read(p: Uint8Array): Promise<number | null> {
    if (this.#closed) {
      return Promise.reject(createClosedFdError("read"));
    }
    if (p.length === 0) {
      return Promise.resolve(0);
    }
    this.#pendingReads++;
    return new Promise((resolve, reject) => {
      try {
        fs.read(this.#fd, p, 0, p.length, null, (err, bytesRead) => {
          this.#pendingReads--;
          if (this.#closed && this.#pendingReads === 0) {
            this.#closeFd();
          }
          if (err) reject(err);
          else resolve(bytesRead === 0 ? null : bytesRead);
        });
      } catch (err) {
        this.#pendingReads--;
        if (this.#closed && this.#pendingReads === 0) {
          this.#closeFd();
        }
        reject(err);
      }
    });
  }

  /** Synchronous variant of {@link FsFile.read}. */
  readSync(p: Uint8Array): number | null {
    if (this.#closed) {
      throw createClosedFdError("read");
    }
    if (p.length === 0) {
      return 0;
    }
    const bytesRead = fs.readSync(this.#fd, p);
    return bytesRead === 0 ? null : bytesRead;
  }

  /** Writes the provided bytes to the file, returning the number of bytes
   * written. */
  write(p: Uint8Array): Promise<number> {
    if (this.#closed) {
      return Promise.reject(createClosedFdError("write"));
    }
    return writeAll(this.#fd, p);
  }

  /** Synchronous variant of {@link FsFile.write}. */
  writeSync(p: Uint8Array): number {
    if (this.#closed) {
      throw createClosedFdError("write");
    }
    return writeSyncAll(this.#fd, p);
  }

  /** Closes the underlying file descriptor. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    // defer closing the kernel fd if an async fs.read is still on the
    // threadpool so we don't close/recycle the fd underneath an in-flight read
    if (this.#pendingReads === 0) {
      this.#closeFd();
    }
  }

  /** A `WritableStream` that writes to this file. */
  get writable(): WritableStream<Uint8Array> {
    const write = this.write.bind(this);
    return new WritableStream({
      async write(chunk) {
        await write(chunk);
      },
    });
  }

  /** Closes the file when used with `using` declarations. */
  [Symbol.dispose](): void {
    this.close();
  }

  #closeFd(): void {
    if (this.#fdClosed) return;
    this.#fdClosed = true;
    try {
      fs.closeSync(this.#fd);
    } catch {
      // ignore
    }
  }
}

/** Opens the file at `filePath` with the given options. */
export async function open(filePath: string, options: OpenOptions): Promise<FsFile> {
  const fd = await openAsync(filePath, openOptionsToFlags(options));
  return new FsFile(fd);
}

/** Creates (or truncates) the file at `filePath` and opens it for writing. */
export async function create(filePath: string): Promise<FsFile> {
  const fd = await openAsync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC);
  return new FsFile(fd);
}

function openOptionsToFlags(options: OpenOptions): number {
  let flags = options.read && options.write
    ? fs.constants.O_RDWR
    : options.write
    ? fs.constants.O_WRONLY
    : fs.constants.O_RDONLY;
  if (options.create) flags |= fs.constants.O_CREAT;
  if (options.truncate) flags |= fs.constants.O_TRUNC;
  if (options.append) flags |= fs.constants.O_APPEND;
  return flags;
}

/**
 * Writes the entire buffer synchronously, retrying on EAGAIN/EWOULDBLOCK
 * and handling partial writes. `fs.writeSync` can surface these on
 * non-blocking pipes (e.g. inherited from a spawned child).
 */
export function writeSyncAll(fd: number, data: Uint8Array): number {
  const maxChunk = getDenoAtomicPipeChunkSize(fd, data.length);
  let offset = 0;
  while (offset < data.length) {
    const length = maxChunk == null ? data.length - offset : Math.min(maxChunk, data.length - offset);
    try {
      const n = fs.writeSync(fd, data, offset, length);
      if (n <= 0) break;
      offset += n;
    } catch (err: any) {
      if (isWouldBlockError(err)) continue;
      throw err;
    }
  }
  return offset;
}

/** Async equivalent of {@link writeSyncAll}. */
export async function writeAll(fd: number, data: Uint8Array): Promise<number> {
  const maxChunk = getDenoAtomicPipeChunkSize(fd, data.length);
  let offset = 0;
  while (offset < data.length) {
    const length = maxChunk == null ? data.length - offset : Math.min(maxChunk, data.length - offset);
    const n = await writeOnce(fd, data, offset, length);
    if (n <= 0) break;
    offset += n;
  }
  return offset;
}

/** Returns the real Deno global when running under the Deno runtime (not
 * under Node shims that define a partial `globalThis.Deno` for tests).
 * @internal */
export function getDenoGlobal(): any | undefined {
  // process.versions.deno is only set in actual Deno runtimes, not under Node
  // shims such as @deno/shim-deno or deno-test that populate globalThis.Deno
  if (typeof (process.versions as Record<string, string | undefined>)?.deno !== "string") {
    return undefined;
  }
  // dnt-shim-ignore
  return (globalThis as any).Deno;
}

/** Returns whether kernel stdio descriptor `fd` (1 or 2) currently has
 * `O_NONBLOCK` set on Linux, or `undefined` if it cannot be queried without
 * prompting for permissions.
 * @internal */
export function queryStdioNonBlockingLinux(fd: 1 | 2): boolean | undefined {
  if (process.platform !== "linux") {
    return false;
  }
  const fdInfoPath = `/proc/self/fdinfo/${fd}`;
  const denoGlobal = getDenoGlobal();
  if (denoGlobal != null) {
    // avoid triggering an interactive --allow-read prompt in Deno
    const status = denoGlobal.permissions?.querySync?.({ name: "read", path: fdInfoPath });
    if (status?.state !== "granted") {
      return undefined;
    }
  }
  try {
    const fdInfo = fs.readFileSync(fdInfoPath, "utf8");
    const match = /^flags:\s*([0-7]+)/m.exec(fdInfo);
    if (match == null) {
      return false;
    }
    const oNonBlock = fs.constants.O_NONBLOCK ?? 0o4000;
    return (parseInt(match[1], 8) & oNonBlock) !== 0;
  } catch {
    return undefined;
  }
}

function createClosedFdError(op: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`EBADF: bad file descriptor, ${op}`), { code: "EBADF" });
}

// Deno's `node:fs` write/writeSync loop `write_all` internally, so if a write
// larger than `PIPE_BUF` partially fills a non-blocking pipe and then hits
// EAGAIN, the partial byte count is lost and retrying from `offset` duplicates
// data (or spins forever when `length` exceeds pipe capacity). Capping each
// call to the OS's POSIX atomic `PIPE_BUF` guarantees each pipe write transfers
// either all bytes or 0 bytes on EAGAIN.
const LINUX_PIPE_BUF = 4096;
const POSIX_MIN_PIPE_BUF = 512;

function getDenoAtomicPipeChunkSize(fd: number, dataLength: number): number | undefined {
  if (process.platform === "win32" || getDenoGlobal() == null) {
    return undefined;
  }
  const limit = process.platform === "linux" ? LINUX_PIPE_BUF : POSIX_MIN_PIPE_BUF;
  if (dataLength <= limit) {
    return undefined;
  }
  // use fstatSync (which resolves through Deno's resource table without any
  // path permission check) so regular files and TTYs skip chunking cleanly and
  // Deno resource ids > 2 are never misread as kernel fd numbers in /proc
  try {
    if (!fs.fstatSync(fd).isFIFO()) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  if (process.platform === "linux" && (fd === 1 || fd === 2)) {
    const nonBlocking = queryStdioNonBlockingLinux(fd);
    // if confirmed blocking, full-size writes won't hit EAGAIN; if non-blocking
    // or unreadable without read permission, cap to LINUX_PIPE_BUF
    return nonBlocking === false ? undefined : LINUX_PIPE_BUF;
  }
  return limit;
}

function isWouldBlockError(err: any): boolean {
  return err?.code === "EAGAIN" || err?.code === "EWOULDBLOCK" || err?.name === "WouldBlock";
}

function writeOnce(fd: number, data: Uint8Array, offset: number, length: number): Promise<number> {
  return new Promise((resolve, reject) => {
    let wouldBlockCount = 0;
    const attempt = () => {
      fs.write(fd, data, offset, length, null, (err, bytesWritten) => {
        if (err) {
          if (isWouldBlockError(err)) {
            wouldBlockCount++;
            // yield immediately for brief bursts, then back off slightly so
            // sustained pipe backpressure doesn't peg a CPU core
            if (wouldBlockCount < 4) {
              setImmediate(attempt);
            } else {
              setTimeout(attempt, 2);
            }
          } else {
            reject(err);
          }
        } else {
          resolve(bytesWritten);
        }
      });
    };
    attempt();
  });
}
