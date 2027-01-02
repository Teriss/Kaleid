import { NativeScriptHostClient } from "../scriptHost";

export interface RuntimeState {
  data: Record<string, any>;
  settings: Record<string, any>;
  logged: boolean;
  cookies: any[];
}
export type Host = (message: any) => Promise<any>;

/**
 * The only executable comic site code runs inside the native Rust QuickJS
 * sandbox (`kaleid-script-host`), never Node's `eval` or `vm`.
 */
export class SourceRuntime {
  private client?: NativeScriptHostClient;
  private closed = false;
  private settingDefaults: Record<string, unknown> = {};
  private settingSchema?: Record<string, any>;
  private key = "";
  private cookieChain: Promise<unknown> = Promise.resolve();
  private onExitCallback?: (error: Error) => void;
  disposalWarning?: string;
  private sourceInstanceId?: string;

  constructor(
    private initCode: string,
    readonly state: RuntimeState,
    private host: Host,
    onExit?: (error: Error) => void,
  ) {
    this.onExitCallback = onExit;
  }

  private syncStateFromHost(next?: any) {
    if (!next || typeof next !== "object") return;
    if (next.data && typeof next.data === "object") this.state.data = next.data;
    if (Array.isArray(next.cookies)) this.state.cookies = next.cookies;
    if (typeof next.logged === "boolean") this.state.logged = next.logged;
    if (next.settings && typeof next.settings === "object")
      this.state.settings = next.settings;
  }

  async open(script: string) {
    this.client = new NativeScriptHostClient({
      binaryMode: "arraybuffer",
      onHostCall: (message, expectReply) =>
        this.handleHostCall(message, expectReply),
      onPersist: (state) => {
        this.syncStateFromHost(state);
        void this.host({ method: "persist", state: this.state }).catch(
          () => {},
        );
      },
      onExit: (error) => {
        if (!this.closed) {
          this.closed = true;
          this.onExitCallback?.(error);
        }
      },
    });

    await this.client.request("init", {
      mode: "comic",
      memoryLimit: 192 * 1024 * 1024,
      maxStackSize: 1024 * 1024,
      stepTimeoutMs: 5_000,
      locale: "zh_CN",
      platform: "windows",
      initCode: this.initCode,
      state: this.state,
    });

    const preparedScript = script
      .replace(
        /\bexport\s+default\s+class\s+extends\s+ComicSource\b/g,
        "class __VeneraDefaultSource extends ComicSource",
      )
      .replace(
        /\bexport\s+default\s+(?=class\s+\w+\s+extends\s+ComicSource\b)/g,
        "",
      )
      .replace(/\bexport\s+(?=class\s+\w+\s+extends\s+ComicSource\b)/g, "")
      .replace(/\bexport\s*\{[^}]*\}\s*;?/g, "");
    const entry =
      preparedScript.match(/^\s*class\s+(\w+)\s+extends\s+ComicSource\b/m)?.[1] ||
      preparedScript.match(
        /^\s*(?:const|let|var)\s+(\w+)\s*=\s*class(?:\s+\w+)?\s+extends\s+ComicSource\b/m,
      )?.[1];
    if (!entry)
      throw new Error(
        "漫画源必须声明继承 ComicSource 的入口类；请确认链接指向兼容的原始 Venera 脚本",
      );

    await this.evaluate(
      `(() => { ${preparedScript}\n globalThis.__source = new ${entry}(); ComicSource.sources[__source.key]=__source; return true; })()`,
    );

