import { dialog, safeStorage, type BrowserWindow } from "electron";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import * as cheerio from "cheerio";
import iconv from "iconv-lite";
import { NETWORK_PROXY_KEYS } from "../../shared/networkProxy";
import type { NetworkProxyManager } from "../networkProxy";
import type {
  NovelChapter,
  NovelSearchPage,
  NovelSourceId,
  NovelSourceInfo,
  OnlineNovel,
  OnlineNovelDetails,
} from "../../shared/onlineNovels";
import {
  NovelScriptRuntime,
  type NovelRuntimeMeta,
  type NovelRuntimeState,
} from "./novelRuntime";
import { hash, safeRemote } from "./content";
import type { NovelStore } from "./store";
import type { NovelSessionAuth } from "./sessionAuth";
import {
  errorMessage,
  validateSourceId,
  type ActiveSource,
  type SavedSource,
  type SourceSettings,
} from "./types";

export class NovelSourceRegistry {
  readonly sourcesById = new Map<NovelSourceId, SavedSource>();
  private active = new Map<NovelSourceId, ActiveSource>();

  constructor(
    private deps: {
      getWindow: () => BrowserWindow | null;
      store: NovelStore;
      networkProxy: NetworkProxyManager;
      getAuth: () => NovelSessionAuth;
      onChanged: () => void;
      onBeforeUninstall: (id: NovelSourceId) => void;
    },
  ) {}

  hydrateSavedSources() {
    for (const raw of this.deps.store.all<SavedSource>("source-script")) {
      try {
        if (
          raw?.meta?.apiVersion !== 1 ||
          raw.id !== raw.meta.id ||
          typeof raw.script !== "string"
        )
          continue;
        this.sourcesById.set(raw.id, raw);
        this.deps.getAuth().ensureSession(raw.id);
      } catch {}
    }
  }

  source(id: NovelSourceId) {
    return validateSourceId(id, this.sourcesById);
  }

  config(id: NovelSourceId): SourceSettings {
    this.source(id);
    const saved = this.deps.store.get<SourceSettings>("source", id);
    return saved
      ? { ...saved, enabled: saved.enabled !== false }
      : { enabled: true };
  }

  async scriptRuntime(id: NovelSourceId): Promise<ActiveSource> {
    this.source(id);
    if (!this.config(id).enabled)
      throw new Error("[disabled] 小说源已停用，已下载章节仍可阅读");
    const previous = this.active.get(id);
    if (previous) return previous;
    const record = this.sourcesById.get(id)!;
    const settings = this.config(id);
    let credentials: Record<string, unknown> = {};
    if (settings.credentials) {
      try {
        credentials = JSON.parse(
          safeStorage.decryptString(
            Buffer.from(settings.credentials, "base64"),
          ),
        );
      } catch {}
    }
    const state: NovelRuntimeState = {
      data: this.deps.store.get("source-data", id) || {},
      settings: { ...settings },
      credentials,
    };
    const runtime = new NovelScriptRuntime(record.script, state, (msg) =>
      this.runtimeHost(id, msg),
    );
    try {
      const meta = await runtime.open();
      if (meta.id !== id) throw new Error("小说源脚本标识与已安装来源不匹配");
      const active = {
        ...record,
        meta,
        runtime,
        runtimeState: state,
        logged: false,
      };
      this.active.set(id, active);
      return active;
    } catch (error) {
      runtime.dispose();
      throw error;
    }
  }

