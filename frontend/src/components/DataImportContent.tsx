import { FileText, FolderOpen, RotateCw } from "lucide-react";
import { useState } from "react";
import { DATA_IMPORT_PERIOD_LABELS, type DataImportPeriod } from "../app/dataImportApi";
import DataDirectoryPicker from "./DataDirectoryPicker";
import DataImportDialog from "./DataImportDialog";
import { DataImportProgress, DataImportResult, importJobLabel } from "./DataImportResult";
import { useDataImportContext } from "./useDataImport";

const periodOptions = Object.entries(DATA_IMPORT_PERIOD_LABELS) as [DataImportPeriod, string][];

export default function DataImportContent() {
  const { state, pending, readError, actionError, reportId, perform, openReport, closeReport } = useDataImportContext();
  const job = state?.job;
  const running = job?.status === "running";
  const [pickerPeriod, setPickerPeriod] = useState<DataImportPeriod | null>(null);
  const directoryError = actionError?.action.type === "directory" && actionError.action.period === pickerPeriod
    ? { directory: actionError.action.directory, message: actionError.message } : null;

  return (
    <div className="data-import">
      <p className="data-import-description">先保存各周期的 CSV 目录，再选择周期扫描导入。</p>
      {state?.has_active_library === false && <p role="status">请先在「行情数据库」选择要导入的库。</p>}
      {!state && !readError && <p role="status">正在读取导入配置…</p>}
      {readError && <p className="data-import-error" role="alert">读取导入状态失败（{readError}），正在重试。</p>}
      {actionError && (actionError.action.type === "start" || (actionError.action.type === "directory" && !pickerPeriod))
        && <p className="data-import-error" role="alert">{actionError.message}</p>}
      {pending?.type === "start" && <p role="status">正在启动导入…</p>}
      {pending?.type === "supplement" && <p role="status">正在启动 {pending.symbol} 数据补充…</p>}
      {pending?.type === "replay-supplement" && <p role="status">正在启动盲测数据补充…</p>}
      {running ? <DataImportProgress job={job} /> : job && (
        <div className="data-import-status">
          <div className="data-import-status-line">
            <span>{importJobLabel(job)}{job.status === "completed" ? "完成" : "失败"}</span>
            <button className="detail-tool-button" type="button" onClick={() => openReport(job.id)}>
              <FileText size={14} aria-hidden="true" />查看报告
            </button>
          </div>
        </div>
      )}
      <ul className="data-import-directories" aria-label="各周期导入目录">
        {periodOptions.map(([period, label]) => {
          const directory = state?.directories[period];
          return (
            <li key={period}>
              <strong>{label}</strong>
              <span className={directory ? "data-import-path" : "data-import-unset"}>
                {directory || (state ? "未设置目录" : "—")}
              </span>
              <div className="data-import-actions">
                <button className="detail-tool-button" type="button" disabled={Boolean(pending) || !state}
                  aria-label={`${label}仅保存目录`} onClick={() => setPickerPeriod(period)}>
                  <FolderOpen size={14} aria-hidden="true" />仅保存目录
                </button>
                <button className="detail-tool-button" type="button"
                  disabled={Boolean(pending) || running || !directory || state?.has_active_library === false}
                  aria-label={`${label}扫描导入`} onClick={() => void perform({ type: "start", period })}>
                  <RotateCw size={13} aria-hidden="true" />扫描导入
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      {job && !running && reportId === job.id && !pickerPeriod && (
        <DataImportDialog title={job.status === "failed" ? "导入失败" : "导入完成"} onClose={closeReport}>
          <DataImportResult job={job} />
          <footer><button type="button" className="detail-tool-button data-import-primary" onClick={closeReport}>关闭</button></footer>
        </DataImportDialog>
      )}
      {pickerPeriod && <DataDirectoryPicker title={`仅保存${DATA_IMPORT_PERIOD_LABELS[pickerPeriod]}目录`}
        initial={state?.directories[pickerPeriod] ?? null} placeholder="D:\行情\CSV"
        saveLabel="保存目录" savingLabel="正在保存…" disabled={Boolean(pending)} saving={pending?.type === "directory"}
        submissionError={directoryError}
        onSave={async (directory) => Boolean(await perform({ type: "directory", period: pickerPeriod, directory }))}
        onClose={() => setPickerPeriod((current) => current === pickerPeriod ? null : current)} />}
    </div>
  );
}
