import { BrowserWindow, clipboard, session, shell } from "electron";
import { randomUUID } from "node:crypto";
import { NETWORK_PROXY_KEYS } from "../../shared/networkProxy";
import type { NetworkProxyManager } from "../networkProxy";
import { prepareSourceRequest, sourceResponseCacheKey } from "./network";
import { httpURL, type Asset, type Source } from "./types";

export class ComicSessionAuth {
  private ui = new Map<
    string,
    {
      sourceId: string;
      token: string;
      resolve(value: any): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private webLogins = new Map<
    BrowserWindow,
    { sourceId: string; token: string }
  >();
  private loadingUI = new Map<string, string>();
  private requestTails = new Map<string, Promise<unknown>>();
  private sourceResponseCache = new Map<
    string,
    {
      sourceId: string;
      time: number;
      status: number;
      headers: Record<string, string>;
      body: Uint8Array;
    }
  >();
  private sourceResponseCacheBytes = 0;
  private sourceSessionSetup = new WeakMap<object, Promise<void>>();

  constructor(
    private deps: {
      getWindow: () => BrowserWindow | null;
      networkProxy: NetworkProxyManager;
      sourcesMap: Map<string, Source>;
      sourceAbort: Map<string, AbortController>;
      initialized: Set<string>;
      getDownloadJob: (id: string) => AbortController | undefined;
      isBackgroundSource: (id: string) => boolean;
      ready: (id: string, init?: boolean) => Promise<Source>;
      rpc: (source: Source, operation: string, ...args: any[]) => Promise<any>;
      save: (source: Source) => void;
      assetURL: (asset: Asset) => string;
      onChanged: () => void;
    },
  ) {}

  sourceSession(source: Source) {
    const ses = this.deps.networkProxy.getSession(
      `persist:comic-${source.id}`,
      NETWORK_PROXY_KEYS.comic.source(source.id),
      NETWORK_PROXY_KEYS.comic.default,
    );
    if (!this.sourceSessionSetup.has(ses)) {
      ses.setPermissionRequestHandler((_contents, _permission, callback) =>
        callback(false),
      );
      ses.setPermissionCheckHandler(() => false);
      this.sourceSessionSetup.set(ses, this.deps.networkProxy.ready(ses));
    }
    return ses;
  }

  dismissSourceUI(source: Source) {
    for (const key of this.loadingUI.keys())
      if (key.startsWith(source.id + ":")) this.loadingUI.delete(key);
    for (const [win, login] of this.webLogins)
      if (login.sourceId === source.id && !win.isDestroyed()) win.close();
    for (const [id, request] of this.ui)
      if (request.sourceId === source.id) {
        clearTimeout(request.timer);
        request.resolve(null);
        this.deps.getWindow()?.webContents.send("comic:ui", {
          id,
          sourceId: source.id,
          kind: "dismiss",
        });
        this.ui.delete(id);
      }
  }

  private async nativeHttpRequest(
    ses: ReturnType<typeof session.fromPartition>,
    url: string,
    init: RequestInit,
  ) {
    const proxy = (await ses.resolveProxy(url)).split(/[;,]/, 1)[0].trim();
    if (proxy && proxy.toUpperCase() !== "DIRECT")
      return ses.fetch(url, {
        ...init,
        credentials: "include",
        redirect: "follow",
      });

    const origin = new URL(url).origin;
    let currentUrl = url;
    let method = String(init.method || "GET").toUpperCase();
    let body = init.body;
    for (let redirects = 0; redirects <= 20; redirects++) {
      const headers = new Headers(init.headers);
      const cookies = new Map(
        (await ses.cookies.get({ url: currentUrl })).map((cookie) => [
          cookie.name,
          cookie.value,
        ]),
      );
      if (new URL(currentUrl).origin === origin) {
        for (const pair of (headers.get("cookie") || "").split(";")) {
          const equal = pair.indexOf("=");
          if (equal > 0)
            cookies.set(
              pair.slice(0, equal).trim(),
              pair.slice(equal + 1).trim(),
            );
        }
      }
      headers.delete("cookie");
      if (cookies.size)
        headers.set(
          "cookie",
          [...cookies].map(([key, value]) => `${key}=${value}`).join("; "),
        );
      const response = await fetch(currentUrl, {
        method,
        headers,
        body: ["GET", "HEAD"].includes(method) ? undefined : body,
        signal: init.signal,
        redirect: "manual",
      });
      const responseHeaders = response.headers as Headers & {
        getSetCookie?: () => string[];
      };
      const setCookies =
        responseHeaders.getSetCookie?.() ||
        (response.headers.get("set-cookie")
          ? [response.headers.get("set-cookie")!]
          : []);
      for (const rawCookie of setCookies) {
        const [pair, ...attributes] = rawCookie.split(";");
        const separator = pair.indexOf("=");
        if (separator <= 0) continue;
        const name = pair.slice(0, separator).trim();
        const value = pair.slice(separator + 1).trim();
        const fields = new Map<string, string>();
        for (const attribute of attributes) {
          const index = attribute.indexOf("=");
          fields.set(
            (index < 0 ? attribute : attribute.slice(0, index))
              .trim()
              .toLowerCase(),
            index < 0 ? "" : attribute.slice(index + 1).trim(),
          );
        }
        const maxAge = Number(fields.get("max-age"));
        if (Number.isFinite(maxAge) && maxAge <= 0) {
          await ses.cookies.remove(currentUrl, name);
          continue;
        }
        const expires = fields.get("expires");
        const expirationDate = Number.isFinite(maxAge)
          ? Date.now() / 1000 + maxAge
          : expires && Number.isFinite(Date.parse(expires))
            ? Date.parse(expires) / 1000
            : undefined;
        await ses.cookies.set({
          url: currentUrl,
          name,
          value,
          domain: fields.get("domain") || undefined,
          path: fields.get("path") || undefined,
          secure: fields.has("secure"),
          httpOnly: fields.has("httponly"),
          expirationDate,
        });
      }
      const location = response.headers.get("location");
      if (![301, 302, 303, 307, 308].includes(response.status) || !location)
        return response;
      if (redirects === 20) throw new Error("HTTP 重定向次数超过限制");
      await response.body?.cancel();
      if (
        response.status === 303 ||
        ([301, 302].includes(response.status) && method === "POST")
      ) {
        method = "GET";
        body = undefined;
      }
      currentUrl = new URL(location, currentUrl).toString();
    }
    throw new Error("HTTP 重定向次数超过限制");
  }

  async host(source: Source, m: any): Promise<any> {
    const ses = this.sourceSession(source);
    switch (m.method) {
      case "http": {
        const url = httpURL(m.url);
        await this.sourceSessionSetup.get(ses);
        const prepared = prepareSourceRequest(m.headers || {}, m.extra || {});
        const headers = prepared.headers;
        if (
          !m.serialized &&
          Object.entries(m.headers || {}).some(
            ([key, value]) =>
              key.toLowerCase() === "prevent-parallel" &&
              String(value) === "true",
          )
        ) {
          const key = `${source.id}:${new URL(url).origin}${new URL(url).pathname}`;
          const previous = this.requestTails.get(key) || Promise.resolve();
          const result = previous
            .catch(() => {})
            .then(() => this.host(source, { ...m, serialized: true }));
          this.requestTails.set(key, result);
          void result
            .finally(() => {
              if (this.requestTails.get(key) === result)
                this.requestTails.delete(key);
            })
            .catch(() => {});
          return result;
        }
        const storedCookies = await ses.cookies.get({ url });
        const cookies = new Map(
          storedCookies.map((cookie) => [cookie.name, cookie.value]),
        );
        for (const pair of (headers.get("cookie") || "").split(";")) {
          const equal = pair.indexOf("=");
          if (equal > 0)
            cookies.set(
              pair.slice(0, equal).trim(),
              pair.slice(equal + 1).trim(),
            );
        }
        if (cookies.size)
          headers.set(
            "cookie",
            [...cookies].map(([key, value]) => `${key}=${value}`).join("; "),
          );
        const jobController = m.requestTag
          ? this.deps.getDownloadJob(m.requestTag)
          : undefined;
        const signal = AbortSignal.any([
          this.deps.sourceAbort.get(source.id)!.signal,
          ...(jobController ? [jobController.signal] : []),
          AbortSignal.timeout(45000),
        ]);
        const method = String(m.http_method || "GET").toUpperCase();
        let body = m.data;
        if (
          body &&
          typeof body === "object" &&
          !(body instanceof ArrayBuffer) &&
          !ArrayBuffer.isView(body)
        ) {
          if (
            headers
              .get("content-type")
              ?.includes("application/x-www-form-urlencoded")
          )
            body = new URLSearchParams(body).toString();
          else {
            body = JSON.stringify(body);
            if (!headers.has("content-type"))
              headers.set("content-type", "application/json");
          }
        }
        const cacheable = method === "GET" && body == null;
        const cacheKey = cacheable
          ? sourceResponseCacheKey(source.id, url, headers)
          : "";
        if (cacheable && prepared.cacheTime === "no") {
          const old = this.sourceResponseCache.get(cacheKey);
          if (old) {
            this.sourceResponseCacheBytes -= old.body.byteLength;
            this.sourceResponseCache.delete(cacheKey);
          }
        } else if (cacheable) {
          const cached = this.sourceResponseCache.get(cacheKey);
          const lifetime =
            prepared.cacheTime === "long" ? 6 * 60 * 60 * 1000 : 5000;
          if (cached && Date.now() - cached.time < lifetime) {
            this.sourceResponseCache.delete(cacheKey);
            this.sourceResponseCache.set(cacheKey, {
              ...cached,
              time: Date.now(),
            });
            return {
              status: cached.status ?? 200,
              headers: cached.headers,
              body: m.bytes
                ? cached.body.slice().buffer
                : new TextDecoder().decode(cached.body),
              cookies: await ses.cookies.get({}),
            };
          }
          if (cached) {
            this.sourceResponseCacheBytes -= cached.body.byteLength;
            this.sourceResponseCache.delete(cacheKey);
          }
        }
        const useNativeHttp = prepared.httpClient === "dart:io";
        const response = useNativeHttp
          ? await this.nativeHttpRequest(ses, url, {
              method,
              headers,
              body: ["GET", "HEAD"].includes(method) ? undefined : body,
              signal,
            })
          : await ses.fetch(url, {
              method,
              headers,
              body: ["GET", "HEAD"].includes(method) ? undefined : body,
              signal,
              credentials: "include",
              redirect: "follow",
            });
        const length = Number(response.headers.get("content-length"));
        if (length > 64 * 1024 * 1024) throw new Error("源响应超过 64 MiB");
        const reader = response.body?.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        if (reader) {
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              total += value.byteLength;
              if (total > 64 * 1024 * 1024) {
                await reader.cancel();
                throw new Error("源响应超过 64 MiB");
              }
              chunks.push(value);
            }
          } finally {
            reader.releaseLock();
          }
        }
        const contentBytes = Uint8Array.from(Buffer.concat(chunks));
        const data = contentBytes.slice().buffer;
        const responseHeaders = Object.fromEntries(response.headers);
        const jsonResponse = /\bjson\b/i.test(
          response.headers.get("content-type") || "",
        );
        let wellFormedJson = true;
        if (jsonResponse && contentBytes.byteLength > 0) {
          try {
            JSON.parse(new TextDecoder().decode(contentBytes));
          } catch {
            wellFormedJson = false;
          }
        }
        if (
          cacheable &&
          response.status === 200 &&
          wellFormedJson &&
          contentBytes.byteLength > 0 &&
          contentBytes.byteLength < 1024 * 1024
        ) {
          const cacheEntry = {
            sourceId: source.id,
            time: Date.now(),
            headers: responseHeaders,
            body: contentBytes.slice(),
            status: response.status,
          };
          const old = this.sourceResponseCache.get(cacheKey);
          if (old) this.sourceResponseCacheBytes -= old.body.byteLength;
          this.sourceResponseCache.delete(cacheKey);
          this.sourceResponseCache.set(cacheKey, cacheEntry);
          this.sourceResponseCacheBytes += cacheEntry.body.byteLength;
          while (
            this.sourceResponseCacheBytes > 10 * 1024 * 1024 &&
            this.sourceResponseCache.size
          ) {
            const [oldestKey, oldest] = this.sourceResponseCache
              .entries()
              .next().value!;
            this.sourceResponseCache.delete(oldestKey);
            this.sourceResponseCacheBytes -= oldest.body.byteLength;
          }
        }
        return {
          status: response.status,
          headers: responseHeaders,
          body: m.bytes ? data : new TextDecoder().decode(data),
          cookies: await ses.cookies.get({}),
        };
      }
      case "cookie": {
        const url = httpURL(m.url);
        if (m.function === "set")
          for (const cookie of m.cookies || []) {
            const requested = new URL(url);
            const domain = String(cookie.domain || "")
              .replace(/^\./, "")
              .toLowerCase();
            const requestedHost = requested.hostname.toLowerCase();
            const cookieUrl =
              domain &&
              requestedHost !== domain &&
              !requestedHost.endsWith(`.${domain}`)
                ? `${requested.protocol}//${domain}${requested.port ? `:${requested.port}` : ""}${cookie.path || "/"}`
                : url;
            await ses.cookies.set({
              url: cookieUrl,
              name: String(cookie.name),
              value: String(cookie.value),
              ...(cookie.domain ? { domain: cookie.domain } : {}),
              path: cookie.path || "/",
              ...(cookie.secure ? { secure: true } : {}),
              ...(cookie.httpOnly ? { httpOnly: true } : {}),
              ...(Number.isFinite(Number(cookie.expirationDate))
                ? { expirationDate: Number(cookie.expirationDate) }
                : {}),
              ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
            });
          }
        if (m.function === "delete")
          for (const cookie of await ses.cookies.get({ url }))
            await ses.cookies.remove(url, cookie.name);
        return ses.cookies.get({});
      }
      case "setClipboard":
        clipboard.writeText(String(m.text));
        return null;
      case "persist":
        source.state = m.state;
        this.deps.save(source);
        return null;
      case "getClipboard":
        return clipboard.readText();
      case "UI": {
        if (this.deps.isBackgroundSource(source.id)) return null;
        const loadingKey = `${source.id}:${m.id}`;
        if (m.function === "cancelLoading") {
          const id = this.loadingUI.get(loadingKey);
          if (id) {
            const pending = this.ui.get(id);
            if (pending) {
              clearTimeout(pending.timer);
              pending.resolve(false);
              this.ui.delete(id);
            }
            this.loadingUI.delete(loadingKey);
            this.deps.getWindow()?.webContents.send("comic:ui", {
              id,
              sourceId: source.id,
              kind: "dismiss",
            });
          }
          return null;
        }
        if (m.function === "launchUrl") {
          await shell.openExternal(httpURL(m.url));
          return null;
        }
        if (m.function === "showMessage") {
          this.deps.getWindow()?.webContents.send("comic:ui", {
            id: randomUUID(),
            sourceId: source.id,
            kind: "message",
            message: String(m.message),
          });
          return null;
        }
        return new Promise((resolve) => {
          const id = randomUUID();
          const timer = setTimeout(() => {
            this.ui.delete(id);
            this.deps.getWindow()?.webContents.send("comic:ui", {
              id,
              sourceId: source.id,
              kind: "dismiss",
            });
            resolve(null);
          }, 120000);
          this.ui.set(id, {
            sourceId: source.id,
            token: source.token!,
            resolve,
            timer,
          });
          if (m.function === "showLoading") this.loadingUI.set(loadingKey, id);
          let image: string | undefined;
          if (m.image instanceof ArrayBuffer)
            image = `data:image/png;base64,${Buffer.from(m.image).toString("base64")}`;
          else if (typeof m.image === "string")
            image = this.deps.assetURL({
              sourceId: source.id,
              comicId: "_ui",
              chapterId: null,
              index: 0,
              thumbnail: true,
              url: m.image,
            });
          this.deps.getWindow()?.webContents.send("comic:ui", {
            id,
            sourceId: source.id,
            kind: m.function,
            cancelable: !!m.onCancel,
            title: m.title,
            content: m.content,
            options: m.options,
            actions: m.actions?.map((a: any) => ({
              text: a.text,
              style: a.style,
            })),
            image,
          });
        });
      }
      default:
        throw new Error(`未知宿主调用 ${m.method}`);
    }
  }

  login = async (id: string, kind: string, values: string[]) => {
    const s = await this.deps.ready(id, false);
    const token = s.token;
    if (kind !== "webview" && !this.deps.initialized.has(token!)) {
      try {
        await this.deps.ready(id, true);
      } catch {}
    }
    if (!Array.isArray(values) || values.some((v) => typeof v !== "string"))
      throw new Error("无效登录参数");
    if (kind === "password") {
      const result = await this.deps.rpc(
        s,
        "call",
        "account.login",
        values.slice(0, 2),
      );
      if (result == null || result === false) throw new Error("登录失败");
    } else if (kind === "cookies") {
      const valid = await this.deps.rpc(
        s,
        "call",
        "account.loginWithCookies.validate",
        [values],
      );
      if (!valid) {
        const cookies = await this.sourceSession(s).cookies.get({
          url: "https://exhentai.org",
        });
        const installedMemberId = cookies.some(
          (cookie) => cookie.name === "ipb_member_id" && cookie.value,
        );
        const installedPassHash = cookies.some(
          (cookie) => cookie.name === "ipb_pass_hash" && cookie.value,
        );
        if (
          !values[0]?.trim() ||
          !values[1]?.trim() ||
          !installedMemberId ||
          !installedPassHash
        )
          throw new Error("Cookie 验证失败，Cookie 未成功写入 ExHentai 会话");
      }
    } else if (kind === "webview") await this.webLogin(s);
    else throw new Error("不支持的登录方式");
    if (s.token !== token || !s.enabled || this.deps.sourcesMap.get(id) !== s)
      throw new Error("源实例已失效");
    s.state.logged = true;
    s.imageEpoch = randomUUID();
    await this.deps.rpc(s, "state", {
      logged: true,
      cookies: await this.sourceSession(s).cookies.get({}),
    });
    this.deps.save(s);
    this.deps.onChanged();
  };

  private async webLogin(s: Source) {
    const token = s.token!;
    const config = await this.deps.rpc(
      s,
      "evaluate",
      "({url:__source.account.loginWithWebview.url})",
    );
    await this.sourceSessionSetup.get(this.sourceSession(s));
    await new Promise<void>((resolve, reject) => {
      const win = new BrowserWindow({
        width: 1000,
        height: 760,
        parent: this.deps.getWindow() || undefined,
        title: `${s.meta.name} · 登录`,
        webPreferences: {
          partition: `persist:comic-${s.id}`,
          sandbox: true,
          nodeIntegration: false,
          contextIsolation: true,
        },
      });
      this.webLogins.set(win, { sourceId: s.id, token });
      let finished = false;
      let checking = false;
      win.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https?:/.test(url)) void win.loadURL(url);
        return { action: "deny" };
      });
      win.webContents.on("will-navigate", (event, url) => {
        if (!/^https?:/.test(url)) event.preventDefault();
      });
      const check = async () => {
        if (finished || checking || win.isDestroyed()) return;
        checking = true;
        try {
          if (
            s.token !== token ||
            !s.enabled ||
            this.deps.sourcesMap.get(s.id) !== s
          )
            throw new Error("源实例已失效");
          const valid = await this.deps.rpc(
            s,
            "call",
            "account.loginWithWebview.checkStatus",
            [win.webContents.getURL(), win.webContents.getTitle()],
          );
          if (!valid || finished) return;
          const storage = await win.webContents.executeJavaScript(
            "JSON.stringify(Object.fromEntries(Object.entries(localStorage)))",
          );
          if (s.token !== token || finished) throw new Error("源实例已失效");
          s.state.data._localStorage = JSON.parse(storage);
          s.state.cookies = await this.sourceSession(s).cookies.get({});
          await this.deps.rpc(s, "state", {
            data: s.state.data,
            cookies: s.state.cookies,
          });
          if (
            await this.deps.rpc(
              s,
              "has",
              "account.loginWithWebview.onLoginSuccess",
            )
          )
            await this.deps.rpc(
              s,
              "call",
              "account.loginWithWebview.onLoginSuccess",
            );
          s.state.cookies = await this.sourceSession(s).cookies.get({});
          await this.deps.rpc(s, "state", { cookies: s.state.cookies });
          finished = true;
          resolve();
          win.close();
        } catch (error) {
          if (!finished) {
            finished = true;
            reject(error);
            win.close();
          }
        } finally {
          checking = false;
        }
      };
      win.webContents.on("did-finish-load", () => {
        void check();
      });
      win.webContents.on("page-title-updated", () => {
        void check();
      });
      win.webContents.on("did-navigate-in-page", () => {
        void check();
      });
      const poll = setInterval(() => {
        void check();
      }, 500);
      win.on("close", () => {
        if (!finished) {
          finished = true;
          reject(new Error("已取消登录"));
        }
      });
      win.on("closed", () => {
        clearInterval(poll);
        this.webLogins.delete(win);
        if (!finished) {
          finished = true;
          reject(new Error("已取消登录"));
        }
      });
      void win.loadURL(httpURL(config.url)).catch((error) => {
        if (!finished) {
          finished = true;
          reject(error);
          if (!win.isDestroyed()) win.close();
        }
      });
    });
  }

  logout = async (id: string) => {
    const s = await this.deps.ready(id, false);
    if (await this.deps.rpc(s, "has", "account.logout"))
      await this.deps.rpc(s, "call", "account.logout");
    s.state.logged = false;
    s.imageEpoch = randomUUID();
    await this.sourceSession(s).clearStorageData();
    await this.deps.rpc(s, "state", { logged: false, cookies: [] });
    this.deps.save(s);
    this.deps.onChanged();
  };

  respondUI = async (id: string, value: unknown) => {
    const request = this.ui.get(id);
    if (!request) return;
    if (this.deps.sourcesMap.get(request.sourceId)?.token !== request.token)
      throw new Error("源交互已过期");
    this.ui.delete(id);
    clearTimeout(request.timer);
    request.resolve(value);
  };

  close() {
    for (const request of this.ui.values()) {
      clearTimeout(request.timer);
      request.resolve(null);
    }
    for (const win of this.webLogins.keys()) win.destroy();
  }
}
