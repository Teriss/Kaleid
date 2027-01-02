import { useState, type RefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Plus, RefreshCw } from "lucide-react";
import type {
  NovelSourceId,
  NovelSourceInfo,
} from "../../../shared/onlineNovels";
import { Modal } from "../components";
import { queryKeys } from "../query";
import { act, report, useApp } from "../store";
import {
  novelDownloadDirectoryQueryKey,
  useNovelDownloadDirectoryQuery,
  useNovelRepositoriesQuery,
} from "./queries";
import { api, type NovelRepositoryEntry } from "./shared";
import { useOnlineNovelsStore } from "./store";
import styles from "./OnlineNovels.module.css";

const EMPTY_NOVEL_REPOSITORIES: string[] = [];

export default function SourceManager({
  active,
  sources,
  homeSources,
  sourceBusy,
  managerRef,
  onBack,
  onScroll,
  onUpdateSources,
  onBusyChange,
}: {
  active: boolean;
  sources: NovelSourceInfo[];
  homeSources: NovelSourceInfo[];
  sourceBusy: boolean;
  managerRef: RefObject<HTMLDivElement | null>;
  onBack(): void;
  onScroll(node: HTMLElement): void;
  onUpdateSources(ids: NovelSourceId[], enabled: boolean): Promise<void>;
  onBusyChange(busy: boolean): void;
}) {
  const queryClient = useQueryClient();
  const editingSource = useOnlineNovelsStore((s) => s.editingSource);
  const setEditingSource = useOnlineNovelsStore((s) => s.setEditingSource);
  const sourceImportOpen = useOnlineNovelsStore((s) => s.sourceImportOpen);
  const setSourceImportOpen = useOnlineNovelsStore(
    (s) => s.setSourceImportOpen,
  );
  const loginSource = useOnlineNovelsStore((s) => s.loginSource);
  const setLoginSource = useOnlineNovelsStore((s) => s.setLoginSource);
  const bumpRefresh = useOnlineNovelsStore((s) => s.bumpRefresh);

  const { data: directory = "" } = useNovelDownloadDirectoryQuery();
  const { data: sourceRepositories = EMPTY_NOVEL_REPOSITORIES } =
    useNovelRepositoriesQuery(sourceImportOpen);

  const [sourceAddress, setSourceAddress] = useState("");
  const [sourceEntries, setSourceEntries] = useState<NovelRepositoryEntry[]>(
    [],
  );
  const [sourceEntrySelection, setSourceEntrySelection] = useState<Set<string>>(
    new Set(),
  );
  const [sourceSettingsValues, setSourceSettingsValues] = useState<
    Record<string, unknown>
  >({});
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);

  const readNovelSourceAddress = async () => {
    if (!sourceAddress.trim()) return;
    onBusyChange(true);
    try {
      const result = await api().openAddress(sourceAddress.trim());
      if (result.kind === "repository") {
        setSourceEntries(result.entries);
        void queryClient.invalidateQueries({
          queryKey: queryKeys.onlineNovels.repositories(),
        });
        setSourceEntrySelection(
          new Set(
            result.entries
              .filter((entry) => !entry.installedId)
              .map((entry) => entry.url),
          ),
        );
      } else {
        setSourceEntries([]);
        setSourceAddress("");
        bumpRefresh();
        useApp.getState().notify(`已导入小说源：${result.source.name}`);
      }
    } catch (error) {
      report(error);
    } finally {
      onBusyChange(false);
    }
  };

  const installSelectedNovelSources = async () => {
    const selectedEntries = sourceEntries.filter((entry) =>
      sourceEntrySelection.has(entry.url),
    );
    if (!selectedEntries.length) return;
    onBusyChange(true);
    try {
      const results = await Promise.allSettled(
        selectedEntries.map((entry) => api().install(entry.url)),
      );
      const installed = results.filter(
        (result) => result.status === "fulfilled",
      ).length;
      const failed = results.length - installed;
      setSourceEntries([]);
      setSourceEntrySelection(new Set());
      bumpRefresh();
      useApp
        .getState()
        .notify(
          `已导入 ${installed} 个小说源${failed ? `，${failed} 个失败` : ""}`,
        );
      for (const result of results)
        if (result.status === "rejected") report(result.reason);
    } finally {
      onBusyChange(false);
    }
  };

  const editingSourceInfo = editingSource
    ? sources.find((source) => source.id === editingSource)
    : undefined;

  return (
    <>
      {active && (
        <div
          className="online-source-manager-page"
          ref={managerRef}
          onScroll={(event) => onScroll(event.currentTarget)}
        >
          <header className="online-source-manager-heading">
            <button
              className="text-button comic-detail-back"
              aria-label="返回小说"
              title="返回小说"
              onClick={onBack}
            >
              <ArrowLeft size={17} />
            </button>
            <div>
              <h1>小说源</h1>
            </div>
          </header>
          <div className="online-row">
            <button
              className="button primary"
              disabled={sourceBusy}
              onClick={() => {
                setSourceImportOpen(true);
                void queryClient.invalidateQueries({
                  queryKey: queryKeys.onlineNovels.repositories(),
                });
              }}
            >
              <Plus size={16} /> 添加小说源
            </button>
            <h3>已导入 · {sources.length}</h3>
            <span className="spacer" />
            <button
              className="text-button"
              disabled={sourceBusy}
              onClick={() =>
                void act(async () => {
                  await api().checkUpdates();
                  bumpRefresh();
                })
              }
            >
              <RefreshCw size={14} /> 检查更新
            </button>
          </div>
          <div className="online-source-list">
            {homeSources.map((source) => (
              <div className="online-source-row" key={source.id}>
                <label>
                  <input
                    type="checkbox"
                    checked={source.enabled}
                    disabled={sourceBusy}
                    onChange={(event) =>
                      void act(() =>
                        onUpdateSources([source.id], event.target.checked),
                      )
                    }
                  />
                  <span>
                    {source.name}
                    <small>
                      {source.error ||
                        `${source.version || ""}${source.version ? " · " : ""}${source.url}`}
                    </small>
                  </span>
                </label>
                <button
                  className="text-button"
                  onClick={() => {
                    setEditingSource(source.id);
                    setSourceSettingsValues({ ...source.settingValues });
                  }}
                >
                  源设置
                </button>
                {source.capabilities.login.includes("password") && (
                  <button
                    className="text-button"
                    onClick={() => {
                      setLoginSource(source.id);
                      setPassword("");
                    }}
                  >
                    {source.logged ? "账号 · 已登录" : "邮箱密码登录"}
                  </button>
                )}
                {source.capabilities.login.includes("webview") && (
                  <button
                    className="text-button"
                    onClick={() => void act(() => api().webLogin(source.id))}
                  >
                    网页登录与验证
                  </button>
                )}
                {source.logged && (
                  <button
                    className="text-button"
                    onClick={() => void act(() => api().logout(source.id))}
                  >
                    退出账号
                  </button>
                )}
                {source.update && (
                  <button
                    className="button"
                    disabled={sourceBusy}
                    onClick={() =>
                      void act(async () => {
                        await api().update(source.id);
                        bumpRefresh();
                      })
                    }
                  >
                    更新
                  </button>
                )}
                <button
                  className="text-button danger"
                  disabled={sourceBusy}
                  onClick={() => {
                    if (
                      !window.confirm(
                        `移除“${source.name}”？书架、阅读进度和已下载章节会保留。`,
                      )
                    )
                      return;
                    void act(async () => {
                      await api().uninstall(source.id);
                      bumpRefresh();
                    });
                  }}
                >
                  移除
                </button>
              </div>
            ))}
            {!sources.length && (
              <p className="muted">
                还没有导入来源；选择一个小说源 JS
                文件，或读取源仓库索引后勾选导入。
              </p>
            )}
          </div>
          <section className="online-download-directory">
            <div>
              <strong>离线下载位置</strong>
              <p className="muted">{directory}</p>
            </div>
            <div className="online-row">
              <button
                className="text-button"
                onClick={() =>
                  void act(async () => {
                    const nextDir = await api().downloadDirectory(true);
                    queryClient.setQueryData(
                      novelDownloadDirectoryQueryKey(),
                      nextDir,
                    );
                  })
                }
              >
                更改新任务的下载位置
              </button>
              <button
                className="text-button"
                onClick={() =>
                  void act(async () => {
                    await api().clearCache();
                    useApp
                      .getState()
                      .notify("已清理小说临时缓存，离线下载保留");
                  })
                }
              >
                清理小说临时缓存
              </button>
            </div>
          </section>
        </div>
      )}
      {editingSource && (
        <Modal
          title={`${editingSourceInfo?.name} · 设置`}
          close={() => setEditingSource(undefined)}
        >
          {Object.entries(editingSourceInfo?.settings || {}).map(
            ([key, schema]) => (
              <label className={styles.field} key={key}>
                {schema.title || key}
                {schema.type === "select" ? (
                  <select
                    value={String(
                      sourceSettingsValues[key] ?? schema.default ?? "",
                    )}
                    onChange={(event) =>
                      setSourceSettingsValues((values) => ({
                        ...values,
                        [key]: event.target.value,
                      }))
                    }
                  >
                    {(schema.options || []).map((option: any, index) => (
                      <option
                        key={index}
                        value={
                          typeof option === "string" ? option : option.value
                        }
                      >
                        {typeof option === "string"
                          ? option
                          : option.label || option.value}
                      </option>
                    ))}
                  </select>
                ) : schema.type === "switch" ? (
                  <input
                    type="checkbox"
                    checked={Boolean(
                      sourceSettingsValues[key] ?? schema.default,
                    )}
                    onChange={(event) =>
                      setSourceSettingsValues((values) => ({
                        ...values,
                        [key]: event.target.checked,
                      }))
                    }
                  />
                ) : (
                  <input
                    value={String(
                      sourceSettingsValues[key] ?? schema.default ?? "",
                    )}
                    onChange={(event) =>
                      setSourceSettingsValues((values) => ({
                        ...values,
                        [key]: event.target.value,
                      }))
                    }
                  />
                )}
              </label>
            ),
          )}
          {editingSourceInfo?.capabilities.login.includes("webview") && (
            <button
              className="button secondary"
              onClick={() => void act(() => api().webLogin(editingSource))}
            >
              网页登录与验证
            </button>
          )}
          <button
            className="button primary"
            disabled={sourceBusy}
            onClick={() =>
              void act(async () => {
                await api().settings(editingSource, sourceSettingsValues);
                setEditingSource(undefined);
                bumpRefresh();
              })
            }
          >
            保存源设置
          </button>
        </Modal>
      )}
      {sourceImportOpen && (
        <Modal
          title="添加小说源"
          close={() => {
            setSourceImportOpen(false);
            setSourceEntries([]);
          }}
        >
          <p className="muted">
            可导入单个小说源 JS，或选择本地集合 JSON 并读取其中引用的同目录
            JS；网络仓库 JSON 可预览后勾选安装。
          </p>
          <form
            className="novel-source-url-form"
            onSubmit={(event) => {
              event.preventDefault();
              void readNovelSourceAddress();
            }}
          >
            <label htmlFor="novel-source-address">
              小说源 JS 或仓库索引网址
            </label>
            <div className="online-row">
              <input
                id="novel-source-address"
                type="url"
                placeholder="https://example.com/novel-sources.json"
                value={sourceAddress}
                onChange={(event) => setSourceAddress(event.target.value)}
              />
              <button
                className="button primary"
                type="submit"
                disabled={sourceBusy || !sourceAddress.trim()}
              >
                读取／导入
              </button>
            </div>
          </form>
          {!!sourceRepositories.length && (
            <div className="online-row novel-source-repositories">
              <span className="muted">最近仓库</span>
              {sourceRepositories.map((url) => (
                <button
                  key={url}
                  className="text-button"
                  type="button"
                  onClick={() => setSourceAddress(url)}
                >
                  {new URL(url).host}
                </button>
              ))}
            </div>
          )}
          <div className="online-row">
            <button
              className="button secondary"
              disabled={sourceBusy}
              onClick={() =>
                void act(async () => {
                  const result = await api().importFile();
                  if (result) {
                    if (result.sources.length) bumpRefresh();
                    const failed = result.errors.length;
                    const summary =
                      result.sources.length === 1 && !failed
                        ? `已导入小说源：${result.sources[0].name}`
                        : `本地导入完成：成功 ${result.sources.length} 个${failed ? `，失败 ${failed} 个` : ""}`;
                    useApp.getState().notify(summary);
                    if (failed) report(result.errors.join("\n"));
                  }
                })
              }
            >
              <Plus size={16} /> 选择本地 JSON／JS
            </button>
          </div>
          {!!sourceEntries.length && (
            <section className="online-source-list">
              <div className="online-row">
                <strong>仓库来源 · {sourceEntries.length}</strong>
                <button
                  className="text-button"
                  onClick={() =>
                    setSourceEntrySelection(
                      new Set(
                        sourceEntries
                          .filter((entry) => !entry.installedId)
                          .map((entry) => entry.url),
                      ),
                    )
                  }
                >
                  全选未安装
                </button>
              </div>
              {sourceEntries.map((entry) => (
                <label className="online-source-row" key={entry.url}>
                  <input
                    type="checkbox"
                    disabled={!!entry.installedId || sourceBusy}
                    checked={sourceEntrySelection.has(entry.url)}
                    onChange={(event) =>
                      setSourceEntrySelection((current) => {
                        const next = new Set(current);
                        if (event.target.checked) next.add(entry.url);
                        else next.delete(entry.url);
                        return next;
                      })
                    }
                  />
                  <span>
                    {entry.name}
                    <small>
                      {entry.description || entry.version || entry.url}
                    </small>
                  </span>
                  {entry.installedId && <small>已安装</small>}
                </label>
              ))}
              <button
                className="button primary"
                disabled={sourceBusy || !sourceEntrySelection.size}
                onClick={() => void installSelectedNovelSources()}
              >
                {sourceBusy
                  ? "正在导入…"
                  : `导入所选 · ${sourceEntrySelection.size}`}
              </button>
            </section>
          )}
        </Modal>
      )}
      {loginSource && (
        <Modal
          title="登录轻书架"
          close={() => {
            setPassword("");
            setLoginSource(undefined);
          }}
        >
          <form
            className={styles.login}
            onSubmit={(event) => {
              event.preventDefault();
              setLoginBusy(true);
              void api()
                .login(loginSource, email, password)
                .then(() => {
                  setPassword("");
                  setLoginSource(undefined);
                  bumpRefresh();
                })
                .catch(report)
                .finally(() => setLoginBusy(false));
            }}
          >
            <label className={styles.field}>
              邮箱
              <input
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                autoComplete="username"
                required
              />
            </label>
            <label className={styles.field}>
              密码
              <input
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete="current-password"
                required
              />
            </label>
            <button className="button primary" disabled={loginBusy}>
              {loginBusy ? "正在登录…" : "登录"}
            </button>
          </form>
        </Modal>
      )}
    </>
  );
}