    // The upstream ehentai source's empty-page fallback deletes every cookie
    // on exhentai.org and replaces them with the e-hentai.org cookie set. In
    // isolated per-source sessions this can discard an ExHentai-only igneous
    // cookie (and Cloudflare clearance) while trying to recover. Merge the
    // shared-domain cookies instead, and retain ExHentai-specific cookies.
    await this.evaluate(`(() => {
      if (__source.key !== 'ehentai') return;
      const normalizeEhentaiUrl = function(rawUrl, inlineSet, seek) {
        let target = String(rawUrl || this.baseUrl);
        if (target.indexOf('://') < 0) {
          const base = String(this.baseUrl || '').endsWith('/')
            ? String(this.baseUrl).slice(0, -1)
            : String(this.baseUrl || '');
          target = base + (target.startsWith('/') ? target : '/' + target);
        }
        const hashIndex = target.indexOf('#');
        const fragment = hashIndex < 0 ? '' : target.slice(hashIndex);
        const request = hashIndex < 0 ? target : target.slice(0, hashIndex);
        const host = request.split('/')[2]?.split(':')[0]?.toLowerCase();
        if (host === 'e-hentai.org' || host === 'exhentai.org') {
          const queryIndex = request.indexOf('?');
          const path = queryIndex < 0 ? request : request.slice(0, queryIndex);
          const query = queryIndex < 0 ? '' : request.slice(queryIndex + 1);
          const drop = seek
            ? (seek.kind === 'seek'
                ? new Set(['next', 'prev', 'jump', 'seek', 'inline_set'])
                : new Set(['jump', 'seek', 'inline_set']))
            : new Set(['inline_set']);
          const params = query.split('&').filter(Boolean)
            .filter((param) => !drop.has(param.split('=', 1)[0].toLowerCase()));
          if (seek && seek.kind && seek.value) {
            params.push(seek.kind + '=' + encodeURIComponent(String(seek.value)));
          }
          if (inlineSet) params.push('inline_set=' + inlineSet);
          target = path + '?' + params.join('&') + fragment;
        }
        return target;
      };
      if (typeof __source.getGalleries === 'function') {
        const getGalleries = __source.getGalleries.bind(__source);
        __source.getGalleries = async function(url, ...args) {
          const pendingSeek = this.__pendingSeek || null;
          this.__pendingSeek = null;
          const target = normalizeEhentaiUrl.call(this, url, 'dm_e', pendingSeek);
          return getGalleries(target, ...args);
        };
      }
      __source.__ehentaiWithSeek = async function(seek, methodPath, args) {
        const parts = String(methodPath || '').split('.');
        let owner = this;
        for (const key of parts.slice(0, -1)) owner = owner?.[key];
        const fn = owner?.[parts[parts.length - 1]];
        if (typeof fn !== 'function') throw new Error('源不支持 ' + methodPath);
        this.__pendingSeek = seek || null;
        try {
          return await fn.apply(owner, args || []);
        } finally {
          this.__pendingSeek = null;
        }
      };
      __source.__ehentaiExploreSeek = async function(index, next, seek) {
        const tab = this.explore?.[index];
        if (!tab || typeof tab.loadNext !== 'function')
          throw new Error('源不支持该探索栏目的跳转定位');
        this.__pendingSeek = seek || null;
        try {
          return await tab.loadNext(next ?? null);
        } finally {
          this.__pendingSeek = null;
        }
      };
      __source.__ehentaiAdvanceCursor = async function(url) {
        const target = normalizeEhentaiUrl.call(this, url, 'dm_m', null);
        let res;
        try {
          res = await Network.get(target, {});
        } catch (e) {
          if (String(e).toLowerCase().includes('redirect') && typeof this.onLoadFailed === 'function') {
            await this.onLoadFailed();
          }
          throw e;
        }
        if (res.status !== 200) throw 'Invalid status code: ' + res.status;
        if (!res.body || res.body.trim().length === 0) {
          if (typeof this.onLoadFailed === 'function') await this.onLoadFailed();
          throw 'Failed to load page';
        }
        if (res.body[0] !== '<') {
          if (res.body.includes('IP')) throw 'Your IP address has been banned';
          throw 'Failed to load page';
        }
        const anchor = /<a\\b[^>]*\\bid=["']dnext["'][^>]*>/i.exec(res.body);
        const href = anchor ? /\\bhref=["']([^"']+)["']/i.exec(anchor[0])?.[1] : null;
        return {
          comics: [],
          next: href ? href.replace(/&amp;/gi, '&').trim() || null : null,
        };
      };
      const webLogin = __source.account?.loginWithWebview;
      if (webLogin && typeof webLogin.onLoginSuccess === 'function') {
        const original = webLogin.onLoginSuccess;
        webLogin.onLoginSuccess = async function(...args) {
          await original.apply(this, args);
          const cookies = await Network.getCookies('https://forums.e-hentai.org');
          for (const cookie of cookies || []) cookie.domain = '.exhentai.org';
          await Network.setCookies('https://exhentai.org', cookies || []);
        };
      }
      if (typeof __source.onLoadFailed === 'function') {
        __source.onLoadFailed = async function() {
          const [targetCookies, sourceCookies] = await Promise.all([
            Network.getCookies('https://exhentai.org'),
            Network.getCookies('https://e-hentai.org'),
          ]);
          const merged = new Map((targetCookies || []).map(cookie => [cookie.name, cookie]));
          for (const cookie of sourceCookies || []) {
            merged.set(cookie.name, { ...cookie, domain: '.exhentai.org' });
          }
          await Network.setCookies('https://exhentai.org', Array.from(merged.values()));
          throw 'You may not have permission to access this page. Please check your network or try to login again.';
        };
      }
    })()`);