  private async runtimeHost(
    id: NovelSourceId,
    msg: Record<string, any>,
  ): Promise<any> {
    const auth = this.deps.getAuth();
    if (!msg || typeof msg !== "object") throw new Error("无效小说源宿主请求");
    if (id.startsWith("staging-"))
      throw new Error("小说源校验期间不能调用宿主接口");
    if (msg.op === "credentials") {
      const value = msg.value && typeof msg.value === "object" ? msg.value : {};
      if (
        Object.values(value).some(
          (item) => !["string", "number", "boolean"].includes(typeof item),
        )
      )
        throw new Error("登录凭据格式无效");
      if (Object.keys(value).length && !safeStorage.isEncryptionAvailable())
        throw new Error("系统凭据加密不可用，无法保存登录");
      const config = this.config(id);
      config.credentials = Object.keys(value).length
        ? safeStorage.encryptString(JSON.stringify(value)).toString("base64")
        : undefined;
      this.deps.store.set("source", id, config);
      this.active.get(id)!.runtimeState.credentials = value;
      this.deps.onChanged();
      return true;
    }
    if (msg.op === "data") {
      this.deps.store.set("source-data", id, msg.value || {});
      return true;
    }
    if (msg.op === "delay") {
      const ms = Math.max(0, Math.min(60_000, Number(msg.ms) || 0));
      await new Promise((resolve) => setTimeout(resolve, ms));
      return true;
    }
    if (msg.op === "request") {
      if (typeof msg.url !== "string") throw new Error("小说源请求网址无效");
      const response = await auth.request(id, msg.url, msg.options || {});
      const bytes = new Uint8Array(await response.arrayBuffer());
      return {
        status: response.status,
        statusText: response.statusText,
        headers: Object.fromEntries(response.headers.entries()),
        body:
          msg.options?.responseType === "bytes"
            ? bytes
            : iconv.decode(
                Buffer.from(bytes),
                /charset=([\w-]+)/i.exec(
                  response.headers.get("content-type") || "",
                )?.[1] || "utf-8",
              ),
      };
    }
    if (msg.op === "query") {
      if (typeof msg.html !== "string" || msg.html.length > 16 * 1024 * 1024)
        throw new Error("HTML 内容过大");
      const $ = cheerio.load(msg.html);
      if (Array.isArray(msg.remove))
        $(
          msg.remove.filter((x: unknown) => typeof x === "string").join(","),
        ).remove();
      const selectors = Array.isArray(msg.selectors) ? msg.selectors : [];
      if (
        selectors.length > 40 ||
        selectors.some(
          (item: unknown) => typeof item !== "string" || item.length > 512,
        )
      )
        throw new Error("HTML 查询无效");
      return Object.fromEntries(
        selectors.map((selector: string) => [
          selector,
          $(selector)
            .toArray()
            .slice(0, 1000)
            .map((node) => ({
              text: $(node).text().trim(),
              html: $(node).html() || "",
              tag: (node as any).name || "",
              attrs: { ...(node as any).attribs },
            })),
        ]),
      );
    }
    if (msg.op === "digest")
      return createHash("sha256")
        .update(String(msg.value || ""))
        .digest("hex");
    if (msg.op === "gunzip")
      return new Uint8Array(gunzipSync(Buffer.from(msg.value)));
    if (msg.op === "gunzipJson")
      return JSON.parse(gunzipSync(Buffer.from(msg.value)).toString("utf8"));
    if (msg.op === "visitor") {
      let visitor = this.deps.store.get<string>("setting", "visitor");
      if (!visitor) {
        visitor = randomUUID();
        this.deps.store.set("setting", "visitor", visitor);
      }
      return visitor;
    }
    if (msg.op === "cookieStatus") {
      const url = safeRemote(
        String(msg.url || ""),
        this.sourcesById.get(id)!.meta.url,
      );
      const cookies = await auth.ensureSession(id).cookies.get({ url });
      const pattern =
        typeof msg.pattern === "string" ? new RegExp(msg.pattern, "i") : null;
      return cookies.some((cookie) => !pattern || pattern.test(cookie.name));
    }
    if (msg.op === "signalr") return auth.signalr(id, msg.options || {});
    if (msg.op === "browser") return auth.browser(id, msg.options || {});
    throw new Error("未知小说源宿主接口");
  }

