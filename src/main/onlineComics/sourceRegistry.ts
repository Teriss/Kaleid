import {
  dialog,
  safeStorage,
  utilityProcess,
  type BrowserWindow,
} from "electron";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { NETWORK_PROXY_KEYS } from "../../shared/networkProxy";
import type { NetworkProxyManager } from "../networkProxy";
import type {
  ComicAddressResult,
  ComicRepositoryEntry,
  ComicSourceInfo,
} from "../../shared/onlineComics";
import { digest, type OnlineComicStore } from "./store";
import type { ComicSessionAuth } from "./sessionAuth";
import { clean, httpURL, sourceURL, type Download, type Source } from "./types";

export class ComicSourceRegistry {
  readonly sourcesMap = new Map<string, Source>();
  readonly initialized = new Set<string>();
  readonly sourceAbort = new Map<string, AbortController>();
  private child: ReturnType<typeof utilityProcess.fork>;
  private requests = new Map<
    number,
    {
      resolve(value: any): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private serial = 0;
  private loading = new Map<string, Promise<Source>>();
  private initializing = new Map<string, Promise<void>>();
  private childDead = false;

  constructor(
    private deps: {
      getWindow: () => BrowserWindow | null;
      here: string;
      store: OnlineComicStore;
      networkProxy: NetworkProxyManager;
      getAuth: () => ComicSessionAuth;
      onUnloadSource: (source: Source) => void;
      pauseDownload: (id: string) => Promise<void>;
      resumeDownload: (id: string) => Promise<void>;
      isClosed: () => boolean;
      onChanged: () => void;
    },
  ) {
    for (const record of this.deps.store.all("source")) {
      try {
        const state = record.secret
          ? JSON.parse(
              safeStorage.decryptString(Buffer.from(record.secret, "base64")),
            )
          : { data: {}, settings: {}, logged: false };
        this.sourcesMap.set(record.id, {
          ...record,
          state: {
            ...state,
            cookies: Array.isArray(state.cookies) ? state.cookies : [],
          },
          token: undefined,
        });
      } catch {
        this.sourcesMap.set(record.id, {
          ...record,
          state: { data: {}, settings: {}, logged: false, cookies: [] },
          token: undefined,
          error: "账号数据无法解密，请重新登录",
        });
      }
    }
    this.child = utilityProcess.fork(
      path.join(this.deps.here, "comicSourceWorker.js"),
      [],
      { serviceName: "Comic Sources" },
    );
    this.child.on("message", (msg: any) => {
      void this.handleMessage(msg);
    });
    this.child.on("exit", () => {
      this.childDead = true;
      for (const source of this.sourcesMap.values()) {
        this.sourceAbort.get(source.id)?.abort();
        this.deps.getAuth().dismissSourceUI(source);
        source.token = undefined;
        source.error = "漫画源进程已退出，请重启应用";
      }
      for (const request of this.requests.values()) {
        clearTimeout(request.timer);
        request.reject(new Error("漫画源进程已退出"));
      }
      this.requests.clear();
      this.deps.onChanged();
    });
  }

  save = (source: Source) => {
    if (source.staging) return;
    const { state, token: _token, ...record } = source;
    let secret = "";
    if (
      Object.keys(state.data).length ||
      Object.keys(state.settings).length ||
      (Array.isArray(state.cookies) && state.cookies.length > 0) ||
      state.logged
    ) {
      if (!safeStorage.isEncryptionAvailable())
        throw new Error("系统加密不可用，无法保存漫画源账号与设置");
      secret = safeStorage
        .encryptString(
          JSON.stringify({
            data: state.data,
            settings: state.settings,
            cookies: state.cookies,
            logged: state.logged,
          }),
        )
        .toString("base64");
    }
    this.deps.store.set("source", source.id, {
      ...record,
      meta: clean(record.meta),
      secret,
    });
  };

  private async handleMessage(msg: any) {
    if (this.deps.isClosed()) return;
    if (msg.event === "instance-exit") {
      const source = this.sourcesMap.get(msg.sourceId);
      if (source && source.token === msg.token) {
        this.sourceAbort.get(source.id)?.abort();
        this.deps.getAuth().dismissSourceUI(source);
        this.initialized.delete(msg.token);
        source.token = undefined;
        source.error = "源运行环境已退出，重试将重新创建：" + String(msg.error);
        this.deps.onChanged();
      }
      return;
    }
    if (msg.event === "host") {
      try {
        const source = this.sourcesMap.get(msg.sourceId);
        if (!source || source.token !== msg.token)
          throw new Error("源实例已失效");
        const value = await this.deps.getAuth().host(source, msg.message);
        if (source.token !== msg.token) throw new Error("源实例已失效");
        if (!this.deps.isClosed() && !this.childDead)
          this.child.postMessage({ hostResponse: msg.request, value });
      } catch (error) {
        if (!this.deps.isClosed() && !this.childDead) {
          try {
            this.child.postMessage({
              hostResponse: msg.request,
              error: String(error),
            });
          } catch {}
        }
      }
      return;
    }
    const source = this.sourcesMap.get(msg.sourceId);
    if (source && msg.token === source.token && msg.state) {
      source.state = msg.state;
      try {
        this.save(source);
      } catch (error) {
        msg.error = String(error);
      }
    }
    const task = this.requests.get(msg.id);
    if (!task) return;
    this.requests.delete(msg.id);
    clearTimeout(task.timer);
    if (!source || msg.token !== source.token)
      task.reject(new Error("源实例已失效"));
    else if (msg.error) task.reject(new Error(msg.error));
    else task.resolve(msg.result);
  }

  rpc = (source: Source, operation: string, ...args: any[]): Promise<any> => {
    if (this.deps.isClosed())
      return Promise.reject(new Error("漫画源服务已关闭"));
    if (this.childDead)
      return Promise.reject(new Error("漫画源进程已退出，请重启应用"));
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.requests.delete(id);
        reject(new Error("漫画源处理超时"));
      }, 185000);
      this.requests.set(id, { resolve, reject, timer });
      try {
        this.child.postMessage({
          id,
          sourceId: source.id,
          token: source.token,
          operation,
          args,
        });
      } catch (error) {
        clearTimeout(timer);
        this.requests.delete(id);
        reject(new Error(String(error)));
      }
    });
  };

  source(id: string) {
    const source = this.sourcesMap.get(id);
    if (!source) throw new Error("漫画源尚未安装");
    return source;
  }

  ready = async (id: string, init = true): Promise<Source> => {
    const source = this.source(id);
    if (!source.enabled) throw new Error("漫画源已停用");
    if (this.loading.has(id)) await this.loading.get(id);
    if (!source.token) {
      const promise = (async () => {
        source.token = randomUUID();
        this.sourceAbort.get(source.id)?.abort();
        this.sourceAbort.set(source.id, new AbortController());
        const sourceSession = this.deps.getAuth().sourceSession(source);
        const persistedCookies = Array.isArray(source.state.cookies)
          ? source.state.cookies
          : [];
        const currentCookies = await sourceSession.cookies.get({});
        const currentCookieKeys = new Set(
          currentCookies.map(
            (cookie) => `${cookie.name}|${cookie.domain}|${cookie.path}`,
          ),
        );
        for (const cookie of persistedCookies) {
          const domain = String(cookie.domain || "").replace(/^\./, "");
          const cookiePath = cookie.path || "/";
          if (
            !domain ||
            currentCookieKeys.has(
              `${cookie.name}|${cookie.domain}|${cookiePath}`,
            )
          )
            continue;
          if (
            Number.isFinite(Number(cookie.expirationDate)) &&
            Number(cookie.expirationDate) <= Date.now() / 1000
          )
            continue;
          await sourceSession.cookies.set({
            url: `${cookie.secure ? "https" : "http"}://${domain}${cookiePath}`,
            name: cookie.name,
            value: cookie.value,
            domain: cookie.domain,
            path: cookiePath,
            secure: cookie.secure,
            httpOnly: cookie.httpOnly,
            ...(Number.isFinite(Number(cookie.expirationDate))
              ? { expirationDate: Number(cookie.expirationDate) }
              : {}),
            ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
          });
          currentCookieKeys.add(
            `${cookie.name}|${cookie.domain}|${cookiePath}`,
          );
        }
        source.state.cookies = await sourceSession.cookies.get({});
        try {
          source.meta = await this.rpc(
            source,
            "load",
            source.script,
            source.state,
          );
          if (source.meta.key === "ehentai") {
            const ses = this.deps.getAuth().sourceSession(source);
            const forumCookies = await ses.cookies.get({
              url: "https://forums.e-hentai.org",
            });
            const exhentaiCookies = await ses.cookies.get({
              url: "https://exhentai.org",
            });
            const exhentaiIgneous = exhentaiCookies.find(
              (cookie) =>
                cookie.name === "igneous" &&
                cookie.value &&
                !["mystery", "null"].includes(cookie.value.toLowerCase()),
            );
            for (const cookie of forumCookies) {
              if (cookie.name === "cf_clearance") continue;
              if (
                cookie.name === "igneous" &&
                (!cookie.value ||
                  ["mystery", "null"].includes(cookie.value.toLowerCase()))
              )
                continue;
              if (cookie.name === "igneous" && exhentaiIgneous) continue;
              await ses.cookies.set({
                url: "https://exhentai.org",
                name: cookie.name,
                value: cookie.value,
                domain: ".exhentai.org",
                path: cookie.path,
                secure: cookie.secure,
                httpOnly: cookie.httpOnly,
                expirationDate: cookie.expirationDate,
                sameSite: cookie.sameSite,
              });
            }
            source.state.cookies = await ses.cookies.get({});
            const exhentaiCookieNames = new Set(
              (await ses.cookies.get({ url: "https://exhentai.org" })).map(
                (cookie) => cookie.name,
              ),
            );
            if (
              source.state.logged &&
              (!exhentaiCookieNames.has("ipb_member_id") ||
                !exhentaiCookieNames.has("ipb_pass_hash"))
            )
              source.state.logged = false;
            await this.rpc(source, "state", {
              logged: source.state.logged,
              cookies: source.state.cookies,
            });
          }
          source.error = undefined;
          this.save(source);
          return source;
        } catch (error) {
          this.sourceAbort.get(source.id)?.abort();
          this.deps.getAuth().dismissSourceUI(source);
          source.token = undefined;
          source.error = String(error);
          throw error;
        }
      })();
      this.loading.set(id, promise);
      try {
        await promise;
      } finally {
        this.loading.delete(id);
      }
    }
    if (init && !this.initialized.has(source.token!)) {
      const token = source.token!;
      let promise = this.initializing.get(token);
      if (!promise) {
        promise = this.rpc(source, "initialize").then(async () => {
          source.meta = await this.rpc(source, "inspect");
          this.initialized.add(token);
        });
        this.initializing.set(token, promise);
      }
      try {
        await promise;
      } catch (error) {
        source.error = String(error);
        throw error;
      } finally {
        this.initializing.delete(token);
      }
    }
    return source;
  };

  async unload(source: Source) {
    this.deps.onUnloadSource(source);
    this.sourceAbort.get(source.id)?.abort();
    this.deps.getAuth().dismissSourceUI(source);
    if (source.token) {
      try {
        const result = await this.rpc(source, "unload");
        if (result?.engineTeardownWarning)
          source.error =
            "源引擎释放异常，已丢弃独立运行环境；重新启用可创建新实例";
      } catch {}
      this.initialized.delete(source.token);
    }
    source.token = undefined;
  }

  private info(source: Source): ComicSourceInfo {
    return {
      ...clean(source.meta),
      id: source.id,
      url: source.url,
      hash: source.hash,
      enabled: source.enabled,
      logged: source.state.logged,
      settingValues: source.state.settings,
      error: source.error,
      update: source.update,
    };
  }

  sources = async () =>
    [...this.sourcesMap.values()]
      .filter((s) => !s.staging)
      .map((s) => this.info(s));

  repositories = async (): Promise<string[]> =>
    this.deps.store.get("preferences", "repositories") ?? [];

  private async rememberRepository(url: string) {
    this.deps.store.set("preferences", "repositories", [
      ...new Set([...(await this.repositories()), url]),
    ]);
  }

  private parseRepository = async (
    url: string,
    text: string,
  ): Promise<ComicRepositoryEntry[]> => {
    if (text.length > 4 * 1024 * 1024) throw new Error("源仓库过大");
    let entries: any;
    try {
      entries = JSON.parse(text);
    } catch {
      throw new Error("源地址不是有效的 JSON 仓库索引");
    }
    if (!Array.isArray(entries) || entries.length > 5000)
      throw new Error("无效源仓库格式：预期为漫画源列表");
    const result = entries.map((entry: any) => {
      if (!entry || typeof entry !== "object")
        throw new Error("源仓库中包含无效条目");
      const rawScriptURL = entry.url || entry.fileName || entry.filename;
      if (typeof rawScriptURL !== "string" || !rawScriptURL)
        throw new Error("源仓库条目缺少脚本地址");
      const scriptURL = sourceURL(
        entry.url
          ? new URL(entry.url, url).href
          : new URL(rawScriptURL, url).href,
      );
      return {
        name: String(entry.name || entry.key || rawScriptURL),
        url: scriptURL,
        version: entry.version,
        description: entry.description,
        key: entry.key,
        installedId: [...this.sourcesMap.values()].find(
          (s) => s.url === scriptURL || (entry.key && s.meta.key === entry.key),
        )?.id,
      };
    });
    await this.rememberRepository(url);
    return result;
  };

  repository = async (address: string): Promise<ComicRepositoryEntry[]> => {
    const url = sourceURL(address);
    const repositorySession = this.deps.networkProxy.getSession(
      "comic-repositories",
      NETWORK_PROXY_KEYS.comic.repositories,
    );
    await this.deps.networkProxy.ready(repositorySession);
    const response = await repositorySession.fetch(url, {
      signal: AbortSignal.timeout(30000),
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`源仓库请求失败 (${response.status})`);
    return this.parseRepository(url, await response.text());
  };

  openAddress = async (address: string): Promise<ComicAddressResult> => {
    const url = sourceURL(address);
    const repositorySession = this.deps.networkProxy.getSession(
      "comic-repositories",
      NETWORK_PROXY_KEYS.comic.repositories,
    );
    await this.deps.networkProxy.ready(repositorySession);
    const response = await repositorySession.fetch(url, {
      signal: AbortSignal.timeout(30000),
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`源地址请求失败 (${response.status})`);
    const text = await response.text();
    if (text.length > 4 * 1024 * 1024) throw new Error("源文件超过 4 MiB");
    const contentType = response.headers.get("content-type") || "";
    const trimmed = text.trimStart();
    if (
      contentType.includes("text/html") ||
      /^<!doctype html|^<html\b/i.test(trimmed)
    )
      throw new Error(
        "链接返回了网页而不是漫画源脚本，请使用 Raw 或 jsDelivr 脚本链接",
      );
    let parsed: unknown;
    if (trimmed.startsWith("[")) {
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error("仓库索引 JSON 格式错误");
      }
      if (!Array.isArray(parsed)) throw new Error("无效源仓库格式");
      return {
        kind: "repository",
        entries: await this.parseRepository(url, text),
      };
    }
    try {
      const installed = await this.installScript(text, url);
      return { kind: "source", source: installed };
    } catch (error) {
      throw new Error(
        `漫画源初始化失败：${String(error).replace(/^Error:\s*/, "")}`,
      );
    }
  };

  removeRepository = async (url: string) => {
    this.deps.store.set(
      "preferences",
      "repositories",
      (await this.repositories()).filter((item) => item !== url),
    );
  };

  private async script(url: string) {
    const repositorySession = this.deps.networkProxy.getSession(
      "comic-repositories",
      NETWORK_PROXY_KEYS.comic.repositories,
    );
    await this.deps.networkProxy.ready(repositorySession);
    const r = await repositorySession.fetch(sourceURL(url), {
      signal: AbortSignal.timeout(30000),
      cache: "no-store",
    });
    if (!r.ok) throw new Error(`源脚本请求失败 (${r.status})`);
    const text = await r.text();
    if (text.length > 4 * 1024 * 1024) throw new Error("源脚本过大");
    const trimmed = text.trimStart();
    if (/^<!doctype html|^<html\b/i.test(trimmed))
      throw new Error("脚本链接返回了网页，请使用 Raw 或 jsDelivr 链接");
    return text;
  }

  private async installScript(script: string, url: string, previous?: Source) {
    const candidate: Source = {
      staging: true,
      id: randomUUID(),
      script,
      url,
      hash: digest(script),
      enabled: true,
      meta: {},
      state: { data: {}, settings: {}, logged: false, cookies: [] },
    };
    this.sourcesMap.set(candidate.id, candidate);
    const cleanup = async () => {
      await this.unload(candidate);
      this.sourcesMap.delete(candidate.id);
      await this.deps.getAuth().sourceSession(candidate).clearStorageData();
    };
    try {
      await this.ready(candidate.id, false);
      const duplicate =
        previous ||
        [...this.sourcesMap.values()].find(
          (s) => !s.staging && s.meta.key === candidate.meta.key,
        );
      if (duplicate) {
        if (candidate.meta.key !== duplicate.meta.key)
          throw new Error("更新脚本的源标识发生变化");
        await this.unload(candidate);
        candidate.state = structuredClone(duplicate.state);
        const ses = this.deps.getAuth().sourceSession(candidate);
        for (const cookie of await this.deps
          .getAuth()
          .sourceSession(duplicate)
          .cookies.get({})) {
          if (!cookie.domain) continue;
          const cookieUrl =
            (cookie.secure ? "https://" : "http://") +
            cookie.domain.replace(/^\./, "") +
            (cookie.path || "/");
          await ses.cookies.set({
            url: cookieUrl,
            name: cookie.name,
            value: cookie.value,
            domain: cookie.domain,
            path: cookie.path,
            secure: cookie.secure,
            httpOnly: cookie.httpOnly,
            expirationDate: cookie.expirationDate,
          });
        }
        await this.ready(candidate.id, true);
        const meta = candidate.meta;
        const state = candidate.state;
        await cleanup();
        const resumable = this.deps.store
          .all<Download>("download")
          .filter(
            (task) =>
              task.sourceId === duplicate.id &&
              ["queued", "downloading"].includes(task.state),
          );
        for (const task of resumable) await this.deps.pauseDownload(task.id);
        await this.unload(duplicate);
        Object.assign(duplicate, {
          script,
          url: url || duplicate.url,
          hash: digest(script),
          meta,
          state,
          error: undefined,
          update: false,
        });
        this.save(duplicate);
        for (const task of resumable) await this.deps.resumeDownload(task.id);
        this.deps.onChanged();
        return this.info(duplicate);
      }
      const stableId = digest("venera:" + candidate.meta.key).slice(0, 32);
      const state = candidate.state;
      const meta = candidate.meta;
      await cleanup();
      const source: Source = {
        ...candidate,
        id: stableId,
        token: undefined,
        staging: false,
        state,
        meta,
        url: url || meta.url || "",
      };
      this.sourcesMap.set(source.id, source);
      this.save(source);
      this.deps.onChanged();
      return this.info(source);
    } catch (error) {
      if (this.sourcesMap.has(candidate.id)) await cleanup();
      throw error;
    }
  }

  install = async (url: string) =>
    this.installScript(await this.script(url), httpURL(url));

  importFile = async () => {
    const result = await dialog.showOpenDialog(this.deps.getWindow()!, {
      title: "导入 Venera 漫画源",
      filters: [{ name: "JavaScript 漫画源", extensions: ["js"] }],
      properties: ["openFile"],
    });
    if (result.canceled) return null;
    const stat = await fs.stat(result.filePaths[0]);
    if (stat.size > 4 * 1024 * 1024) throw new Error("漫画源脚本过大");
    return this.installScript(
      await fs.readFile(result.filePaths[0], "utf8"),
      "",
    );
  };

  enable = async (id: string, enabled: boolean) => {
    const s = this.source(id);
    if (typeof enabled !== "boolean") throw new Error("无效状态");
    if (!enabled) {
      for (const task of this.deps.store.all<Download>("download"))
        if (
          task.sourceId === id &&
          ["queued", "downloading"].includes(task.state)
        )
          await this.deps.pauseDownload(task.id);
      await this.unload(s);
    }
    s.enabled = enabled;
    this.save(s);
    this.deps.onChanged();
  };

  uninstall = async (id: string) => {
    const s = this.source(id);
    for (const job of this.deps.store.all<Download>("download"))
      if (job.sourceId === id && ["queued", "downloading"].includes(job.state))
        await this.deps.pauseDownload(job.id);
    await this.unload(s);
    await this.deps.getAuth().sourceSession(s).clearStorageData();
    this.sourcesMap.delete(id);
    this.deps.store.delete("source", id);
    this.deps.onChanged();
  };

  checkUpdates = async () => {
    await Promise.allSettled(
      [...this.sourcesMap.values()]
        .filter((s) => s.url)
        .map(async (s) => {
          try {
            const script = await this.script(s.url);
            s.update = digest(script) !== s.hash;
            s.error = undefined;
          } catch (error) {
            s.error = String(error);
          }
        }),
    );
    this.deps.onChanged();
    return this.sources();
  };

  update = async (id: string) => {
    const s = this.source(id);
    return this.installScript(await this.script(s.url), s.url, s);
  };

  settings = async (id: string, values: Record<string, unknown>) => {
    const s = this.source(id);
    if (!values || typeof values !== "object" || Array.isArray(values))
      throw new Error("无效源设置");
    for (const [key, value] of Object.entries(values)) {
      const spec = s.meta.settings?.[key];
      if (!spec || ["__proto__", "constructor", "prototype"].includes(key))
        throw new Error("未知源设置");
      if (
        spec.validator &&
        typeof value === "string" &&
        !new RegExp(spec.validator).test(value)
      )
        throw new Error(`${spec.title || key} 格式无效`);
    }
    await this.unload(s);
    s.state.settings = { ...s.state.settings, ...values };
    this.save(s);
    this.deps.onChanged();
  };

  settingAction = async (id: string, key: string) => {
    const s = await this.ready(id);
    if (
      !Object.hasOwn(s.meta.settings || {}, key) ||
      s.meta.settings[key].type !== "callback"
    )
      throw new Error("未知设置操作");
    await this.rpc(
      s,
      "evaluate",
      `__source.settings[${JSON.stringify(key)}].callback()`,
    );
    this.deps.onChanged();
  };

  close() {
    for (const controller of this.sourceAbort.values()) controller.abort();
    for (const request of this.requests.values()) {
      clearTimeout(request.timer);
      request.reject(new Error("服务关闭"));
    }
    this.requests.clear();
    this.child.kill();
  }
}
