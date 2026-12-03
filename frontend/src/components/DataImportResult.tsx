import { DATA_IMPORT_PERIOD_LABELS, isSupplementJob, type DataImportJob, type FolderImportJob,
  type ImportReport, type SupplementJob } from "../app/dataImportApi";

const countFormat = new Intl.NumberFormat("zh-CN");
const countColumns = [
  { key: "added", label: "新增" },
  { key: "duplicates", label: "重复" },
  { key: "conflicts", label: "冲突" },
  { key: "invalid", label: "无效" },
] as const;

const synthesisColumns = [
  { key: "synthesized", label: "合成" },
  { key: "replaced", label: "替换" },
  { key: "updated", label: "重算" },
] as const;

function reportColumns(reports: readonly ImportReport[]) {
  return [...countColumns, ...synthesisColumns.filter(({ key }) => reports.some((report) => report[key]))];
}

export function importJobLabel(job: DataImportJob) {
  if (isSupplementJob(job)) return job.symbol ? `${job.symbol} 数据补充` : "盲测数据补充";
  return `${DATA_IMPORT_PERIOD_LABELS[job.period]}导入`;
}

function importJobProgress(job: DataImportJob) {
  // 按标的任务每处理完一个周期更新一次，周期报告内保留各自的文件数。
  const unit = isSupplementJob(job) ? "周期" : "文件";
  return `${countFormat.format(job.files_done)} / ${countFormat.format(job.files_total)} 个${unit}`;
}

export function DataImportProgress({ job, label = importJobLabel(job) }: { job: DataImportJob; label?: string }) {
  return (
    <div className="data-import-status">
      <div className="data-import-status-line">
        <strong>{label}中</strong>
        <span role="status">{job.files_total > 0
          ? importJobProgress(job)
          : "正在扫描 CSV 文件…"}</span>
      </div>
      <progress aria-label={`${label}进度`}
        max={job.files_total || undefined} value={job.files_total ? job.files_done : undefined} />
      {isSupplementJob(job) && <p className="data-import-report-summary">
        {job.periods.map((period) => DATA_IMPORT_PERIOD_LABELS[period]).join("、")}
      </p>}
    </div>
  );
}

function dailyDateSummary(job: FolderImportJob) {
  if (job.period !== "daily") return null;
  const { previous_latest_date: previous, latest_date: latest, added } = job;
  if (job.status === "failed") return previous || latest ? `${previous ?? "暂无"} → ${latest ?? "暂无"}` : null;
  if (previous === null) return latest ? `首次导入，最新日期为 ${latest}` : "暂无日线数据";
  if (previous !== latest) return `日期已更新，${previous} → ${latest ?? "暂无"}`;
  return added > 0 ? `补录完成，最新日期未变化（${latest}）` : `日期未变化（${latest}）`;
}

function FileErrors({ errors }: { errors: string[] }) {
  if (errors.length === 0) return null;
  return (
    <details className="data-import-file-errors">
      <summary>文件错误示例</summary>
      <ul>{errors.map((error, index) => <li key={index}>{error}</li>)}</ul>
    </details>
  );
}

function ReportCounts({ report, failed, dailyDate }: { report: ImportReport; failed: boolean; dailyDate?: string | null }) {
  return (
    <>
      {report.error && <p className="data-import-error">{report.error}</p>}
      {failed && <p className="data-import-report-summary">下方数字为处理过程中的暂计，写入可能已回滚。</p>}
      <dl className="data-import-report-stats">
        {reportColumns([report]).map(({ key, label }) => (
          <div key={key}><dt>{label}</dt><dd>{countFormat.format(report[key] ?? 0)}</dd></div>
        ))}
      </dl>
      {dailyDate && (
        <dl className="data-import-report-date">
          <dt>最新日线日期</dt>
          <dd>{dailyDate}</dd>
        </dl>
      )}
      <FileErrors errors={report.errors} />
    </>
  );
}

function SupplementResult({ job, targetLabel }: { job: SupplementJob; targetLabel: string }) {
  const issues = job.results.filter((result) => result.error || result.errors.length > 0);
  const columns = reportColumns(job.results);
  return (
    <>
      <p className="data-import-report-summary">
        {targetLabel} · {countFormat.format(job.files_done)} 个周期
      </p>
      <div className="data-import-result-table">
        <table aria-label="各周期补充结果">
          <thead>
            <tr>
              <th scope="col">周期</th>
              <th scope="col">状态</th>
              {columns.map(({ key, label }) => (
                <th className="data-import-result-number" key={key} scope="col">{label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {job.results.map((result) => {
              const failed = result.status === "failed";
              return (
                <tr key={result.period}>
                  <th scope="row">{DATA_IMPORT_PERIOD_LABELS[result.period]}</th>
                  <td className={failed ? "data-import-error" : "data-import-result-status"}>{failed ? "失败" : "完成"}</td>
                  {columns.map(({ key }) => {
                    const count = result[key] ?? 0;
                    return (
                      <td className={`data-import-result-number${failed || count === 0 ? " is-muted"
                        : key === "added" || key === "synthesized" ? " is-added" : ""}`} key={key}>
                        {failed ? "—" : countFormat.format(count)}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {(job.error || issues.length > 0) && (
        <div className="data-import-result-issues">
          {job.error && <p className="data-import-error">{job.error}</p>}
          {issues.map((result) => (
            <div key={result.period}>
              <strong>{DATA_IMPORT_PERIOD_LABELS[result.period]}</strong>
              {result.error && <p className="data-import-error">{result.error}</p>}
              <FileErrors errors={result.errors} />
            </div>
          ))}
        </div>
      )}
    </>
  );
}

export function DataImportResult({ job, targetLabel }: { job: DataImportJob; targetLabel?: string }) {
  if (isSupplementJob(job)) return <SupplementResult job={job} targetLabel={targetLabel ?? job.symbol ?? "匿名标的"} />;
  return (
    <>
      <p className="data-import-report-summary">
        {importJobLabel(job)} · 已处理 {importJobProgress(job)}
      </p>
      <p className="data-import-path">{job.directory}</p>
      <ReportCounts report={job} failed={job.status === "failed"} dailyDate={dailyDateSummary(job)} />
    </>
  );
}