  sourcePage(id: NovelSourceId, value: any, page: number): NovelSearchPage {
    if (
      !value ||
      !Array.isArray(value.novels) ||
      value.novels.length > 300 ||
      typeof value.hasMore !== "boolean"
    )
      throw new Error("[parse] 小说源列表返回格式无效");
    const novels = value.novels.map((item: any) => {
      if (
        !item ||
        typeof item !== "object" ||
        item.novelId == null ||
        typeof item.title !== "string" ||
        !item.title.trim()
      )
        throw new Error("[parse] 小说源列表包含无效作品");
      const novelId = String(item.novelId);
      if (!novelId.trim() || novelId.length > 4096 || item.title.length > 1000)
        throw new Error("[parse] 小说源作品标识或标题无效");
      const cover =
        typeof item.cover === "string" && item.cover
          ? safeRemote(item.cover, this.sourcesById.get(id)!.meta.url)
          : undefined;
      return {
        sourceId: id,
        novelId,
        title: item.title,
        author: typeof item.author === "string" ? item.author : undefined,
        cover,
        description:
          typeof item.description === "string" ? item.description : undefined,
        updatedAt:
          typeof item.updatedAt === "string" ? item.updatedAt : undefined,
      } satisfies OnlineNovel;
    });
    return { novels, page, hasMore: value.hasMore };
  }

  sourceDetails(
    id: NovelSourceId,
    novelId: string,
    value: any,
  ): OnlineNovelDetails {
    if (
      !value ||
      typeof value !== "object" ||
      typeof value.title !== "string" ||
      !value.title.trim() ||
      !Array.isArray(value.chapters) ||
      value.chapters.length > 100_000
    )
      throw new Error("[parse] 小说源详情返回格式无效");
    const chapters = value.chapters.map((chapter: any) => {
      if (
        !chapter ||
        typeof chapter !== "object" ||
        chapter.id == null ||
        typeof chapter.title !== "string"
      )
        throw new Error("[parse] 小说源目录包含无效章节");
      const chapId = String(chapter.id);
      if (!chapId.trim() || chapId.length > 4096 || chapter.title.length > 1000)
        throw new Error("[parse] 小说源章节标识或标题无效");
      return {
        id: chapId,
        title: chapter.title,
        volume: typeof chapter.volume === "string" ? chapter.volume : "正文",
        url: typeof chapter.url === "string" ? chapter.url : undefined,
        order:
          typeof chapter.order === "number" && Number.isFinite(chapter.order)
            ? chapter.order
            : undefined,
        revision:
          typeof chapter.revision === "string" ? chapter.revision : undefined,
      } satisfies NovelChapter;
    });
    const cover =
      typeof value.cover === "string" && value.cover
        ? safeRemote(value.cover, this.sourcesById.get(id)!.meta.url)
        : undefined;
    return {
      sourceId: id,
      novelId,
      title: value.title,
      author: typeof value.author === "string" ? value.author : undefined,
      cover,
      description:
        typeof value.description === "string" ? value.description : undefined,
      updatedAt:
        typeof value.updatedAt === "string" ? value.updatedAt : undefined,
      canExport: value.canExport === true,
      exportCost:
        Number.isSafeInteger(value.exportCost) && value.exportCost >= 0
          ? value.exportCost
          : undefined,
      chapters,
    };
  }

  sourceChapter(id: NovelSourceId, value: any) {
    if (
      !value ||
      typeof value !== "object" ||
      typeof value.title !== "string" ||
      typeof value.html !== "string" ||
      value.html.length > 64 * 1024 * 1024
    )
      throw new Error("[parse] 小说源正文返回格式无效或内容过大");
    const base = safeRemote(
      typeof value.base === "string" ? value.base : "",
      this.sourcesById.get(id)!.meta.url,
    );
    return {
      title: value.title.slice(0, 1000),
      html: value.html,
      base,
      font:
        typeof value.font === "string" && value.font
          ? safeRemote(value.font, base)
          : undefined,
    };
  }

