import { useEffect, useRef, useState } from "react";
import { DATA_IMPORT_PERIOD_LABELS, SUPPLEMENT_PERIODS, type DataImportAction, type DataImportJob,
  type SupplementJob, type SupplementPeriod, type SupplementTarget } from "../app/dataImportApi";
import DataImportDialog from "./DataImportDialog";
import { DataImportProgress, DataImportResult } from "./DataImportResult";
import { useDataImportContext } from "./useDataImport";

function matchesJob(job: DataImportJob | null | undefined, target: SupplementTarget): job is SupplementJob {
  if (target.type === "supplement") return job?.kind === "symbol" && job.symbol === target.symbol;
  return job?.kind === "replay" && job.source === target.source && job.session_id === target.session_id;
}

function matchesAction(action: DataImportAction | null | undefined, target: SupplementTarget) {
  if (target.type === "supplement") return action?.type === "supplement" && action.symbol === target.symbol;
  return action?.type === "replay-supplement" && action.source === target.source && action.session_id === target.session_id;
}

function DataSupplementDialog({ target, targetLabel, onClose }: {
  target: SupplementTarget;
  targetLabel: string;
  onClose: () => void;
}) {
  const { state, pending, readError, actionError, observe, perform } = useDataImportContext();
  const [selected, setSelected] = useState<SupplementPeriod[]>([]);
  const [allowSynthesis, setAllowSynthesis] = useState(false);
  const submittedAction = useRef<DataImportAction | null>(null);
  useEffect(observe, [observe]);

  const job = state?.job;
  const running = job?.status === "running";
  const ownJob = matchesJob(job, target) ? job : null;
  const activeJobId = ownJob?.status === "running" ? ownJob.id : undefined;
  const [reportJobId, setReportJobId] = useState(activeJobId);
  useEffect(() => {
    if (activeJobId) setReportJobId(activeJobId);
  }, [activeJobId]);

  const starting = matchesAction(pending, target);
  const result = ownJob && ownJob.id === reportJobId && ownJob.status !== "running" ? ownJob : null;
  const failure = actionError?.action === submittedAction.current ? actionError.message : null;
  const anonymous = target.type === "replay-supplement" && target.source === "blind";
  const eligible = SUPPLEMENT_PERIODS.filter((period) => state && (
    (allowSynthesis && period !== "1min") || state.directories[period]
  ));
  const periods = eligible.filter((period) => selected.includes(period));
  const locked = starting || Boolean(activeJobId);

  async function startSupplement() {
    const action = { ...target, periods, allow_synthesis: allowSynthesis };
    submittedAction.current = action;
    const response = await perform(action);
    if (response && matchesJob(response.job, target)) {
      setReportJobId(response.job.id);
    }
  }

  if (result) {
    const title = result.status === "failed" ? "数据补充失败"
      : result.results.some(({ status }) => status === "failed") ? "部分周期补充失败" : "数据补充完成";
    return (
      <DataImportDialog title={title} className="data-supplement data-supplement-finished" onClose={onClose}>
        <DataImportResult job={result} targetLabel={targetLabel} />
        <footer>
          <button type="button" className="detail-tool-button" autoFocus onClick={onClose}>关闭</button>
        </footer>
      </DataImportDialog>
    );
  }

  return (
    <DataImportDialog title="数据补充" className="data-supplement" onClose={onClose}>
      <p className="data-import-report-summary">{targetLabel} · 选择要补充的周期</p>
      {!state && !readError && <p role="status">正在读取导入配置…</p>}
      {readError && <p className="data-import-error" role="alert">
        读取导入状态失败{!anonymous && `（${readError}）`}，正在重试。
      </p>}
      <label className="data-supplement-synthesis">
        <input type="checkbox" checked={allowSynthesis} disabled={!state || locked}
          onChange={(event) => setAllowSynthesis(event.currentTarget.checked)} />
        <span>使用已有行情合成缺失的 K 线</span>
      </label>
      <fieldset className="data-supplement-periods" disabled={locked}>
        <legend>周期</legend>
        {SUPPLEMENT_PERIODS.map((period) => {
          const selectable = eligible.includes(period);
          return (
            <label key={period}>
              <input type="checkbox" disabled={!selectable} checked={selectable && selected.includes(period)}
                onChange={({ currentTarget: { checked } }) => setSelected((current) => checked
                  ? [...current, period] : current.filter((value) => value !== period))} />
              <span>{DATA_IMPORT_PERIOD_LABELS[period]}</span>
              {state && !selectable && <span className="data-import-unset">未配置目录</span>}
            </label>
          );
        })}
      </fieldset>
      {state && !allowSynthesis && eligible.length < SUPPLEMENT_PERIODS.length && (
        <p className="data-import-report-summary">可在「账户 → 数据配置」保存 CSV 目录。</p>
      )}
      {failure && <p className="data-import-error" role="alert">{failure}</p>}
      {starting && <p role="status">正在启动数据补充…</p>}
      {running && (!anonymous || ownJob) && <DataImportProgress job={job}
        label={ownJob ? `${targetLabel} 数据补充` : undefined} />}
      {running && anonymous && !ownJob && <p role="status">正在导入行情，请等待当前任务完成。</p>}
      <footer>
        <button type="button" className="detail-tool-button" onClick={onClose}>关闭</button>
        <button type="button" className="detail-tool-button data-import-primary"
          disabled={Boolean(pending) || running || periods.length === 0}
          onClick={() => void startSupplement()}>开始补充</button>
      </footer>
    </DataImportDialog>
  );
}

export default function DataSupplementButton({ target, targetLabel, className, disabled, onOpen }: {
  target: SupplementTarget;
  targetLabel: string;
  className?: string;
  disabled?: boolean;
  onOpen?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={className} disabled={disabled} aria-haspopup="dialog" onClick={() => {
        onOpen?.();
        setOpen(true);
      }}>数据补充</button>
      {open && <DataSupplementDialog target={target} targetLabel={targetLabel} onClose={() => setOpen(false)} />}
    </>
  );
}
