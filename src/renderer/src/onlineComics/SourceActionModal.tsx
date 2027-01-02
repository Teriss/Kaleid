import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Check, Circle, FileUp, LoaderCircle, RefreshCw, X } from "lucide-react";
import type {
  ComicRepositoryEntry,
  ComicSourceInfo,
  ComicUIRequest,
} from "../../../shared/onlineComics";
import { formatOnlineComicError as formatComicError } from "../../../shared/onlineComicErrors";
import { IconButton, Modal } from "../components";
import { queryKeys } from "../query";
import { report, useApp } from "../store";
import { useComicRepositoriesQuery } from "./queries";
import { api } from "./shared";

export function ComicSourceDialogs({ pageKey }: { pageKey: string }) {
  const [requests, setRequests] = useState<ComicUIRequest[]>([]);
  const [value, setValue] = useState("");
  const requestsRef = useRef(requests);
  requestsRef.current = requests;
  const pageKeyRef = useRef(pageKey);
  useEffect(() => {
    if (pageKeyRef.current === pageKey) return;
    pageKeyRef.current = pageKey;
    const pending = requestsRef.current;
    requestsRef.current = [];
    setRequests([]);
    for (const request of pending)
      void api()
        .respondUI(request.id, request.kind === "showLoading" ? true : null)
        .catch(report);
  }, [pageKey]);
  useEffect(
    () => () => {
      for (const request of requestsRef.current)
        void api()
          .respondUI(request.id, request.kind === "showLoading" ? true : null)
          .catch(report);
    },
    [],
  );
  useEffect(
    () =>
      api().onUI((request) => {
        if (request.kind === "dismiss")
          setRequests((list) => list.filter((item) => item.id !== request.id));
        else if (request.kind === "message")
          useApp.getState().notify(request.message || "漫画源消息");
        else setRequests((list) => [...list, request]);
      }),
    [],
  );
  const request = pageKeyRef.current === pageKey ? requests[0] : undefined;
  useEffect(() => setValue(""), [request?.id]);
  if (!request) return null;
  const activeRequest = request;
  function respond(result: unknown) {
    void api().respondUI(activeRequest.id, result).catch(report);
    setRequests((list) => list.slice(1));
  }
  return (
    <Modal
      key={activeRequest.id}
      title={activeRequest.title || "漫画源"}
      dismissible={
        activeRequest.kind !== "showLoading" ||
        activeRequest.cancelable === true
      }
      close={() => {
        if (activeRequest.kind !== "showLoading" || activeRequest.cancelable)
          respond(activeRequest.kind === "showLoading" ? true : null);
      }}
      className="comic-source-dialog"
    >
      {activeRequest.kind === "showLoading" && (
        <div className="online-loading">
          <LoaderCircle className="spin" />
          处理中…
          {activeRequest.cancelable && (
            <button className="button" onClick={() => respond(true)}>
              取消
            </button>
          )}
        </div>
      )}
      {activeRequest.content && (
        <p className="online-prewrap">{activeRequest.content}</p>
      )}
      {activeRequest.image && (
        <img
          className="online-captcha"
          src={activeRequest.image}
          alt="登录验证图片"
        />
      )}
      {activeRequest.kind === "showInputDialog" && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            respond(value);
          }}
        >
          <input
            aria-label="漫画源输入"
            autoFocus
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
          <footer>
            <button type="submit" className="button primary">
              确定
            </button>
          </footer>
        </form>
      )}
      {activeRequest.kind === "showSelectDialog" &&
        activeRequest.options?.map((o, i) => (
          <button className="button" key={i} onClick={() => respond(i)}>
            {o}
          </button>
        ))}
      {activeRequest.kind === "showDialog" && (
        <footer>
          {activeRequest.actions?.map((action, index) => (
            <button
              key={index}
              className={`button ${action.style === "filled" ? "primary" : "secondary"}`}
              onClick={() => respond(index)}
            >
              {action.text}
            </button>
          ))}
          {!activeRequest.actions?.length && (
            <button className="button" onClick={() => respond(null)}>
              关闭
            </button>
          )}
        </footer>
      )}
    </Modal>
  );
}

const EMPTY_COMIC_REPOSITORIES: string[] = [];