  provider(id: NovelSourceId) {
    return {
      search: async (keyword: string, page: number) =>
        this.sourcePage(
          id,
          await (
            await this.scriptRuntime(id)
          ).runtime.call("search", [keyword, page]),
          page,
        ),
      discover: async (kind: "latest" | "popular", page: number) =>
        this.sourcePage(
          id,
          await (
            await this.scriptRuntime(id)
          ).runtime.call("discover", [kind, page]),
          page,
        ),
      details: async (novelId: string) =>
        this.sourceDetails(
          id,
          novelId,
          await (
            await this.scriptRuntime(id)
          ).runtime.call("details", [novelId]),
        ),
      chapter: async (novelId: string, chapter: NovelChapter) =>
        this.sourceChapter(
          id,
          await (
            await this.scriptRuntime(id)
          ).runtime.call("chapter", [novelId, chapter]),
        ),
      close: async () => this.closeSourceRuntime(id),
    };
  }

  async closeSourceRuntime(id: NovelSourceId) {
    const current = this.active.get(id);
    if (current) {
      try {
        await current.runtime.evaluate(
          "typeof __source.close === 'function' ? Promise.resolve(__source.close()) : true",
        );
      } catch {}
      this.active.delete(id);
      current.runtime.dispose();
    }
    await this.deps.getAuth().closeHub(id);
  }

  async closeAllRuntimes() {
    for (const id of this.active.keys())
      void this.closeSourceRuntime(id).catch(() => {});
  }

  async sources(): Promise<NovelSourceInfo[]> {
    const auth = this.deps.getAuth();
    return Promise.all(
      [...this.sourcesById.values()].map(async (source) => {
        const config = this.config(source.id);
        const cookies = await auth.ensureSession(source.id).cookies.get({
          url: source.meta.url,
        });
        let logged = Boolean(config.credentials);
        try {
          const active = await this.scriptRuntime(source.id);
          logged = Boolean(await active.runtime.call("isLogged"));
        } catch {
          logged ||= cookies.some((cookie) =>
            /uid|user|login|auth/i.test(cookie.name),
          );
        }
        const settingValues = Object.fromEntries(
          Object.entries(source.meta.settings).flatMap(([key, schema]) => {
            const value =
              (config as Record<string, unknown>)[key] ?? schema.default;
            return value === undefined ? [] : [[key, value]];
          }),
        );
        return {
          id: source.id,
          name: source.meta.name,
          url: source.meta.url,
          version: source.meta.version,
          enabled: config.enabled,
          logged,
          apiNode:
            typeof config.apiNode === "string" ? config.apiNode : undefined,
          error: source.error,
          update: Boolean(config.update),
          settings: source.meta.settings,
          settingValues,
          capabilities: source.meta.capabilities,
        };
      }),
    );
  }

  async settings(
    id: NovelSourceId,
    value: { enabled?: boolean; apiNode?: string; [key: string]: unknown },
  ) {
    this.source(id);
    if (
      !value ||
      typeof value !== "object" ||
      (value.enabled !== undefined && typeof value.enabled !== "boolean")
    )
      throw new Error("无效设置");
    const config = this.config(id);
    const metadata = this.sourcesById.get(id)!.meta;
    for (const [key, settingValue] of Object.entries(value)) {
      if (key === "enabled") continue;
      const schema = metadata.settings[key];
      if (!schema || ["__proto__", "constructor", "prototype"].includes(key))
        throw new Error("未知小说源设置");
      if (schema.type === "input" && typeof settingValue !== "string")
        throw new Error(`${schema.title || key} 必须是文本`);
      if (schema.type === "switch" && typeof settingValue !== "boolean")
        throw new Error(`${schema.title || key} 必须是开关`);
      if (
        schema.type === "select" &&
        !(schema.options || []).some(
          (option: any) =>
            (typeof option === "string" ? option : option?.value) ===
            settingValue,
        )
      )
        throw new Error(`${schema.title || key} 选项无效`);
      if (typeof settingValue === "string" && settingValue.length > 2048)
        throw new Error(`${schema.title || key} 内容过长`);
      if (
        schema.validator &&
        typeof settingValue === "string" &&
        !new RegExp(schema.validator).test(settingValue)
      )
        throw new Error(`${schema.title || key} 格式无效`);
    }
    this.deps.store.set("source", id, {
      ...config,
      enabled: value.enabled ?? config.enabled,
      ...Object.fromEntries(
        Object.entries(value).filter(([key]) => key !== "enabled"),
      ),
    });
    await this.closeSourceRuntime(id);
    this.deps.onChanged();
  }

