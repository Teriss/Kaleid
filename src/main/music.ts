import musicRoutes from "../shared/musicRoutes.json";
import {
  app,
  BrowserWindow,
  protocol,
  safeStorage,
  session,
} from "electron";
import {
  IPC_CHANNELS,
  MUSIC_IPC_CONTRACTS,
  musicCommandArgsSchema,
  musicPublishArgsSchema,
} from "../shared/ipc";
import {
  mainWindowSenderVerifier,
  registerIpcDispatch,
  registerIpcEvent,
} from "./ipcRouter";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { randomUUID, createHash, randomBytes } from "node:crypto";
import type { MediaItem } from "../shared/types";
import type { MusicWindowState } from "../shared/music";
import { EMPTY_MUSIC_WINDOW_STATE } from "../shared/music";
import { getOrOpenUnifiedDatabase, type UnifiedDatabase } from "./db";
import { MusicStore } from "./musicStore";
import { installMusicMiniWindow } from "./musicMiniWindow";
import { NETWORK_PROXY_KEYS } from "../shared/networkProxy";
import type { NetworkProxyManager } from "./networkProxy";

// electron-vite may inject its own ESM `require` shim into this bundle.
// Keep our loader distinct so packaging cannot introduce a duplicate declaration.
const loadCommonJS = createRequire(import.meta.url);
const PROVIDERS = new Set(["netease", "qq", "ytm"]);
/** Upstream factories are loaded individually. Its application main process is never started. */
export function installMusic(
  getMain: () => BrowserWindow | null,
  localCall: (method: string, ...args: any[]) => Promise<any>,
  getTheme: () => "dark" | "light" = () => "dark",
  networkProxy: NetworkProxyManager,
  unifiedDb?: UnifiedDatabase,
) {
  const projectRoot = fs.existsSync(path.join(app.getAppPath(), "vendor"))
    ? app.getAppPath()
    : path.resolve(import.meta.dirname, "../..");
  const root = path.join(projectRoot, "vendor/folia/electron");
  const userData = app.getPath("userData");
  const directory = path.join(userData, "music");
  fs.mkdirSync(directory, { recursive: true });
  const musicStore = new MusicStore(
    unifiedDb ?? getOrOpenUnifiedDatabase(userData),
  );
  const store = musicStore.asKvStore();
  const initialSession = store.get("session");
  if (initialSession && initialSession.position !== 0)
    store.set("session", { ...initialSession, position: 0 });
  function secret(key: string, value?: string) {
    if (!safeStorage.isEncryptionAvailable())
      throw new Error("系统凭据加密服务不可用");
    if (value !== undefined) {
      store.set(key, safeStorage.encryptString(value).toString("base64"));
      return value;
    }
    const stored = store.get(key);
    return stored
      ? safeStorage.decryptString(Buffer.from(stored, "base64"))
      : "";
  }
  function readSecretSafe(key: string) {
    try {
      return secret(key);
    } catch {
      return "";
    }
  }
  let neteaseAnonymousCookie = "";
  const isNeteaseAnonymousCookie = (cookie: string) =>
    /\bMUSIC_A=/.test(cookie) && !/\bMUSIC_U=/.test(cookie);
  function readNeteaseUserCookie() {
    const cookie = readSecretSafe("netease-cookie");
    if (!cookie) return "";
    if (isNeteaseAnonymousCookie(cookie)) {
      // Recover from earlier versions where /register/anonimous overwrote the user cookie slot.
      neteaseAnonymousCookie = cookie;
      store.delete("netease-cookie");
      return "";
    }
    return cookie;
  }
  const load = (name: string) => loadCommonJS(path.join(root, name));
  let upgradeJob: Promise<void> | undefined;
  const upgrade = () =>
    (upgradeJob ??= (async () => {
      if (store.get("migrationVersion") === 1) return;
      const backup = await localCall("backupMusicDatabase");
      const [session, playlists] = await Promise.all([
        localCall("musicSession"),
        localCall("musicPlaylists"),
      ]);
      if (!store.get("session") && session) store.set("session", session);
      if (!musicStore.hasPlaylistsInitialized()) {
        musicStore.replacePlaylists(playlists);
      }
      if (musicStore.listPlaylists().length !== playlists.length)
        throw new Error("歌单迁移核对失败");
      store.set("migrationBackup", backup);
      store.set("migrationVersion", 1);
    })().catch((error) => {
      upgradeJob = undefined;
      throw error;
    }));
  const modelDirectory = path.join(directory, "models");
  const manifest = loadCommonJS(
    path.join(projectRoot, "vendor/folia/shared/modelManifest.json"),
  );
  const modelJobs = new Map<string, Promise<void>>();
  const verifiedModels = new Map<string, string>();
  async function modelInstalled(model: any) {
    const file = path.join(modelDirectory, model.file);
    if (!fs.existsSync(file)) return false;
    const stat = await fs.promises.stat(file);
    if (stat.size !== model.bytes) return false;
    const signature = `${stat.size}:${stat.mtimeMs}`;
    if (verifiedModels.get(file) === signature) return true;
    const hash = createHash("sha256");
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    if (hash.digest("hex") !== model.sha256) return false;
    verifiedModels.set(file, signature);
    return true;
  }
  async function downloadModel(name: string) {
    const model = manifest.models.find((m: any) => m.name === name);
    if (!model) throw new Error("无效的分析模型");
    if (modelJobs.has(name)) return modelJobs.get(name);
    const job = (async () => {
      fs.mkdirSync(modelDirectory, { recursive: true });
      const file = path.join(modelDirectory, model.file);
      const temp = file + ".download";
      let lastError: unknown;
      for (const mirror of manifest.mirrors) {
        try {
          const response = await networkProxy.fetch(
            NETWORK_PROXY_KEYS.models,
            mirror.replace("{file}", model.file),
            {
              signal: AbortSignal.timeout(600000),
            },
          );
          if (!response.ok || !response.body)
            throw new Error(`模型下载 HTTP ${response.status}`);
          const handle = await fs.promises.open(temp, "w");
          let size = 0;
          const hash = createHash("sha256");
          try {
            for await (const chunk of response.body as any) {
              size += chunk.length;
              if (size > model.bytes) throw new Error("模型大小不符");
              hash.update(chunk);
              await handle.write(chunk);
            }
          } finally {
            await handle.close();
          }
          if (size !== model.bytes || hash.digest("hex") !== model.sha256)
            throw new Error("模型完整性校验失败");
          await fs.promises.rename(temp, file);
          return;
        } catch (error) {
          lastError = error;
          await fs.promises.unlink(temp).catch(() => {});
        }
      }
      throw lastError;
    })().finally(() => modelJobs.delete(name));
    modelJobs.set(name, job);
    return job;
  }
  const bridges = new Map<string, any>();
  let qqJob: Promise<any> | undefined;
  async function qq() {
    if (!qqJob)
      qqJob = (async () => {
        const repo = load(
          "qq/qqAuthSessionRepository.cjs",
        ).createQqAuthSessionRepository({ store, safeStorage });
        const backend = load("qq/qqBackend.cjs").createQqBackend({
          broadcast: () => {},
          authSessionRepository: repo,
          getStateFilePath: () => path.join(directory, "qq-device.json"),
          getRequestAgents: (url: string) =>
            networkProxy.nodeAgents(NETWORK_PROXY_KEYS.music.qq, url),
        });
        await backend.start();
        if (!backend.getPort()) throw new Error("QQ 音乐服务未启动");
        bridges.set("qq-backend", backend);
        return backend;
      })().catch((error) => {
        qqJob = undefined;
        throw error;
      });
    return qqJob;
  }
  const networking = (key: string) => {
    const partitionKey = key.startsWith("music.")
      ? key.slice("music.".length)
      : key;
    const network = networkProxy.getSession(
      `yingjian-music-${partitionKey}`,
      key,
    );
    return async (input: any, init?: any) => {
      await networkProxy.ready(network);
      return network.fetch(input instanceof URL ? input.href : input, {
        ...init,
        credentials: "omit",
      });
    };
  };
  function bridge(provider: string) {
    if (!PROVIDERS.has(provider)) throw new Error("该音乐来源已停用");
    if (bridges.has(provider)) return bridges.get(provider);
    let value: any;
    if (provider === "ytm") {
      const sandbox = load("ytm/sandbox.cjs").createYtmSandbox({
        BrowserWindow,
        session,
        isAllowed: () => Boolean(getMain()),
      });
      const browserSignIn = load("ytm/browserSignIn.cjs").createBrowserSignIn({
        proxyArgs: () =>
          networkProxy.browserProxyArgs(NETWORK_PROXY_KEYS.music.ytm),
      });
      value = load("ytm/ytmApiBridge.cjs").createYtmApiBridge({
        store,
        safeStorage,
        fetch: networking(`music.${provider}`),
        evaluate: (code: string) => sandbox.evaluate(code),
        language: () => "zh-CN",
        signInFolder: () => path.join(directory, "ytm-sign-in"),
        browserSignIn,
      });
    }
    if (!value) throw new Error("不支持的音乐平台");
    bridges.set(provider, value);
    return value;
  }
  const knownUrls = new Set<string>();
  const assets = new Map<string, { url: string; key: string }>();
  const assetUrls = new Map<string, string>();
  let neteaseRoutingInstalled = false;
  function installNeteaseRouting() {
    if (neteaseRoutingInstalled) return;
    const packageJson = loadCommonJS.resolve(
      "@neteasecloudmusicapienhanced/api/package.json",
    );
    const packageRequire = createRequire(packageJson);
    const axiosModule = packageRequire("axios");
    const axios = axiosModule.default ?? axiosModule;
    const release = (config: any) => {
      const dispose = config?.__kaleidProxyDispose;
      if (typeof dispose === "function") dispose();
      if (config) delete config.__kaleidProxyDispose;
    };
    axios.interceptors.request.use(async (config: any) => {
      if (!config.url) return config;
      const target = new URL(String(config.url), config.baseURL).href;
      const agents = await networkProxy.nodeAgents(
        NETWORK_PROXY_KEYS.music.netease,
        target,
      );
      config.proxy = false;
      if (agents.httpAgent) config.httpAgent = agents.httpAgent;
      if (agents.httpsAgent) config.httpsAgent = agents.httpsAgent;
      config.__kaleidProxyDispose = agents.dispose;
      return config;
    });
    axios.interceptors.response.use(
      (response: any) => {
        release(response.config);
        return response;
      },
      (error: any) => {
        release(error.config);
        throw error;
      },
    );
    neteaseRoutingInstalled = true;
  }
  function remember(value: any, depth = 0) {
    if (depth > 20 || value == null) return;
    if (typeof value === "string" && /^https?:\/\//i.test(value)) {
      knownUrls.add(value);
      knownUrls.add(value.replace(/^http:/, "https:"));
    } else if (typeof value === "object")
      Object.values(value).forEach((v) => remember(v, depth + 1));
  }
  function resource(provider: string, url: string) {
    if (url.startsWith("data:image/")) return url;
    if (/^folia-(ytm|spotify):/.test(url)) return url;
    const parsed = new URL(url);
    const coverHosts =
      /(^|\.)(music\.126\.net|y\.gtimg\.cn|qpic\.cn|qlogo\.cn|ytimg\.com|ggpht\.com|googleusercontent\.com)$/;
    if (!knownUrls.has(url) && !coverHosts.test(parsed.hostname))
      throw new Error("音乐资源未由平台提供");
    if (
      !/^https?:$/.test(parsed.protocol) ||
      /^(localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|\[)/.test(
        parsed.hostname,
      ) ||
      parsed.username ||
      parsed.password
    )
      throw new Error("无效的音乐资源");
    const key =
      provider === "navidrome"
        ? NETWORK_PROXY_KEYS.music.navidrome
        : provider === "netease" || provider === "qq" || provider === "ytm"
          ? `music.${provider}`
          : NETWORK_PROXY_KEYS.music.matching;
    const cacheKey = `${key}\0${url}`;
    if (assetUrls.has(cacheKey)) return assetUrls.get(cacheKey)!;
    const token = randomUUID();
    assets.set(token, { url, key });
    const result = `music://asset/${token}`;
    assetUrls.set(cacheKey, result);
    return result;
  }
  function navUrl(operation: string, params: Record<string, any> = {}) {
    const config = store.get("navidrome");
    if (!config) throw new Error("请先配置 Navidrome 服务器");
    const salt = randomBytes(12).toString("hex");
    const token = createHash("md5")
      .update(secret("navidrome-password") + salt)
      .digest("hex");
    const target = new URL(`${config.url}/rest/${operation}.view`);
    for (const [key, value] of Object.entries({
      ...params,
      u: config.username,
      t: token,
      s: salt,
      v: "1.16.1",
      c: "Kaleid",
      f: "json",
    }))
      target.searchParams.set(key, String(value));
    return target.href;
  }
  function navAsset(operation: string, params: Record<string, any>) {
    const token = randomUUID();
    assets.set(token, {
      url: navUrl(operation, params),
      key: NETWORK_PROXY_KEYS.music.navidrome,
    });
    return `music://asset/${token}`;
  }
  protocol.handle("music", async (request) => {
    const asset = assets.get(new URL(request.url).pathname.slice(1));
    if (!asset) return new Response(null, { status: 404 });
    try {
      const headers: Record<string, string> = {};
      if (request.headers.has("range"))
        headers.Range = request.headers.get("range")!;
      const response = await networking(asset.key)(asset.url, {
        headers,
        signal: AbortSignal.timeout(60000),
      });
      const responseHeaders = new Headers(response.headers);
      responseHeaders.set("Access-Control-Allow-Origin", "*");
      return new Response(response.body, {
        status: response.status,
        headers: responseHeaders,
      });
    } catch {
      return new Response(null, { status: 502 });
    }
  });
  for (const provider of ["ytm"])
    protocol.handle(`folia-${provider}`, (request) =>
      bridge(provider).handleAudioRequest(request),
    );
  let current: MusicWindowState = { ...EMPTY_MUSIC_WINDOW_STATE };
  const mini = installMusicMiniWindow({
    getMain,
    projectRoot,
    read: (key) => store.get(key),
    write: (key, value) => store.set(key, value),
    snapshot: () => current,
    theme: getTheme,
  });
  const trusted = (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
    auxiliary = false,
  ) => {
    if (
      event.senderFrame !== event.sender.mainFrame ||
      (event.sender !== getMain()?.webContents &&
        !(auxiliary && mini.isSender(event.sender)))
    )
      throw new Error("音乐接口访问被拒绝");
  };
  registerIpcDispatch({
    channel: IPC_CHANNELS.musicCall,
    contract: MUSIC_IPC_CONTRACTS,
    verifySender: mainWindowSenderVerifier(getMain, "音乐接口访问被拒绝"),
    beforeValidate: (_method, rawArgs) => {
      if (!Array.isArray(rawArgs) || JSON.stringify(rawArgs).length > 5_000_000)
        throw new Error("音乐请求过大");
    },
    dispatch: async (method, rawArgs) => {
      const args = rawArgs as any[];
      if (method === "upgrade") return upgrade();
      if (method === "playlists") {
        await upgrade();
        return musicStore.listPlaylists();
      }
      if (method === "savePlaylist") {
        await upgrade();
        return musicStore.savePlaylist(args[0]);
      }
      if (method === "deletePlaylist") {
        await upgrade();
        musicStore.deletePlaylist(args[0]);
        return;
      }
      if (method === "favorite" || method === "opened") {
        const item = musicStore.getRemoteItem(args[0]);
        if (!item || item.kind) throw new Error("该歌曲不可用");
        if (method === "favorite")
          musicStore.setRemoteFavorite(item.id, Boolean(args[1]));
        else musicStore.markRemoteOpened(item.id, Date.now());
        return;
      }
      if (method === "special") {
        const result = musicStore.querySpecial(
          args[0] === "favorites" ? "favorites" : "recent",
          args[1],
          args[2],
        );
        remember(result.items);
        return result;
      }
    if (method === "models")
      return Promise.all(
        manifest.models.map(async (m: any) => ({
          name: m.name,
          bytes: m.bytes,
          installed: await modelInstalled(m),
          downloading: modelJobs.has(m.name),
        })),
      );
    if (method === "downloadModel") return downloadModel(args[0]);
    if (method === "aiConfig") {
      const ai = store.get("ai");
      return {
        provider: ai?.provider ?? "openai",
        url: ai?.url ?? "https://api.openai.com/v1/chat/completions",
        model: ai?.model ?? "",
        configured: Boolean(store.get("ai-key")),
      };
    }
    if (method === "saveAI") {
      const config = args[0];
      if (
        !["openai", "gemini"].includes(config.provider) ||
        typeof config.key !== "string"
      )
        throw new Error("无效的 AI 配置");
      const url =
        config.provider === "openai"
          ? new URL(config.url)
          : new URL("https://generativelanguage.googleapis.com");
      if (
        !/^https?:$/.test(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        throw new Error("无效的 AI 服务地址");
      const existingAi = store.get("ai");
      if (
        existingAi &&
        (existingAi.provider !== config.provider ||
          new URL(existingAi.url).origin !== url.origin) &&
        !config.key
      )
        throw new Error("更换服务后需要重新输入 API Key");
      if (config.key) secret("ai-key", config.key);
      store.set("ai", {
        provider: config.provider,
        url: url.href,
        model: String(config.model ?? "").slice(0, 256),
      });
      return;
    }
    if (method === "generateTheme") {
      const config = store.get("ai");
      if (!config || !store.get("ai-key")) throw new Error("请先配置 AI 服务");
      const client = load("aiTextClient.cjs");
      const prompts = load("yingjianThemePrompt.cjs");
      const view = {
        get: (key: string) =>
          (
            ({
              AI_PROVIDER: config.provider,
              OPENAI_API_URL: config.url,
              OPENAI_API_MODEL: config.model,
              OPENAI_API_KEY: secret("ai-key"),
              GEMINI_API_KEY: secret("ai-key"),
            }) as Record<string, string>
          )[key],
      };
      const content = await client.runAiJsonCompletion({
        store: view,
        systemPrompt: prompts.buildThemeSystemPrompt(true),
        sourcePrompt: prompts.buildThemeSourcePrompt(
          String(args[0]).slice(0, 2000),
          !args[0],
          String(args[1]).slice(0, 300),
        ),
        schema: prompts.THEME_JSON_SCHEMA,
        schemaName: prompts.THEME_JSON_SCHEMA_NAME,
        geminiResponseSchema: prompts.getGeminiResponseSchema(),
        customFetch: networking(NETWORK_PROXY_KEYS.music.matching),
        maxTokens: 4096,
      });
      const dual = loadCommonJS(
        path.join(projectRoot, "vendor/folia/shared/themeSanitizer.cjs"),
      ).sanitizeDualTheme(
        JSON.parse(
          content
            .trim()
            .replace(/^```(?:json)?\s*/, "")
            .replace(/\s*```$/, ""),
        ),
      );
      return dual;
    }
    if (method === "navidromeConfig") return store.get("navidrome") ?? null;
    if (method === "saveNavidrome") {
      const config = args[0];
      const url = new URL(config.url);
      if (
        !/^https?:$/.test(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        typeof config.username !== "string" ||
        !config.username ||
        typeof config.password !== "string"
      )
        throw new Error("无效的 Navidrome 配置");
      const serverId = createHash("sha256")
        .update(url.href + config.username)
        .digest("hex")
        .slice(0, 20);
      if (config.password) secret("navidrome-password", config.password);
      store.set("navidrome", {
        url: url.href.replace(/\/$/, ""),
        username: config.username,
        serverId,
      });
      return;
    }
    if (method === "navidrome") {
      const [operation, params = {}] = args;
      if (
        ![
          "getSong",
          "ping",
          "search3",
          "getAlbumList2",
          "getAlbum",
          "getArtist",
          "getArtists",
          "getPlaylists",
          "getPlaylist",
          "getLyricsBySongId",
          "star",
          "unstar",
          "createPlaylist",
          "updatePlaylist",
          "deletePlaylist",
          "getStarred2",
          "getRandomSongs",
          "stream",
        ].includes(operation)
      )
        throw new Error("不支持的 Navidrome 操作");
      if (operation === "stream") return navAsset("stream", { id: params.id });
      const response = await networking(NETWORK_PROXY_KEYS.music.navidrome)(
        navUrl(operation, params),
        { signal: AbortSignal.timeout(30000) },
      );
      if (!response.ok) throw new Error(`Navidrome HTTP ${response.status}`);
      const body = (await response.json())["subsonic-response"];
      if (body?.status !== "ok")
        throw new Error(body?.error?.message ?? "Navidrome 请求失败");
      const decorate = (value: any, depth = 0) => {
        if (!value || depth > 12 || typeof value !== "object") return;
        if (value.coverArt)
          value.yingjianCover = navAsset("getCoverArt", {
            id: value.coverArt,
            size: 700,
          });
        Object.values(value).forEach((v) => decorate(v, depth + 1));
      };
      decorate(body);
      return body;
    }
    if (method === "proxy") {
      const [input, init = {}] = args;
      const url = new URL(input);
      if (
        !/^https?:$/.test(url.protocol) ||
        url.username ||
        url.password ||
        !/(^|\.)(qq\.com|kugou\.com|kgimg\.com|y\.gtimg\.cn|api\.amll\.dev)$/.test(
          url.hostname,
        )
      )
        throw new Error("不支持的歌词服务");
      const headers = new Headers(init.headers);
      for (const key of [
        "host",
        "connection",
        "content-length",
        "origin",
        "referer",
      ])
        headers.delete(key);
      const response = await networking(NETWORK_PROXY_KEYS.music.matching)(
        url.href,
        {
          method: init.method === "POST" ? "POST" : "GET",
          headers,
          body: init.body,
          redirect: "error",
          signal: AbortSignal.timeout(20000),
        },
      );
      const bodyText = await response.text();
      try {
        remember(JSON.parse(bodyText));
      } catch {
        /* Text lyrics. */
      }
      return {
        status: response.status,
        bodyText,
        headers: Object.fromEntries(response.headers),
      };
    }
    if (method === "http") {
      const [provider, endpoint, init = {}] = args;
      if (
        !["netease", "qq"].includes(provider) ||
        typeof endpoint !== "string" ||
        !/^\/[a-zA-Z0-9/_-]+(?:\?|$)/.test(endpoint) ||
        endpoint.includes("..")
      )
        throw new Error("无效的平台请求");
      const target = new URL(endpoint, "http://127.0.0.1");
      for (const key of [
        "cookie",
        "proxy",
        "url",
        "file",
        "filePath",
        "avatarFile",
        "baseURL",
      ])
        target.searchParams.delete(key);
      const routes = musicRoutes[provider as "netease" | "qq"];
      if (
        !routes.includes(target.pathname) &&
        !(
          provider === "qq" &&
          /^\/(getMusicPlay|getSongListDetail|getSongInfo)\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)?$/.test(
            target.pathname,
          )
        )
      )
        throw new Error("未授权的平台接口");
      let status = 200,
        body: any;
      if (provider === "netease") {
        installNeteaseRouting();
        const api = loadCommonJS("@neteasecloudmusicapienhanced/api");
        const fn = api[target.pathname.slice(1).replaceAll("/", "_")];
        if (typeof fn !== "function") throw new Error("不支持的网易云接口");
        const params = {
          ...Object.fromEntries(target.searchParams),
          ...(init.body ? JSON.parse(init.body) : {}),
        };
        for (const key of [
          "cookie",
          "proxy",
          "url",
          "file",
          "filePath",
          "avatarFile",
          "baseURL",
        ])
          delete params[key];
        const isAnonymousRegister = target.pathname === "/register/anonimous";
        const isAuthEndpoint =
          target.pathname.startsWith("/login") ||
          target.pathname === "/user/account" ||
          target.pathname === "/logout";
        const userCookie = isAnonymousRegister ? "" : readNeteaseUserCookie();
        const requestCookie = isAnonymousRegister
          ? ""
          : isAuthEndpoint
            ? userCookie
            : userCookie || neteaseAnonymousCookie;
        const answer = await fn({
          ...params,
          cookie: requestCookie,
          timeout: 25000,
        }).catch((error: any) => {
          if (error?.body) return error;
          throw new Error(
            `网易云音乐请求失败：${error instanceof Error ? error.message : String(error)}`,
          );
        });
        status = answer.status || 200;
        body = answer.body;
        if (body?.cookie) {
          if (isAnonymousRegister || isNeteaseAnonymousCookie(String(body.cookie))) {
            neteaseAnonymousCookie = String(body.cookie);
          } else {
            secret("netease-cookie", String(body.cookie));
          }
          body.cookie = "main-process-session";
        }
        if (target.pathname === "/logout") store.delete("netease-cookie");
        if (
          !userCookie &&
          requestCookie &&
          [301, 401, 403].includes(Number(body?.code))
        ) {
          neteaseAnonymousCookie = "";
        }
      } else {
        const backend = await qq();
        const cookie = readSecretSafe("qq-cookie");
        if (cookie) target.searchParams.set("cookie", cookie);
        const response = await fetch(
          `http://127.0.0.1:${backend.getPort()}${target.pathname}${target.search}`,
          {
            method: init.method === "POST" ? "POST" : "GET",
            headers: { "Content-Type": "application/json" },
            ...(init.method === "POST" ? { body: init.body } : {}),
            signal: AbortSignal.timeout(75000),
          },
        );
        status = response.status;
        body = await response.json();
        if (body?.cookie) {
          secret("qq-cookie", String(body.cookie));
          body.cookie = "main-process-session";
        }
        if (target.pathname === "/logout" || (status === 401 && cookie))
          store.delete("qq-cookie");
      }
      remember(body);
      return { status, body };
    }
    if (method === "authSessions") {
      return {
        netease: Boolean(readNeteaseUserCookie()),
        qq: Boolean(readSecretSafe("qq-cookie")),
      };
    }
    if (method === "request") {
      const [provider, operation, params = {}] = args;
      if (!PROVIDERS.has(provider)) throw new Error("无效的音乐平台");
      const result = await bridge(provider).request(operation, params);
      remember(result);
      return result;
    }
    if (method === "resource") return resource(args[0], args[1]);
    if (method === "saveCatalog") {
      musicStore.saveRemoteItems(args[0] as MediaItem[]);
      return;
    }
    if (method === "items") {
      const rows = musicStore.getRemoteItems(args[0] as string[]);
      remember(rows);
      return rows;
    }
    if (method === "session") {
      const currentSession = store.get("session");
      return currentSession
        ? { session: { ...currentSession, position: 0 }, items: [] }
        : null;
    }
    if (method === "saveSession") {
      store.set("session", { ...args[0], position: 0 });
      return;
    }
    if (method === "window") {
      if (args[0] === "mini") return mini.open();
      if (args[0] === "close-mini") return mini.close();
      throw new Error("无效的音乐窗口");
    }
    throw new Error("未知的音乐接口");
    },
  });
  registerIpcEvent({
    channel: IPC_CHANNELS.musicPublish,
    schema: musicPublishArgsSchema,
    verifySender: (event) => trusted(event),
    handler: ([state]) => {
      const patch = state as Partial<MusicWindowState>;
      current = { ...current, ...patch };
      mini.publish(patch);
    },
  });
  registerIpcEvent({
    channel: IPC_CHANNELS.musicCommand,
    schema: musicCommandArgsSchema,
    verifySender: (event) => trusted(event, true),
    handler: ([command, value]) => {
      if (command === "close") {
        mini.close();
        return;
      }
      if (command === "expand" || command === "queue") {
        const main = getMain();
        if (main?.isMinimized()) main.restore();
        main?.show();
        main?.focus();
      }
      getMain()?.webContents.send("music:command", command, value);
    },
  });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    mini.destroy();
    void bridges.get("qq-backend")?.stop();
    void bridges.get("ytm")?.shutdown();
    musicStore.close();
  };
  return {
    close,
    closeWindows() {
      mini.close();
    },
    clearRecent(id?: string) {
      return musicStore.clearRecent(id);
    },
  };
}