export function SourceImportDialog({
  sources,
  close,
  refresh,
}: {
  sources: ComicSourceInfo[];
  close(): void;
  refresh(): Promise<void>;
}) {
  const queryClient = useQueryClient();
  const { data: repositories = EMPTY_COMIC_REPOSITORIES } =
    useComicRepositoriesQuery(true);
  const [address, setAddress] = useState("");
  const [entries, setEntries] = useState<ComicRepositoryEntry[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [status, setStatus] = useState<
    Record<
      string,
      { state: "installing" | "failed" | "imported"; error?: string }
    >
  >({});
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const installedEntry = (entry: ComicRepositoryEntry) =>
    sources.find(
      (source) =>
        source.url === entry.url || (entry.key && source.key === entry.key),
    );
  const toggleAll = (checked: boolean) => {
    setSelected((old) => {
      const next = new Set(old);
      for (const entry of entries) {
        if (installedEntry(entry)) next.delete(entry.url);
        else if (checked) next.add(entry.url);
        else next.delete(entry.url);
      }
      return next;
    });
  };
  const loadAddress = async (value = address) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await api().openAddress(value.trim());
      if (result.kind === "repository") {
        setEntries(result.entries);
        setSelected(
          new Set(
            result.entries
              .filter((entry) => !installedEntry(entry))
              .map((entry) => entry.url),
          ),
        );
        setStatus({});
        setNotice(
          `已读取仓库，共 ${result.entries.length} 个源；未导入的源已默认勾选。`,
        );
      } else {
        setEntries([]);
        setSelected(new Set());
        setNotice(`已导入漫画源：${result.source.name}`);
        await refresh();
      }
      void queryClient.invalidateQueries({
        queryKey: queryKeys.onlineComics.repositories(),
      });
    } catch (reason) {
      setError(formatComicError(reason));
    } finally {
      setBusy(false);
    }
  };
  const installOne = async (entry: ComicRepositoryEntry) => {
    setStatus((old) => ({ ...old, [entry.url]: { state: "installing" } }));
    setError("");
    try {
      await api().install(entry.url);
      setStatus((old) => ({ ...old, [entry.url]: { state: "imported" } }));
      setSelected((old) => {
        const next = new Set(old);
        next.delete(entry.url);
        return next;
      });
      await refresh();
    } catch (reason) {
      setStatus((old) => ({
        ...old,
        [entry.url]: { state: "failed", error: formatComicError(reason) },
      }));
    }
  };
  const installSelected = async () => {
    const pending = entries.filter(
      (entry) => selected.has(entry.url) && !installedEntry(entry),
    );
    if (!pending.length || busy) return;
    setBusy(true);
    for (const entry of pending) await installOne(entry);
    await refresh();
    setBusy(false);
  };
  const importFile = async () => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const source = await api().importFile();
      if (source) {
        setNotice(`已导入漫画源：${source.name}`);
        await refresh();
      }
    } catch (reason) {
      setError(formatComicError(reason));
    } finally {
      setBusy(false);
    }
  };
  const visibleEntries = entries.filter((entry) =>
    `${entry.name} ${entry.description || ""}`
      .toLowerCase()
      .includes(filter.toLowerCase()),
  );

  return (
    <Modal
      title="添加漫画源"
      subtitle="导入 Venera 兼容源。仓库中未安装的源会默认勾选，可批量导入。"
      close={close}
      className="comic-source-import-modal"
    >
      <form
        className="comic-import-address"
        onSubmit={(event) => {
          event.preventDefault();
          void loadAddress();
        }}
      >
        <label htmlFor="comic-source-address">仓库地址或单个脚本链接</label>
        <div className="online-row">
          <input
            id="comic-source-address"
            aria-label="漫画源仓库或脚本地址"
            value={address}
            onChange={(event) => setAddress(event.target.value)}
          />
          <button
            className="button primary"
            type="submit"
            disabled={busy || !address.trim()}
          >
            {busy ? (
              <LoaderCircle size={15} className="spin" />
            ) : (
              <RefreshCw size={15} />
            )}
            {busy ? "读取中…" : "读取／导入"}
          </button>
          <button
            className="button secondary"
            type="button"
            disabled={busy}
            onClick={() => void importFile()}
          >
            <FileUp size={15} /> 导入文件
          </button>
        </div>
      </form>
      {repositories.length > 0 && (
        <div className="comic-import-repositories" aria-label="已保存的仓库">
          {repositories.map((url) => (
            <span key={url}>
              <button
                className="text-button"
                title={url}
                onClick={() => {
                  setAddress(url);
                  void loadAddress(url);
                }}
              >
                {url}
              </button>
              <IconButton
                label={`移除仓库 ${url}`}
                onClick={() =>
                  void api()
                    .removeRepository(url)
                    .then(() =>
                      queryClient.invalidateQueries({
                        queryKey: queryKeys.onlineComics.repositories(),
                      }),
                    )
                    .catch((reason) => setError(formatComicError(reason)))
                }
              >
                <X size={14} />
              </IconButton>
            </span>
          ))}
        </div>
      )}
      {entries.length > 0 && (
        <>
          <div className="comic-import-toolbar">
            <div className="comic-import-status-legend" aria-label="源状态说明">
              <span>
                <Check size={14} /> 已导入
              </span>
              <span>
                <Circle size={14} /> 已勾选
              </span>
              <span>
                <Circle size={14} /> 未勾选
              </span>
            </div>
            <input
              aria-label="筛选漫画源"
              placeholder="筛选漫画源"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
          </div>
          <div className="comic-import-select-actions">
            <button className="text-button" onClick={() => toggleAll(true)}>
              全选未导入
            </button>
            <button className="text-button" onClick={() => toggleAll(false)}>
              取消选择
            </button>
            <span className="spacer" />
            <span>{selected.size} 个待导入</span>
            <button
              className="button primary"
              disabled={busy || selected.size === 0}
              onClick={() => void installSelected()}
            >
              {busy ? "正在批量导入…" : `批量导入 (${selected.size})`}
            </button>
          </div>
          <div className="comic-import-list">
            {visibleEntries.map((entry) => {
              const installed = installedEntry(entry);
              const itemStatus = status[entry.url];
              const checked = selected.has(entry.url);
              return (
                <article
                  className={`comic-import-item ${installed || itemStatus?.state === "imported" ? "is-imported" : checked ? "is-checked" : ""}`}
                  key={entry.url}
                >
                  <button
                    type="button"
                    className="comic-import-toggle"
                    disabled={
                      !!installed || itemStatus?.state === "installing" || busy
                    }
                    aria-pressed={!!installed || checked}
                    aria-label={`${entry.name}，${installed ? "已导入" : checked ? "已勾选" : "未勾选"}`}
                    onClick={() =>
                      setSelected((old) => {
                        const next = new Set(old);
                        checked ? next.delete(entry.url) : next.add(entry.url);
                        return next;
                      })
                    }
                  >
                    {installed || itemStatus?.state === "imported" ? (
                      <Check size={19} />
                    ) : checked ? (
                      <Check size={19} />
                    ) : (
                      <Circle size={19} />
                    )}
                  </button>
                  <div className="comic-import-item-info">
                    <strong>{entry.name}</strong>
                    <span>
                      {entry.version ? `v${entry.version}` : "Venera 兼容源"}
                      {entry.description ? ` · ${entry.description}` : ""}
                    </span>
                    {itemStatus?.state === "failed" && (
                      <small role="alert">{itemStatus.error}</small>
                    )}
                  </div>
                  <span
                    className={`comic-import-state ${itemStatus?.state || ""}`}
                  >
                    {installed || itemStatus?.state === "imported"
                      ? "已导入"
                      : itemStatus?.state === "installing"
                        ? "导入中…"
                        : itemStatus?.state === "failed"
                          ? "导入失败"
                          : checked
                            ? "已勾选"
                            : "未勾选"}
                  </span>
                  {itemStatus?.state === "failed" && (
                    <button
                      className="text-button"
                      disabled={busy}
                      onClick={() => void installOne(entry)}
                    >
                      重试
                    </button>
                  )}
                </article>
              );
            })}
          </div>
        </>
      )}
      {notice && (
        <p className="comic-import-notice" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="online-error" role="alert">
          {error}
        </p>
      )}
    </Modal>
  );
}

