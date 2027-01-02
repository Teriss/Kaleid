import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BLOB_KEY = "$kaleidBlob";
const UNDEF_KEY = "$kaleidUndef";
const MAX_FRAME_BYTES = 128 * 1024 * 1024;
const MAX_BLOBS_PER_FRAME = 16_384;

export type BinaryDecodeMode = "arraybuffer" | "uint8array";

export interface ScriptHostReply {
  result: any;
  state?: any;
}

export interface ScriptHostClientOptions {
  binaryMode: BinaryDecodeMode;
  onHostCall?: (message: any, expectReply: boolean) => Promise<any> | any;
  onPersist?: (state: any) => void;
  onExit?: (error: Error) => void;
}

function binaryName() {
  return process.platform === "win32"
    ? "kaleid-script-host.exe"
    : "kaleid-script-host";
}

function findRepoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, "native", "Cargo.toml"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

export function resolveScriptHostBinary(): string {
  const explicit = process.env.KALEID_SCRIPT_HOST?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;

  const bin = binaryName();
  const candidates: string[] = [];

  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, "script-runtime", bin));
  }

  const repoRoot = findRepoRoot();
  candidates.push(
    path.join(repoRoot, "artifacts", "script-runtime", bin),
    path.join(repoRoot, "native", "target", "release", bin),
    path.join(repoRoot, "native", "target", "debug", bin),
  );

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  throw new Error(
    `未找到原生脚本运行时 (${bin})；请先运行 npm run rust:prepare。已检查路径: ${candidates.join(", ")}`,
  );
}

function prepareForWire(value: unknown, blobs: Buffer[]): unknown {
  if (value === undefined) return { [UNDEF_KEY]: true };
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) return null;
    return value;
  }
  if (value instanceof ArrayBuffer) {
    const idx = blobs.length;
    blobs.push(Buffer.from(value));
    return { [BLOB_KEY]: idx };
  }
  if (Buffer.isBuffer(value)) {
    const idx = blobs.length;
    blobs.push(value);
    return { [BLOB_KEY]: idx };
  }
  if (ArrayBuffer.isView(value)) {
    const idx = blobs.length;
    blobs.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    return { [BLOB_KEY]: idx };
  }
  if (Array.isArray(value)) {
    return value.map((item) => prepareForWire(item, blobs));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue;
    out[k] = prepareForWire(v, blobs);
  }
  return out;
}

function restoreFromWire(
  value: unknown,
  blobs: Buffer[],
  binaryMode: BinaryDecodeMode,
): any {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => restoreFromWire(item, blobs, binaryMode));
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 1) {
    if (keys[0] === UNDEF_KEY) return undefined;
    if (keys[0] === BLOB_KEY && typeof record[BLOB_KEY] === "number") {
      const buf = blobs[record[BLOB_KEY] as number];
      if (!buf) throw new Error(`Missing binary blob slot ${record[BLOB_KEY]}`);
      if (binaryMode === "arraybuffer") {
        const copy = new Uint8Array(buf.length);
        copy.set(buf);
        return copy.buffer;
      }
      const copy = new Uint8Array(buf.length);
      copy.set(buf);
      return copy;
    }
  }
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    out[k] = restoreFromWire(record[k], blobs, binaryMode);
  }
  return out;
}

export function encodeWireFrame(value: unknown): Buffer {
  const blobs: Buffer[] = [];
  const metaJson = JSON.stringify(prepareForWire(value, blobs));
  const metaBuf = Buffer.from(metaJson, "utf8");

  let total = 8 + metaBuf.length;
  for (const blob of blobs) total += 4 + blob.length;
  if (total - 8 > MAX_FRAME_BYTES) {
    throw new Error(`Outbound IPC frame exceeds limit (${total} bytes)`);
  }

  const out = Buffer.allocUnsafe(total);
  out.writeUInt32LE(metaBuf.length, 0);
  out.writeUInt32LE(blobs.length, 4);
  metaBuf.copy(out, 8);
  let offset = 8 + metaBuf.length;
  for (const blob of blobs) {
    out.writeUInt32LE(blob.length, offset);
    offset += 4;
    blob.copy(out, offset);
    offset += blob.length;
  }
  return out;
}

class WireFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly binaryMode: BinaryDecodeMode;

  constructor(binaryMode: BinaryDecodeMode) {
    this.binaryMode = binaryMode;
  }

  push(chunk: Buffer): any[] {
    this.buffer =
      this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const messages: any[] = [];

    while (this.buffer.length >= 8) {
      const metaLen = this.buffer.readUInt32LE(0);
      const blobCount = this.buffer.readUInt32LE(4);
      if (metaLen > MAX_FRAME_BYTES || blobCount > MAX_BLOBS_PER_FRAME) {
        throw new Error(
          `Invalid inbound IPC frame header (meta=${metaLen}, blobs=${blobCount})`,
        );
      }
      let offset = 8 + metaLen;
      if (this.buffer.length < offset) break;

      let complete = true;
      const blobSlices: [number, number][] = [];
      for (let i = 0; i < blobCount; i++) {
        if (this.buffer.length < offset + 4) {
          complete = false;
          break;
        }
        const blobLen = this.buffer.readUInt32LE(offset);
        offset += 4;
        if (offset + blobLen > MAX_FRAME_BYTES + 8 + blobCount * 4) {
          throw new Error("Inbound IPC frame exceeds limit");
        }
        if (this.buffer.length < offset + blobLen) {
          complete = false;
          break;
        }
        blobSlices.push([offset, offset + blobLen]);
        offset += blobLen;
      }
      if (!complete) break;

      const metaText = this.buffer.toString("utf8", 8, 8 + metaLen);
      const blobs = blobSlices.map(([start, end]) =>
        this.buffer.subarray(start, end),
      );
      const parsed = JSON.parse(metaText);
      messages.push(restoreFromWire(parsed, blobs, this.binaryMode));
      this.buffer =
        offset === this.buffer.length
          ? Buffer.alloc(0)
          : Buffer.from(this.buffer.subarray(offset));
    }

    return messages;
  }
}

