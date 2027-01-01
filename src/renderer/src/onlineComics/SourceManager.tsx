import { useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ChevronDown, Plus } from "lucide-react";
import type { ComicSourceInfo } from "../../../shared/onlineComics";
import { formatOnlineComicError as formatComicError } from "../../../shared/onlineComicErrors";
import { report } from "../store";
import { useComicDownloadDirectoryQuery } from "./queries";
import { api, optionText, optionValue } from "./shared";
import { SourceAccount, SourceImportDialog } from "./SourceActionModal";

function AnimatedSourceSettings({
  expanded,
  id,
  children,
}: {
  expanded: boolean;
  id: string;
  children: ReactNode;
}) {
  const [mounted, setMounted] = useState(expanded);
  useLayoutEffect(() => {
    if (expanded) setMounted(true);
  }, [expanded]);
  useEffect(() => {
    if (expanded || !mounted) return;
    const timeout = setTimeout(() => setMounted(false), 220);
    return () => clearTimeout(timeout);
  }, [expanded, mounted]);
  return (
    <div
      className={`online-source-settings-collapse ${expanded ? "is-expanded" : ""}`}
      id={id}
      aria-hidden={!expanded}
      inert={!expanded}
    >
      <div className="online-source-settings-clip">
        {mounted ? children : null}
      </div>
    </div>
  );
}