export function SourceAccount({
  source,
  close,
  refresh,
}: {
  source: ComicSourceInfo;
  close(): void;
  refresh(): Promise<void>;
}) {
  const [kind, setKind] = useState(source.capabilities.login[0] || "password");
  const [values, setValues] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <Modal title={`${source.name} · 账号`} close={close}>
      <div className="online-row">
        {source.capabilities.login.map((k) => (
          <button
            className={`button ${kind === k ? "primary" : "secondary"}`}
            key={k}
            onClick={() => {
              setKind(k);
              setValues([]);
            }}
          >
            {
              (
                {
                  password: "账号密码",
                  cookies: "Cookie",
                  webview: "网页登录",
                } as any
              )[k]
            }
          </button>
        ))}
      </div>
      <form
        className="online-settings"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError("");
          try {
            if (source.logged) await api().logout(source.id);
            else await api().login(source.id, kind, values);
            await refresh();
            close();
          } catch (err) {
            setError(String(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        {!source.logged &&
          kind !== "webview" &&
          (kind === "cookies"
            ? source.cookieFields || []
            : ["账号", "密码"]
          ).map((label, index) => (
            <label key={label}>
              {label}
              <input
                autoComplete="off"
                type={kind === "password" && index === 1 ? "password" : "text"}
                value={values[index] || ""}
                onChange={(e) => {
                  const next = [...values];
                  next[index] = e.target.value;
                  setValues(next);
                }}
              />
            </label>
          ))}
        {error && (
          <p role="alert" className="online-error">
            {error}
          </p>
        )}
        <footer>
          <button className="button primary" disabled={busy}>
            {busy
              ? "处理中…"
              : source.logged
                ? "退出登录"
                : kind === "webview"
                  ? "打开登录窗口"
                  : "登录"}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
