import { BrowserWindow, type Session } from "electron";
import {
  HubConnectionBuilder,
  HttpClient,
  HttpResponse,
  HttpTransportType,
  LogLevel,
  type HubConnection,
  type HttpRequest,
} from "@microsoft/signalr";
import { MessagePackHubProtocol } from "@microsoft/signalr-protocol-msgpack";
import { NETWORK_PROXY_KEYS } from "../../shared/networkProxy";
import type { NovelSourceId } from "../../shared/onlineNovels";
import type { NetworkProxyManager } from "../networkProxy";
import { checkResponse, safeRemote } from "./content";
import {
  errorMessage,
  validateSourceId,
  type SavedSource,
} from "./types";

export class NovelSessionAuth {
  readonly sessions = new Map<NovelSourceId, Session>();
  private hubs = new Map<
    NovelSourceId,
    { hub: HubConnection; token: string; client: HttpClient }
  >();
  private logins = new Map<NovelSourceId, BrowserWindow>();
  private searchWindows = new Set<BrowserWindow>();

  constructor(
    private deps: {
      getWindow: () => BrowserWindow | null;
      networkProxy: NetworkProxyManager;
      sourcesById: Map<NovelSourceId, SavedSource>;
      isClosed: () => boolean;
      onChanged: () => void;
    },
  ) {}

  ensureSession(id: NovelSourceId): Session {
    let current = this.sessions.get(id);
    if (current) return current;
    current = this.deps.networkProxy.getSession(
      `persist:novel-${id}`,
      NETWORK_PROXY_KEYS.novel.source(id),
      NETWORK_PROXY_KEYS.novel.default,
    );
    current.setPermissionRequestHandler((_contents, _permission, callback) =>
      callback(false),
    );
    this.sessions.set(id, current);
    return current;
  }