  async login(id: NovelSourceId, email: string, password: string) {
    this.source(id);
    if (
      typeof email !== "string" ||
      typeof password !== "string" ||
      !email ||
      !password ||
      email.length > 256 ||
      password.length > 1024
    )
      throw new Error("请输入邮箱和密码");
    const active = await this.scriptRuntime(id);
    if (!active.meta.capabilities.login.includes("password"))
      throw new Error("此小说源不支持邮箱密码登录");
    await active.runtime.call("login", [email, password]);
    this.deps.onChanged();
  }

  async logout(id: NovelSourceId) {
    this.source(id);
    const config = this.config(id);
    config.credentials = undefined;
    this.deps.store.set("source", id, config);
    await this.deps.getAuth().ensureSession(id).clearStorageData();
    await this.closeSourceRuntime(id);
    this.deps.onChanged();
  }

  async repositories() {
    return this.deps.store.get<string[]>("setting", "repositories") || [];
  }

  private async fetchSource(url: string) {
    const parsed = new URL(url);
    const githubBlob = /^\/([^/]+)\/([^/]+)\/blob\/(.+)$/.exec(parsed.pathname);
    const normalized =
      parsed.hostname === "github.com" && githubBlob
        ? `https://raw.githubusercontent.com/${githubBlob[1]}/${githubBlob[2]}/${githubBlob[3]}`
        : url;
    const address = safeRemote(normalized, normalized);
    const repositorySession = this.deps.networkProxy.getSession(
      "novel-source-repositories",
      NETWORK_PROXY_KEYS.novel.repositories,
    );
    await this.deps.networkProxy.ready(repositorySession);
    const response = await repositorySession.fetch(address, {
      signal: AbortSignal.timeout(30_000),
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`小说源请求失败 (${response.status})`);
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > 4 * 1024 * 1024)
      throw new Error("小说源文件超过 4 MiB");
    if (/^\s*(?:<!doctype html|<html\b)/i.test(text))
      throw new Error("链接返回网页，请使用 JS 原始文件地址");
    return { text, url: response.url || address };
  }

  private async sourceIndex(text: string, base: string) {
    let entries: any;
    try {
      entries = JSON.parse(text);
    } catch {
      throw new Error("小说源仓库不是有效 JSON");
    }
    if (!Array.isArray(entries) && entries && Array.isArray(entries.sources))
      entries = entries.sources;
    if (!Array.isArray(entries) || !entries.length || entries.length > 5000)
      throw new Error("小说源仓库格式无效");
    return entries.map((entry: any) => {
      if (!entry || typeof entry !== "object")
        throw new Error("小说源仓库包含无效条目");
      const raw = entry.url || entry.fileName || entry.filename;
      if (typeof raw !== "string" || !raw)
        throw new Error("小说源仓库条目缺少 JS 地址");
      const url = safeRemote(new URL(raw, base).href, base);
      const existing = [...this.sourcesById.values()].find(
        (source) => source.url === url || (entry.id && source.id === entry.id),
      );
      return {
        name: String(entry.name || entry.id || raw),
        url,
        id: typeof entry.id === "string" ? entry.id : undefined,
        version: typeof entry.version === "string" ? entry.version : undefined,
        description:
          typeof entry.description === "string" ? entry.description : undefined,
        installedId: existing?.id,
      };
    });
  }

