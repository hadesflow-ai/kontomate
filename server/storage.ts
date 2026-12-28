/**
 * The database's files on this computer. PGlite never tells the system to write them out to the disk (its flush does
 * nothing on Node), so Postgres' promise that a finished change survives a power cut didn't hold. Here a flush is a
 * real one: after each change for the write-ahead log, and for the other files at a checkpoint. It costs about a
 * millisecond per change.
 */
import fs from "node:fs";
import { NodeFS } from "@electric-sql/pglite/nodefs";
import { flush } from "./files";

/** Postgres opens the write-ahead log with this flag: a write counts only once it is on the disk. */
const O_DSYNC = 0o10000;
const O_ACCMODE = 0o3;
/** By then every system has written a changed file to the disk by itself. */
const SETTLED_MS = 10 * 60_000;

interface Stream { nfd?: number | null; flags: number; node: unknown }
interface StreamOps {
  fsync?: (s: Stream) => number;
  write: (s: Stream, buffer: ArrayBufferView, offset: number, length: number, position: number) => number;
}
interface NodeFiles { stream_ops?: StreamOps; realPath(node: unknown): string }
interface EmscriptenModule { FS?: { filesystems?: { NODEFS?: NodeFiles } } }

export class DiskFiles extends NodeFS {
  async init(...args: Parameters<NodeFS["init"]>): ReturnType<NodeFS["init"]> {
    const made = await super.init(...args);
    const opts = made.emscriptenOpts as { preRun?: ((mod: EmscriptenModule) => void)[]; thisProgram?: string };
    // Otherwise PGlite takes this process's first argument as its own name, and with a "=" in it (--data=…) making a
    // new database can fail: "table index is out of bounds". This is its name when there is no argument.
    opts.thisProgram = "./this.program";
    opts.preRun = [flushForReal, ...(opts.preRun ?? [])];
    return made;
  }
}

function flushForReal(mod: EmscriptenModule): void {
  const files = mod.FS?.filesystems?.NODEFS;
  const ops = files?.stream_ops;
  if (!files || !ops || ops.fsync) return; // another PGlite version: it stays as it is
  const flushStream = (s: Stream) => {
    if (typeof s.nfd !== "number") return; // a folder
    if (s.flags & O_ACCMODE) return flush(s.nfd);
    // After a crash Postgres flushes every file it has, opened for reading only, and Windows refuses that.
    if (Date.now() - fs.fstatSync(s.nfd).mtimeMs > SETTLED_MS) return;
    const fd = fs.openSync(files.realPath(s.node), "r+");
    try { flush(fd); } finally { fs.closeSync(fd); }
  };
  const write = ops.write;
  ops.fsync = (s) => { flushStream(s); return 0; };
  ops.write = (s, buffer, offset, length, position) => {
    const n = write(s, buffer, offset, length, position);
    if (s.flags & O_DSYNC) flushStream(s);
    return n;
  };
}
