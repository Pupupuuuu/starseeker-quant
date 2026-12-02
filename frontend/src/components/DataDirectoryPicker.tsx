import { ArrowUp, FolderOpen } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { browseImportDirectories, type DataImportDirectories } from "../app/dataImportApi";
import DataImportDialog from "./DataImportDialog";

export default function DataDirectoryPicker({ title, initial, placeholder, saveLabel, savingLabel, saving, disabled,
  submissionError, onSave, onClose }: {
  title: string;
  initial: string | null;
  placeholder: string;
  saveLabel: string;
  savingLabel: string;
  saving: boolean;
  disabled: boolean;
  submissionError?: { directory: string; message: string } | null;
  onSave: (directory: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const [directory, setDirectory] = useState(initial);
  const [listing, setListing] = useState<DataImportDirectories | null>(null);
  const [loading, setLoading] = useState(true);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [pathError, setPathError] = useState<string | null>(null);
  const [manualPath, setManualPath] = useState<string | null>(null);
  const path = manualPath ?? listing?.directory ?? directory ?? "";
  const saveError = submissionError?.directory === path.trim() ? submissionError.message : null;

  useEffect(() => {
    const controller = new AbortController();
    void browseImportDirectories(directory, controller.signal).then((result) => {
      if (!controller.signal.aborted) setListing(result);
    }).catch((caught: unknown) => {
      if (!controller.signal.aborted) setBrowseError(caught instanceof Error ? caught.message : "无法读取本机目录");
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [directory]);

  function navigate(next: string | null) {
    if (directory === next) return;
    setLoading(true);
    setListing(null);
    setBrowseError(null);
    setPathError(null);
    setManualPath(null);
    setDirectory(next);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const selected = path.trim();
    if (!/^(?:[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+|\/)/i.test(selected)) {
      setPathError("请输入目录的绝对路径。");
      return;
    }
    setPathError(null);
    if (await onSave(selected)) onClose();
  }

  const cancel = () => { if (!saving) onClose(); };
  return (
    <DataImportDialog title={title} className="data-import-picker" onClose={cancel}>
      <div className="data-import-picker-path">
        <button type="button" className="detail-tool-button" disabled={directory === null || loading || disabled}
          aria-label="上一级目录" onClick={() => navigate(browseError ? null : listing?.parent ?? null)}>
          <ArrowUp size={14} aria-hidden="true" />上一级
        </button>
        <span className="data-import-path">{directory ?? "本机磁盘"}</span>
      </div>
      <div className="data-import-picker-entries">
        {loading && <p role="status">正在读取目录…</p>}
        {browseError && <p className="data-import-error" role="alert">{browseError}</p>}
        {listing && listing.entries.length === 0 && <p>当前目录没有子文件夹。</p>}
        {listing?.entries.map((entry) => (
          <button key={entry.directory} type="button" className="detail-tool-button" disabled={disabled}
            onClick={() => navigate(entry.directory)}>
            <FolderOpen size={15} aria-hidden="true" />{entry.name}
          </button>
        ))}
      </div>
      <form className="data-import-picker-form" onSubmit={(event) => void save(event)}>
        <label>
          目录路径（可手动输入）
          <input type="text" required value={path} placeholder={placeholder} disabled={disabled}
            onChange={(event) => { setManualPath(event.target.value); setPathError(null); }} />
        </label>
        {(pathError || saveError) && <p className="data-import-error" role="alert">{pathError ?? saveError}</p>}
        <footer>
          <button type="button" className="detail-tool-button" disabled={saving} onClick={cancel}>取消</button>
          <button type="submit" className="detail-tool-button data-import-primary"
            disabled={!path.trim() || disabled}>{saving ? savingLabel : saveLabel}</button>
        </footer>
      </form>
    </DataImportDialog>
  );
}