  async openAddress(address: string) {
    if (
      typeof address !== "string" ||
      !address.trim() ||
      address.length > 16_384
    )
      throw new Error("请输入有效小说源网址");
    const fetched = await this.fetchSource(address.trim());
    const text = fetched.text.trimStart();
    if (
      text.startsWith("[") ||
      (text.startsWith("{") && /\"sources\"\s*:/.test(text))
    ) {
      const entries = await this.sourceIndex(fetched.text, fetched.url);
      const repositories = await this.repositories();
      if (!repositories.includes(fetched.url))
        this.deps.store.set("setting", "repositories", [
          ...repositories,
          fetched.url,
        ]);
      return { kind: "repository" as const, entries };
    }
    const source = await this.installScript(fetched.text, fetched.url);
    return { kind: "source" as const, source };
  }

  async install(address: string) {
    const fetched = await this.fetchSource(address);
    if (
      fetched.text.trimStart().startsWith("[") ||
      /\"sources\"\s*:/.test(fetched.text.slice(0, 4096))
    )
      throw new Error("这是仓库索引，请先读取并选择一个来源");
    return this.installScript(fetched.text, fetched.url);
  }

  async importFile() {
    const result = await dialog.showOpenDialog(this.deps.getWindow()!, {
      title: "导入小说源或源集合",
      properties: ["openFile"],
      filters: [{ name: "小说源文件", extensions: ["json", "js"] }],
    });
    if (result.canceled || !result.filePaths[0]) return null;
    const file = result.filePaths[0];
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw new Error("所选小说源不是文件");
    if (stat.size > 4 * 1024 * 1024) throw new Error("小说源文件超过 4 MiB");

    if (path.extname(file).toLowerCase() === ".js") {
      const source = await this.installScript(
        await fs.readFile(file, "utf8"),
        "",
      );
      return { sources: [source], errors: [] };
    }

    let entries: any;
    try {
      entries = JSON.parse(await fs.readFile(file, "utf8"));
    } catch {
      throw new Error("本地小说源集合不是有效 JSON");
    }
    if (!Array.isArray(entries) && entries && Array.isArray(entries.sources))
      entries = entries.sources;
    if (!Array.isArray(entries) || !entries.length || entries.length > 5000)
      throw new Error("本地小说源集合格式无效");

    const baseDirectory = path.dirname(file);
    const realBaseDirectory = await fs.realpath(baseDirectory);
    const sources: NovelSourceInfo[] = [];
    const errors: string[] = [];
    const importedFiles = new Set<string>();
    for (const [index, entry] of entries.entries()) {
      const label =
        entry && typeof entry === "object"
          ? String(
              entry.name ||
                entry.id ||
                entry.fileName ||
                entry.filename ||
                `第 ${index + 1} 个来源`,
            )
          : `第 ${index + 1} 个来源`;
      try {
        const relativeFile = entry?.fileName || entry?.filename;
        if (
          typeof relativeFile !== "string" ||
          !relativeFile.trim() ||
          path.isAbsolute(relativeFile)
        ) {
          throw new Error("缺少有效的相对 JS 文件名");
        }
        const resolvedFile = path.resolve(baseDirectory, relativeFile);
        const relativeToBase = path.relative(baseDirectory, resolvedFile);
        if (
          !relativeToBase ||
          relativeToBase === ".." ||
          relativeToBase.startsWith(`..${path.sep}`) ||
          path.isAbsolute(relativeToBase)
        ) {
          throw new Error("JS 文件必须位于集合 JSON 所在目录内");
        }
        if (path.extname(resolvedFile).toLowerCase() !== ".js")
          throw new Error("集合条目必须指向 .js 文件");

        const realFile = await fs.realpath(resolvedFile);
        const realRelativeFile = path.relative(realBaseDirectory, realFile);
        if (
          !realRelativeFile ||
          realRelativeFile === ".." ||
          realRelativeFile.startsWith(`..${path.sep}`) ||
          path.isAbsolute(realRelativeFile)
        ) {
          throw new Error("JS 文件必须位于集合 JSON 所在目录内");
        }
        if (importedFiles.has(realFile)) continue;
        importedFiles.add(realFile);

        const scriptStat = await fs.stat(realFile);
        if (!scriptStat.isFile()) throw new Error("JS 来源不是文件");
        if (scriptStat.size > 4 * 1024 * 1024)
          throw new Error("小说源脚本超过 4 MiB");
        sources.push(
          await this.installScript(await fs.readFile(realFile, "utf8"), ""),
        );
      } catch (error) {
        errors.push(`${label}：${errorMessage(error)}`);
      }
    }
    return { sources, errors };
  }

  private async installScript(script: string, url: string, updateId?: string) {
    const auth = this.deps.getAuth();
    const stageId = `staging-${randomUUID()}`;
    const stage: SavedSource = {
      id: stageId,
      script,
      url,
      hash: hash(script),
      meta: {} as NovelRuntimeMeta,
      settings: { enabled: true },
    };
    this.sourcesById.set(stageId, stage);
    const state: NovelRuntimeState = {
      data: {},
      settings: {},
      credentials: {},
    };
    const runtime = new NovelScriptRuntime(script, state, (msg) =>
      this.runtimeHost(stageId, msg),
    );
    let meta: NovelRuntimeMeta;
    try {
      meta = await runtime.open();
    } finally {
      runtime.dispose();
      this.sourcesById.delete(stageId);
      const stageSession = auth.sessions.get(stageId);
      auth.sessions.delete(stageId);
      if (stageSession) await stageSession.clearStorageData().catch(() => {});
    }
    const id = meta.id;
    const old = this.sourcesById.get(id);
    if (updateId && updateId !== id)
      throw new Error("更新脚本的小说源标识发生变化");
    const config = old
      ? { ...this.config(id), update: undefined }
      : { enabled: true };
    const record: SavedSource = {
      id,
      script,
      url: url || meta.url,
      hash: hash(script),
      meta,
      settings: config,
    };
    this.deps.store.set("source-script", id, {
      id,
      script,
      url: record.url,
      hash: record.hash,
      meta,
    });
    if (!old) this.deps.store.set("source", id, config);
    this.sourcesById.set(id, record);
    auth.ensureSession(id);
    await this.closeSourceRuntime(id);
    this.deps.onChanged();
    return (await this.sources()).find((source) => source.id === id)!;
  }

  async checkUpdates() {
    await Promise.all(
      [...this.sourcesById.values()].map(async (source) => {
        const updateUrl = source.meta.updateUrl || source.url;
        if (!updateUrl) return;
        try {
          const { text } = await this.fetchSource(updateUrl);
          const config = this.config(source.id);
          config.update = hash(text) !== source.hash;
          this.deps.store.set("source", source.id, config);
        } catch (error) {
          source.error = errorMessage(error);
        }
      }),
    );
    this.deps.onChanged();
    return this.sources();
  }

  async update(id: NovelSourceId) {
    const source = this.sourcesById.get(this.source(id))!;
    const updateUrl = source.meta.updateUrl || source.url;
    if (!updateUrl)
      throw new Error("此本地来源没有更新地址，请从新脚本文件重新导入");
    const { text, url } = await this.fetchSource(updateUrl);
    return this.installScript(text, url, id);
  }

  async uninstall(id: NovelSourceId) {
    this.source(id);
    this.deps.onBeforeUninstall(id);
    await this.closeSourceRuntime(id);
    await this.deps.getAuth().ensureSession(id).clearStorageData();
    this.sourcesById.delete(id);
    this.deps.store.delete("source-script", id);
    this.deps.store.delete("source", id);
    this.deps.store.delete("source-data", id);
    this.deps.onChanged();
  }
}