    this.sourceInstanceId = await this.evaluate(
      "__sourceRuntime.identity(__source)",
    );
    const meta = await this.inspect();
    this.key = meta.key;

    for (const [key, setting] of Object.entries(meta.settings || {}) as [
      string,
      any,
    ][]) {
      if (
        setting &&
        typeof setting === "object" &&
        Object.hasOwn(setting, "default")
      ) {
        this.settingDefaults[key] = setting.default;
      }
    }
    this.settingSchema = JSON.parse(JSON.stringify(meta.settings || {}));

    await this.client.request("set_identity", {
      key: this.key,
      instanceId: this.sourceInstanceId,
      settingDefaults: this.settingDefaults,
    });

    if (
      !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(meta.key) ||
      !meta.name ||
      !/^\d+\.\d+\.\d+/.test(meta.version)
    )
      throw new Error("漫画源名称、标识或版本无效");
    if (
      String(meta.minAppVersion || "0")
        .split(".")
        .map(Number)
        .reduce((n: number, v: number) => n * 1000 + v, 0) > 1006003
    )
      throw new Error(`漫画源需要更高兼容版本 ${meta.minAppVersion}`);
    return meta;
  }

  private ensureClient(): NativeScriptHostClient {
    if (this.closed || !this.client || this.client.isClosed) {
      throw new Error("漫画源已释放");
    }
    return this.client;
  }

  async evaluate(
    expression: string,
    expires = Date.now() + 180_000,
  ): Promise<any> {
    const client = this.ensureClient();
    const timeoutMs = Math.max(1, expires - Date.now());
    const reply = await client.request(
      "eval",
      { code: expression, timeoutMs },
      timeoutMs + 5_000,
    );
    this.syncStateFromHost(reply.state);
    return reply.result;
  }

  async call(path: string, args: any[] = []) {
    if (!/^[\w.]+$/.test(path)) throw new Error("无效源接口");
    const client = this.ensureClient();
    const reply = await client.request(
      "call",
      { path, args, timeoutMs: 180_000 },
      185_000,
    );
    this.syncStateFromHost(reply.state);
    return reply.result;
  }

  async callback(ref: any, args: any[] = []) {
    if (!ref?.$fn) throw new Error("源回调已失效");
    const client = this.ensureClient();
    const reply = await client.request(
      "callback",
      { refId: Number(ref.$fn), args, timeoutMs: 180_000 },
      185_000,
    );
    this.syncStateFromHost(reply.state);
    return reply.result;
  }

  drop(value: any) {
    const refs: number[] = [];
    const visit = (v: any) => {
      if (!v || typeof v !== "object") return;
      if (v.$fn) refs.push(Number(v.$fn));
      else if (Array.isArray(v)) v.forEach(visit);
      else Object.values(v).forEach(visit);
    };
    visit(value);
    if (!this.closed && this.client && refs.length) {
      this.client.notify("drop_refs", { ids: refs });
    }
  }

  async inspect() {
    const meta = await this.evaluate(
      `({key:__source.key,name:__source.name,version:__source.version,minAppVersion:__source.minAppVersion,url:__source.url,enableTagsTranslate:__source.comic?.enableTagsTranslate===true||__source.enableTagsTranslate===true,settings:__source.settings||{},explore:(__source.explore||[]).map(x=>({title:x.title,type:x.type})),categories:__source.category||null,searchOptions:__source.search?.optionList||[],categoryOptions:__source.categoryComics?.optionList||[],rankingOptions:__source.categoryComics?.ranking?.options||[],cookieFields:__source.account?.loginWithCookies?.fields||[], capabilities:{search:!!(__source.search?.load||__source.search?.loadNext),categories:!!__source.categoryComics,favorites:!!__source.favorites,favoriteFolders:!!__source.favorites?.multiFolder,login:[__source.account?.login?'password':null,__source.account?.loginWithWebview?'webview':null,__source.account?.loginWithCookies?'cookies':null].filter(Boolean)}})`,
    );
    if (this.settingSchema) meta.settings = this.settingSchema;
    else this.settingSchema = JSON.parse(JSON.stringify(meta.settings || {}));
    return meta;
  }

  async initialize() {
    if (!(await this.evaluate(`typeof __source.init==='function'`))) return;
    const expires = Date.now() + 180_000;
    try {
      await this.evaluate(
        `(async()=>{
          __initializationRequests=new Set();
          await __source.init();
        })()`,
        expires,
      );
      while (await this.evaluate("__initializationRequests.size", expires)) {
        await this.evaluate(
          "Promise.allSettled(Array.from(__initializationRequests)).then(()=>null)",
          expires,
        );
      }
    } finally {
      if (!this.closed && this.client && !this.client.isClosed) {
        await this.evaluate("__initializationRequests=null").catch(() => {});
      }
    }
  }

  has(path: string) {
    return this.evaluate(`typeof __source.${path}==='function'`);
  }

  async updateState(patch: Partial<RuntimeState>) {
    Object.assign(this.state, patch);
    if (!this.closed && this.client && !this.client.isClosed) {
      await this.client.request("patch_state", { state: patch });
    }
  }

  private async handleHostCall(m: any, _expectReply: boolean): Promise<any> {
    if (this.closed) throw new Error("源已失效");
    switch (m.method) {
      case "http":
        return this.requestHTTP(m);
      case "cookie": {
        this.cookieChain = this.cookieChain
          .then(() => this.host(m))
          .then((cookies) => {
            if (Array.isArray(cookies)) this.state.cookies = cookies;
            return this.state.cookies;
          });
        return this.cookieChain;
      }
      case "UI": {
        if (m.function === "showLoading") {
          void this.host(m)
            .then((cancelled) => {
              if (!this.closed && cancelled && m.onCancel?.$fn)
                return this.callback(m.onCancel);
            })
            .catch(() => {})
            .finally(() => this.drop(m));
          return m.id;
        }
        if (m.function === "cancelLoading") {
          void this.host(m).catch(() => {});
          return null;
        }
        try {
          const result = await this.host(m);
          if (
            m.function === "showDialog" &&
            Number.isInteger(result) &&
            m.actions?.[result]?.callback
          ) {
            return await this.callback(m.actions[result].callback);
          }
          if (
            m.function === "showInputDialog" &&
            result != null &&
            m.validator?.$fn
          ) {
            const error = await this.callback(m.validator, [result]);
            if (error) {
              await this.host({
                method: "UI",
                function: "showMessage",
                message: String(error),
              });
              return await this.handleHostCall(m, true);
            }
          }
          return result;
        } finally {
          this.drop(m);
        }
      }
      case "getClipboard":
      case "setClipboard":
        return this.host(m);
      default:
        throw new Error(`未实现的漫画源宿主接口：${m.method}`);
    }
  }

  requestHTTP(message: any) {
    return this.cookieChain
      .then(() => this.host({ ...message, method: "http" }))
      .then((result) => {
        if (result?.cookies) {
          this.state.cookies = result.cookies;
          if (!this.closed && this.client && !this.client.isClosed) {
            this.client.notify("patch_state", {
              state: { cookies: result.cookies },
            });
          }
        }
        return result;
      });
  }

  async modify(code: string, buffer: Buffer): Promise<Buffer> {
    const client = this.ensureClient();
    const reply = await client.request(
      "modify_image",
      { code, image: buffer },
      65_000,
    );
    if (!(reply.result instanceof ArrayBuffer)) {
      throw new Error("图片处理没有返回有效图片");
    }
    return Buffer.from(reply.result);
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.client?.dispose();
    this.client = undefined;
  }
}
