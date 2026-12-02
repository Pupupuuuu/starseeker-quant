import { FolderPlus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  requestMarketLibraries,
  type MarketLibrariesState,
  type MarketLibrary,
  type MarketLibraryAction,
} from "../app/marketLibrariesApi";
import DataDirectoryPicker from "./DataDirectoryPicker";
import DataImportDialog from "./DataImportDialog";
import { useDataImportContext } from "./useDataImport";

export default function MarketLibraryContent({ onActiveChange }: {
  onActiveChange: () => void;
}) {
  const importer = useDataImportContext();
  const [state, setState] = useState<MarketLibrariesState | null>(null);
  const [pending, setPending] = useState<MarketLibraryAction | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{ action: MarketLibraryAction; message: string } | null>(null);
  const [retry, setRetry] = useState(0);
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<MarketLibrary | null>(null);
  const changing = useRef(false);
  const importing = importer.state?.job?.status === "running"
    || importer.pending?.type === "start" || importer.pending?.type === "supplement";

  useEffect(() => {
    const controller = new AbortController();
    void requestMarketLibraries(controller.signal).then((result) => {
      if (!controller.signal.aborted) setState(result);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        setLoadError(error instanceof Error ? error.message : "读取行情库列表失败");
      }
    });
    return () => controller.abort();
  }, [retry]);

  async function perform(action: MarketLibraryAction) {
    if (!state || changing.current) return false;
    changing.current = true;
    setPending(action);
    setActionError(null);
    try {
      const result = await requestMarketLibraries(undefined, action);
      setState(result);
      if (result.active_id !== state.active_id) onActiveChange();
      return true;
    } catch (error: unknown) {
      setActionError({ action, message: error instanceof Error ? error.message : "行情库操作失败" });
      return false;
    } finally {
      changing.current = false;
      setPending(null);
    }
  }

  const addError = actionError?.action.type === "add"
    ? { directory: actionError.action.directory, message: actionError.message } : null;
  const deleteError = actionError?.action.type === "delete" && actionError.action.id === deleting?.id
    ? actionError.message : null;
  const cancelDelete = () => { if (!pending) setDeleting(null); };

  return (
    <div className="data-import market-library">
      <div className="market-library-toolbar">
        <p className="data-import-description">行情读取、CSV 导入和个股补充使用当前行情库。</p>
        <button type="button" className="detail-tool-button" disabled={!state || Boolean(pending)} onClick={() => {
          setActionError(null);
          setAdding(true);
        }}><FolderPlus size={14} aria-hidden="true" />添加行情库</button>
      </div>
      {!state && !loadError && <p role="status">正在读取行情库…</p>}
      {loadError && (
        <div role="alert" className="market-library-toolbar data-import-error">
          <p>{loadError}</p>
          <button type="button" className="detail-tool-button" onClick={() => {
            setLoadError(null);
            setRetry((value) => value + 1);
          }}>重试</button>
        </div>
      )}
      {state && state.active_id === null && <p className="data-import-description">未选择行情库。</p>}
      {importing && <p role="status" className="data-import-description">导入或补充进行中，完成后可切换或删除行情库。</p>}
      {actionError?.action.type === "activate" && <p className="data-import-error" role="alert">{actionError.message}</p>}
      {state && state.libraries.length > 0 && (
        <ul className="data-import-directories market-library-list" aria-label="已添加的行情库">
          {state.libraries.map((library) => {
            const active = library.id === state.active_id;
            return (
              <li key={library.id}>
                <div className="market-library-record">
                  {library.name && <strong>{library.name}</strong>}
                  <span className="data-import-path">{library.path}</span>
                  <span className={active ? "market-library-active" : "data-import-unset"}>
                    {active ? "正在使用" : "未启用"}{library.exists ? "" : active ? " · 尚无库文件" : " · 文件不可用"}
                  </span>
                </div>
                <div className="data-import-actions">
                  <button type="button" className="detail-tool-button" disabled={active || importing || Boolean(pending)}
                    onClick={() => void perform({ type: "activate", id: library.id })} aria-label={`使用行情库 ${library.path}`}>
                    {pending?.type === "activate" && pending.id === library.id ? "正在切换…" : "使用"}
                  </button>
                  <button type="button" className="detail-tool-button" disabled={importing || Boolean(pending)} onClick={() => {
                    setActionError(null);
                    setDeleting(library);
                  }} aria-label={`删除行情库 ${library.path}`}>删除</button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {adding && (
        <DataDirectoryPicker title="添加行情库" initial={null} placeholder="D:\行情库"
          saveLabel="添加" savingLabel="正在添加…" saving={pending?.type === "add"} disabled={Boolean(pending)}
          submissionError={addError} onSave={(directory) => perform({ type: "add", directory })}
          onClose={() => setAdding(false)} />
      )}
      {deleting && (
        <DataImportDialog title="删除行情库" className="market-library-confirm" onClose={cancelDelete}>
          <p>这将永久删除以下数据库文件，并从列表移除该库。</p>
          <p className="data-import-path">{deleting.path}</p>
          {state?.active_id === deleting.id && <p>删除后，应用将进入未选择行情库的状态。</p>}
          {deleteError && <p className="data-import-error" role="alert">{deleteError}</p>}
          <footer>
            <button type="button" className="detail-tool-button" autoFocus disabled={Boolean(pending)} onClick={cancelDelete}>取消</button>
            <button type="button" className="detail-tool-button market-library-delete" disabled={importing || Boolean(pending)}
              onClick={async () => {
                if (await perform({ type: "delete", id: deleting.id })) setDeleting(null);
              }}>{pending?.type === "delete" ? "正在删除…" : "确认删除"}</button>
          </footer>
        </DataImportDialog>
      )}
    </div>
  );
}
