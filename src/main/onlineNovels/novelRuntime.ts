import type { NovelSetting } from "../../shared/onlineNovels";
import { NativeScriptHostClient } from "../scriptHost";

export interface NovelRuntimeState {
  data: Record<string, unknown>;
  settings: Record<string, unknown>;
  credentials: Record<string, unknown>;
}
export type NovelRuntimeHost = (
  message: Record<string, unknown>,
) => Promise<unknown>;
export interface NovelRuntimeMeta {
  apiVersion: 1;
  id: string;
  name: string;
  version: string;
  url: string;
  updateUrl?: string;
  assetReferer?: string;
  capabilities: {
    search: boolean;
    latest: boolean;
    popular: boolean;
    login: string[];
    exportEpub: boolean;
  };
  settings: Record<string, NovelSetting>;
}

/**
 * User novel source code runs in a memory- and time-limited native Rust
 * QuickJS sandbox (`kaleid-script-host`) with raw binary IPC transfer.
 */
export class NovelScriptRuntime {
  private client?: NativeScriptHostClient;
  private closed = false;

  constructor(
    private readonly source: string,
    readonly state: NovelRuntimeState,
    private readonly host: NovelRuntimeHost,
  ) {}

  async open(): Promise<NovelRuntimeMeta> {
    this.client = new NativeScriptHostClient({
      binaryMode: "uint8array",
      onHostCall: async (message) => this.host(message),
    });

    await this.client.request(
      "init",
      {
        mode: "novel",
        memoryLimit: 128 * 1024 * 1024,
        maxStackSize: 1024 * 1024,
        stepTimeoutMs: 5_000,
        state: this.state,
      },
      15_000,
    );

    const script = this.source
      .replace(/^\s*export\s+default\s+/gm, "")
      .replace(/^\s*export\s+(?=(?:class|const|let|var|function)\b)/gm, "");
    await this.evaluate(
      `${script}\nif (typeof NovelSourceEntry === 'undefined') throw Error('小说源必须导出 NovelSourceEntry 类'); globalThis.__source = new NovelSourceEntry(); true`,
    );

    const meta = await this.call("metadata");
    if (
      !meta ||
      meta.apiVersion !== 1 ||
      typeof meta.id !== "string" ||
      !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(meta.id) ||
      typeof meta.name !== "string" ||
      !meta.name.trim() ||
      meta.name.length > 80 ||
      meta.id.startsWith("staging-") ||
      typeof meta.version !== "string" ||
      !/^\d+\.\d+\.\d+/.test(meta.version) ||
      typeof meta.url !== "string" ||
      !meta.capabilities ||
      !meta.settings
    )
      throw new Error("小说源元信息无效或版本不兼容");

    const capabilities = meta.capabilities as any;
    if (
      typeof capabilities.search !== "boolean" ||
      typeof capabilities.latest !== "boolean" ||
      typeof capabilities.popular !== "boolean" ||
      typeof capabilities.exportEpub !== "boolean" ||
      !Array.isArray(capabilities.login) ||
      capabilities.login.some(
        (item: unknown) => !["password", "webview"].includes(String(item)),
      )
    )
      throw new Error("小说源功能声明无效");

    const settings = meta.settings as Record<string, any>;
    if (
      Object.keys(settings).length > 100 ||
      Object.entries(settings).some(([key, item]) => {
        if (
          !/^[a-zA-Z][\w.-]{0,63}$/.test(key) ||
          !item ||
          typeof item !== "object" ||
          !["input", "select", "switch"].includes(item.type) ||
          (item.title !== undefined &&
            (typeof item.title !== "string" || item.title.length > 100)) ||
          (item.validator !== undefined &&
            (typeof item.validator !== "string" ||
              item.validator.length > 256))
        )
          return true;
        if (
          item.type === "input" &&
          item.default !== undefined &&
          typeof item.default !== "string"
        )
          return true;
        if (
          item.type === "switch" &&
          item.default !== undefined &&
          typeof item.default !== "boolean"
        )
          return true;
        if (item.type === "select") {
          if (
            !Array.isArray(item.options) ||
            !item.options.length ||
            item.options.length > 100
          )
            return true;
          if (
            item.options.some(
              (option: any) =>
                typeof option !== "string" &&
                (!option ||
                  typeof option.value !== "string" ||
                  (option.label !== undefined &&
                    typeof option.label !== "string")),
            )
          )
            return true;
          if (
            item.default !== undefined &&
            !item.options.some(
              (option: any) =>
                (typeof option === "string" ? option : option.value) ===
                item.default,
            )
          )
            return true;
        }
        if (item.validator !== undefined) {
          if (item.type !== "input") return true;
          try {
            void new RegExp(item.validator);
          } catch {
            return true;
          }
        }
        return false;
      })
    )
      throw new Error("小说源设置声明无效");

    const origin = new URL(meta.url);
    if (!/^https?:$/.test(origin.protocol) || origin.username || origin.password)
      throw new Error("小说源主页地址无效");
    if (meta.assetReferer !== undefined) {
      if (
        typeof meta.assetReferer !== "string" ||
        meta.assetReferer.length > 2048
      )
        throw new Error("小说源资源 Referer 无效");
      const assetReferer = new URL(meta.assetReferer);
      if (
        !/^https?:$/.test(assetReferer.protocol) ||
        assetReferer.username ||
        assetReferer.password
      )
        throw new Error("小说源资源 Referer 无效");
      meta.assetReferer = assetReferer.href;
    }
    if (meta.updateUrl) {
      const updateUrl = new URL(meta.updateUrl);
      if (
        !/^https?:$/.test(updateUrl.protocol) ||
        updateUrl.username ||
        updateUrl.password
      )
        throw new Error("小说源更新地址无效");
    }
    if ((meta as any).loginUrl) {
      const loginUrl = new URL((meta as any).loginUrl, meta.url);
      if (loginUrl.origin !== origin.origin)
        throw new Error("网页登录地址必须与小说源同域");
      (meta as any).loginUrl = loginUrl.href;
    }

    const methods = await this.evaluate(
      `Object.fromEntries(['search','discover','details','chapter','login','downloadEpub'].map(name=>[name,typeof __source[name]==='function']))`,
    );
    if (
      (capabilities.search && !methods.search) ||
      ((capabilities.latest || capabilities.popular) && !methods.discover) ||
      !methods.details ||
      !methods.chapter ||
      (capabilities.login.includes("password") && !methods.login) ||
      (capabilities.exportEpub && !methods.downloadEpub)
    )
      throw new Error("小说源声明的功能缺少对应方法");
    return meta as NovelRuntimeMeta;
  }

  private ensureClient(): NativeScriptHostClient {
    if (this.closed || !this.client || this.client.isClosed) {
      throw new Error("小说源实例已释放");
    }
    return this.client;
  }

  async evaluate(code: string): Promise<any> {
    const client = this.ensureClient();
    const reply = await client.request(
      "eval",
      { code, timeoutMs: 30_000 },
      35_000,
    );
    return reply.result;
  }

  async call(method: string, args: unknown[] = []) {
    if (!/^[A-Za-z_$][\w$]*$/.test(method)) throw new Error("无效小说源方法");
    const client = this.ensureClient();
    const reply = await client.request(
      "call",
      { path: method, args, timeoutMs: 30_000 },
      35_000,
    );
    return reply.result;
  }

  async metadata() {
    return this.evaluate("Promise.resolve(__source.meta)");
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.client?.dispose();
    this.client = undefined;
  }
}