export class NativeScriptHostClient {
  private child: ChildProcessWithoutNullStreams;
  private decoder: WireFrameDecoder;
  private closed = false;
  private serial = 0;
  private stderrTail = "";
  private readonly options: ScriptHostClientOptions;
  private pending = new Map<
    number,
    {
      resolve(reply: ScriptHostReply): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(options: ScriptHostClientOptions) {
    this.options = options;
    this.decoder = new WireFrameDecoder(options.binaryMode);
    const binary = resolveScriptHostBinary();
    this.child = spawn(binary, [], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    this.child.stdout.on("data", (chunk: Buffer) => {
      try {
        for (const frame of this.decoder.push(chunk)) {
          this.handleFrame(frame);
        }
      } catch (error) {
        this.failAll(
          error instanceof Error ? error : new Error(String(error)),
        );
        this.killNow();
      }
    });

    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-2048);
    });

    this.child.stdin.on("error", () => {
      // Ignore EPIPE when child exits concurrently with disposal.
    });

    this.child.once("error", (error) => {
      this.failAll(error);
    });

    this.child.once("exit", (code, signal) => {
      const wasClosed = this.closed;
      this.closed = true;
      const reason = this.stderrTail.trim()
        ? `脚本进程退出 (${code ?? signal}): ${this.stderrTail.trim()}`
        : `脚本进程退出 (${code ?? signal ?? "unknown"})`;
      const err = new Error(reason);
      this.rejectPending(err);
      if (!wasClosed) {
        this.options.onExit?.(err);
      }
    });
  }

  get isClosed() {
    return this.closed;
  }

  private handleFrame(frame: any) {
    if (!frame || typeof frame !== "object") return;
    if (frame.type === "reply") {
      const task = this.pending.get(frame.id);
      if (!task) return;
      this.pending.delete(frame.id);
      clearTimeout(task.timer);
      if (frame.ok) {
        task.resolve({ result: frame.result, state: frame.state });
      } else {
        task.reject(new Error(String(frame.error || "脚本执行失败")));
      }
      return;
    }
    if (frame.type === "persist") {
      this.options.onPersist?.(frame.state);
      return;
    }
    if (frame.type === "host_call") {
      const callId = Number(frame.callId);
      const expectReply = Boolean(frame.expectReply);
      const handler = this.options.onHostCall;
      if (!handler) {
        if (expectReply) {
          this.sendRaw({
            op: "host_reply",
            callId,
            ok: false,
            error: "宿主未注册回调处理器",
          });
        }
        return;
      }
      void Promise.resolve()
        .then(() => handler(frame.message, expectReply))
        .then(
          (value) => {
            if (!this.closed && expectReply) {
              this.sendRaw({
                op: "host_reply",
                callId,
                ok: true,
                value: value === undefined ? null : value,
              });
            }
          },
          (error) => {
            if (!this.closed && expectReply) {
              this.sendRaw({
                op: "host_reply",
                callId,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          },
        );
    }
  }

  private sendRaw(payload: Record<string, unknown>) {
    if (this.closed || this.child.stdin.destroyed) return;
    const frame = encodeWireFrame(payload);
    this.child.stdin.write(frame);
  }

  request(
    op: string,
    payload: Record<string, unknown> = {},
    timeoutMs = 185_000,
  ): Promise<ScriptHostReply> {
    if (this.closed) {
      return Promise.reject(new Error("脚本运行环境已释放"));
    }
    const id = ++this.serial;
    return new Promise<ScriptHostReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("脚本操作超时"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.sendRaw({ ...payload, id, op });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(op: string, payload: Record<string, unknown> = {}) {
    if (this.closed) return;
    try {
      this.sendRaw({ ...payload, op });
    } catch {}
  }

  private rejectPending(error: Error) {
    for (const task of this.pending.values()) {
      clearTimeout(task.timer);
      task.reject(error);
    }
    this.pending.clear();
  }

  private failAll(error: Error) {
    const wasClosed = this.closed;
    this.closed = true;
    this.rejectPending(error);
    if (!wasClosed) {
      this.options.onExit?.(error);
    }
  }

  private killNow() {
    try {
      this.child.stdin.destroy();
    } catch {}
    try {
      if (!this.child.killed) this.child.kill();
    } catch {}
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.rejectPending(new Error("脚本运行环境已释放"));
    try {
      if (!this.child.stdin.destroyed) {
        const frame = encodeWireFrame({ id: 0, op: "dispose" });
        this.child.stdin.end(frame);
      }
    } catch {}
    const child = this.child;
    const forceKill = setTimeout(() => {
      try {
        if (child.exitCode === null && !child.killed) child.kill();
      } catch {}
    }, 300);
    forceKill.unref?.();
    child.once("exit", () => clearTimeout(forceKill));
  }
}