  async request(
    id: NovelSourceId,
    url: string,
    init: RequestInit = {},
  ): Promise<Response> {
    if (this.deps.isClosed()) throw new Error("服务已关闭");
    validateSourceId(id, this.deps.sourcesById);
    safeRemote(url, url);
    const signal = init.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(30_000)])
      : AbortSignal.timeout(30_000);
    const headers = new Headers(init.headers);
    const sourceSession = this.ensureSession(id);
    try {
      await this.deps.networkProxy.ready(sourceSession);
      return await sourceSession.fetch(url, { ...init, headers, signal });
    } catch (error) {
      throw new Error(`[network] ${errorMessage(error)}`);
    }
  }

  async closeHub(id: NovelSourceId) {
    const connection = this.hubs.get(id);
    if (connection) {
      this.hubs.delete(id);
      await connection.hub.stop().catch(() => {});
    }
  }

  private withTimeout<T>(
    promise: Promise<T>,
    ms: number,
    reason: string,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(reason)), ms);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  async signalr(id: NovelSourceId, options: Record<string, any>) {
    if (typeof options.url !== "string" || typeof options.method !== "string")
      throw new Error("SignalR 请求参数无效");
    let connection = this.hubs.get(id);
    if (
      !connection ||
      connection.token !== String(options.accessToken || "") ||
      connection.hub.state !== "Connected"
    ) {
      if (connection) {
        this.hubs.delete(id);
        await connection.hub.stop().catch(() => {});
      }
      const sourceId = id;
      const auth = this;
      const client = new (class extends HttpClient {
        async send(request: HttpRequest) {
          const controller = new AbortController();
          if (request.abortSignal?.aborted) controller.abort();
          else if (request.abortSignal)
            request.abortSignal.onabort = () => controller.abort();
          try {
            const response = await auth.request(sourceId, request.url!, {
              method: request.method,
              headers: request.headers,
              body: request.content,
              signal: controller.signal,
            });
            const body =
              request.responseType === "arraybuffer"
                ? await response.arrayBuffer()
                : await response.text();
            return new HttpResponse(response.status, response.statusText, body);
          } finally {
            if (request.abortSignal) request.abortSignal.onabort = null;
          }
        }
      })();
      const hub = new HubConnectionBuilder()
        .withUrl(options.url, {
          accessTokenFactory: async () => String(options.accessToken || ""),
          transport: HttpTransportType.LongPolling,
          httpClient: client,
        })
        .withHubProtocol(new MessagePackHubProtocol())
        .configureLogging(LogLevel.None)
        .build();
      hub.serverTimeoutInMilliseconds = 30_000;
      try {
        await this.withTimeout(
          hub.start(),
          30_000,
          "[network] SignalR 连接超时",
        );
      } catch (error) {
        await hub.stop().catch(() => {});
        throw error;
      }
      connection = { hub, token: String(options.accessToken || ""), client };
      this.hubs.set(id, connection);
    }
    return this.withTimeout(
      connection.hub.invoke(
        options.method,
        options.params || {},
        options.invokeOptions || { UseGzip: true },
      ),
      30_000,
      "[network] 轻书架请求超时，请重试",
    );
  }

  async browser(id: NovelSourceId, options: Record<string, any>) {
    const address = safeRemote(
      String(options.url || ""),
      this.deps.sourcesById.get(id)!.meta.url,
    );
    const base = new URL(address).origin;
    const sourceSession = this.ensureSession(id);
    await this.deps.networkProxy.ready(sourceSession);
    const win = new BrowserWindow({
      show: false,
      width: 1000,
      height: 800,
      webPreferences: {
        session: sourceSession,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    this.searchWindows.add(win);
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event, url) => {
      try {
        if (new URL(url).origin !== base) event.preventDefault();
      } catch {
        event.preventDefault();
      }
    });
    const timer = setTimeout(() => {
      if (!win.isDestroyed()) win.destroy();
    }, 45_000);
    try {
      await win.loadURL(address);
      const initial = await win.webContents.executeJavaScript(
        "document.documentElement.outerHTML",
      );
      checkResponse(200, initial);
      const selectors = (
        Array.isArray(options.inputSelectors) ? options.inputSelectors : []
      ).filter((x: unknown) => typeof x === "string");
      const submitted = await win.webContents.executeJavaScript(
        `(()=>{const sels=${JSON.stringify(selectors)};let input=sels.map(s=>document.querySelector(s)).find(Boolean);if(!input)return false;const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;setter.call(input,${JSON.stringify(String(options.keyword || ""))});input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));if(input.form)input.form.requestSubmit();else{const button=document.querySelector(${JSON.stringify(String(options.submitSelector || "button[type=submit],input[type=submit]"))});if(button)button.click();else input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));}return true;})()`,
      );
      if (!submitted) throw new Error("[parse] 小说源搜索页面缺少搜索框");
      let html = "";
      const page = Math.max(1, Math.min(100, Number(options.page) || 1));
      for (let current = 1; current <= page; current++) {
        const deadline = Date.now() + 25_000;
        const previousHtml = html;
        const previousUrl =
          current > 1
            ? await win.webContents.executeJavaScript("location.href")
            : "";
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          if (win.isDestroyed())
            throw new Error("[network] 小说源浏览器搜索超时");
          html = await win.webContents.executeJavaScript(
            "document.documentElement.outerHTML",
          );
          checkResponse(200, html);
          const currentUrl =
            await win.webContents.executeJavaScript("location.href");
          if (
            current > 1 &&
            currentUrl === previousUrl &&
            html === previousHtml
          )
            continue;
          const ready = await win.webContents.executeJavaScript(
            `(()=>document.querySelector(${JSON.stringify(String(options.resultSelector || "a[href]"))})||/没有找到|未找到|暂无结果|无搜索结果/.test(document.body.innerText))()`,
          );
          if (ready) break;
        }
        if (!html || Date.now() >= deadline)
          throw new Error("[network] 小说源搜索未返回结果");
        if (current === page) return html;
        const clicked = await win.webContents.executeJavaScript(
          `(()=>{const n=document.querySelector(${JSON.stringify(String(options.nextSelector || "a[rel=next]"))});if(!n)return false;n.click();return true})()`,
        );
        if (!clicked) throw new Error("[parse] 已到搜索末页");
      }
      return html;
    } finally {
      clearTimeout(timer);
      this.searchWindows.delete(win);
      if (!win.isDestroyed()) win.destroy();
    }
  }

  async webLogin(id: NovelSourceId) {
    validateSourceId(id, this.deps.sourcesById);
    const existing = this.logins.get(id);
    if (existing && !existing.isDestroyed()) {
      existing.focus();
      return;
    }
    const def = this.deps.sourcesById.get(id)!;
    const sourceSession = this.ensureSession(id);
    await this.deps.networkProxy.ready(sourceSession);
    const win = new BrowserWindow({
      width: 1080,
      height: 800,
      parent: this.deps.getWindow() || undefined,
      title: `${def.meta.name} · 登录与验证`,
      webPreferences: {
        session: sourceSession,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    this.logins.set(id, win);
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event, url) => {
      if (new URL(url).origin !== new URL(def.meta.url).origin)
        event.preventDefault();
    });
    win.on("closed", () => {
      this.logins.delete(id);
      this.deps.onChanged();
    });
    await win.loadURL((def.meta as any).loginUrl || def.meta.url);
  }

  closeWindows() {
    for (const win of this.logins.values()) win.destroy();
    for (const win of this.searchWindows) win.destroy();
  }
}