export default function SourceManager({
  sources,
  close,
  refresh,
}: {
  sources: ComicSourceInfo[];
  close(): void;
  refresh(): Promise<void>;
}) {
  const queryClient = useQueryClient();
  const { data: directory = "" } = useComicDownloadDirectoryQuery();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [importing, setImporting] = useState(false);
  const [editing, setEditing] = useState<ComicSourceInfo>();
  const [accounting, setAccounting] = useState<ComicSourceInfo>();
  const [values, setValues] = useState<Record<string, any>>({});

  async function action(key: string, run: () => Promise<unknown>) {
    setBusy(key);
    setError("");
    try {
      await run();
      await refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy("");
    }
  }

  return (
    <main className="online-source-manager-page">
      <header className="online-source-manager-heading">
        <button
          className="text-button comic-detail-back"
          aria-label="返回漫画"
          title="返回漫画"
          onClick={close}
        >
          <ArrowLeft size={17} />
        </button>
        <div>
          <h1>漫画源</h1>
        </div>
      </header>
      <div className="online-row">
        <button
          className="button primary"
          disabled={!!busy}
          onClick={() => setImporting(true)}
        >
          <Plus size={16} /> 添加漫画源
        </button>
        <h3>已安装 · {sources.length}</h3>
        <span className="spacer" />
        <button
          className="text-button"
          disabled={!!busy}
          onClick={() => void action("updates", () => api().checkUpdates())}
        >
          检查更新
        </button>
      </div>
      <div className="online-source-list">
        {sources.map((source) => {
          const expanded = editing?.id === source.id;
          const sourceSettings = Object.entries(source.settings || {});
          const settingsId = `comic-source-settings-${source.id}`;
          return (
            <article
              className={`online-source-item ${expanded ? "is-expanded" : ""}`}
              key={source.id}
            >
              <div className="online-source-row">
                <label>
                  <input
                    type="checkbox"
                    checked={source.enabled}
                    disabled={!!busy}
                    onChange={(e) =>
                      void action(source.id, () =>
                        api().enable(source.id, e.target.checked),
                      )
                    }
                  />
                  <span>
                    {source.name}
                    <small>
                      {source.version}
                      {source.error ? ` · ${source.error}` : ""}
                    </small>
                  </span>
                </label>
                <button
                  className="text-button online-source-settings-toggle"
                  disabled={!!busy}
                  aria-expanded={expanded}
                  aria-controls={expanded ? settingsId : undefined}
                  onClick={() => {
                    if (expanded) {
                      setEditing(undefined);
                      return;
                    }
                    setEditing(source);
                    setValues({ ...source.settingValues });
                  }}
                >
                  源设置
                  <ChevronDown
                    size={14}
                    className="online-source-settings-chevron"
                  />
                </button>
                {source.capabilities.login.length > 0 && (
                  <button
                    className="text-button"
                    disabled={!!busy}
                    onClick={() => setAccounting(source)}
                  >
                    {source.logged ? "账号 · 已登录" : "登录"}
                  </button>
                )}
                {source.update && (
                  <button
                    className="button"
                    disabled={!!busy}
                    onClick={() =>
                      void action(source.id, () => api().update(source.id))
                    }
                  >
                    更新
                  </button>
                )}
                <button
                  className="text-button"
                  disabled={!!busy}
                  onClick={() =>
                    void action(source.id, () => api().uninstall(source.id))
                  }
                >
                  卸载
                </button>
              </div>
              <AnimatedSourceSettings expanded={expanded} id={settingsId}>
                <section
                  className="online-settings online-source-settings"
                  aria-label={`${source.name}源设置`}
                >
                  <h3>{source.name} · 设置</h3>
                  {sourceSettings.length > 0 ? (
                    sourceSettings.map(([key, spec]) => (
                      <label key={key}>
                        {spec.title || key}
                        {spec.type === "callback" ? (
                          <button
                            className="button secondary"
                            disabled={!!busy}
                            onClick={() =>
                              void action("setting-action", () =>
                                api().settingAction(source.id, key),
                              )
                            }
                          >
                            {(spec as any).buttonText || spec.title || "执行"}
                          </button>
                        ) : spec.type === "select" ? (
                          <select
                            value={String(values[key] ?? spec.default ?? "")}
                            onChange={(e) =>
                              setValues((v) => ({
                                ...v,
                                [key]: e.target.value,
                              }))
                            }
                          >
                            {spec.options?.map((o: any, i: number) => (
                              <option key={i} value={optionValue(o)}>
                                {optionText(o)}
                              </option>
                            ))}
                          </select>
                        ) : spec.type === "switch" ? (
                          <input
                            type="checkbox"
                            checked={Boolean(values[key] ?? spec.default)}
                            onChange={(e) =>
                              setValues((v) => ({
                                ...v,
                                [key]: e.target.checked,
                              }))
                            }
                          />
                        ) : (
                          <input
                            value={String(values[key] ?? spec.default ?? "")}
                            onChange={(e) =>
                              setValues((v) => ({
                                ...v,
                                [key]: e.target.value,
                              }))
                            }
                          />
                        )}
                      </label>
                    ))
                  ) : (
                    <p className="muted">此漫画源没有可配置的设置项。</p>
                  )}
                  {sourceSettings.length > 0 && (
                    <button
                      className="button primary"
                      disabled={!!busy}
                      onClick={() =>
                        void action("settings", async () => {
                          await api().settings(source.id, values);
                          setEditing(undefined);
                        })
                      }
                    >
                      保存源设置
                    </button>
                  )}
                </section>
              </AnimatedSourceSettings>
            </article>
          );
        })}
        {!sources.length && (
          <p className="muted">读取仓库后，选择需要的漫画源安装。</p>
        )}
      </div>
      <div className="online-download-directory">
        <label>
          下载位置（修改后用于新任务）<small>{directory}</small>
        </label>
        <button
          className="text-button"
          onClick={() =>
            void api()
              .downloadDirectory(true)
              .then((nextDir) =>
                queryClient.setQueryData(
                  ["onlineComics", "downloadDirectory"],
                  nextDir,
                ),
              )
              .catch(report)
          }
        >
          选择文件夹
        </button>
      </div>
      {busy && <p role="status">正在处理…</p>}
      {error && (
        <p role="alert" className="online-error">
          {formatComicError(error)}
        </p>
      )}
      {accounting && (
        <SourceAccount
          source={accounting}
          close={() => setAccounting(undefined)}
          refresh={refresh}
        />
      )}
      {importing && (
        <SourceImportDialog
          sources={sources}
          refresh={refresh}
          close={() => setImporting(false)}
        />
      )}
    </main>
  );
}
