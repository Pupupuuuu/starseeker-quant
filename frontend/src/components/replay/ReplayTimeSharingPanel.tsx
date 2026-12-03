import { useEffect, useState, type ReactNode } from "react";
import { fetchReplayTimeSharing, readCachedReplayTimeSharing, replayChartCutoff, type ReplayPhase, type ReplaySession } from "../../app/replayApi";
import type { ReplayResponseCache } from "../../app/replayResponseCache";
import { formatReplayDay, isReplayDayKey } from "../../app/replayTime";
import type { TrainingNote } from "../../app/trainingAccountApi";
import { DEFAULT_SUB_CHARTS, SubChartToolbar } from "../detail/ChartTools";
import TimeSharingChart from "../detail/TimeSharingChart";
import { periodLabel } from "../detail/chartPanelState";
import "../../styles/detail-time-sharing.css";

type ReplayTimeSharingPanelProps = {
  session: ReplaySession;
  dataRevision: number;
  chartCache: ReplayResponseCache;
  days: number;
  focused: boolean;
  periodControls: ReactNode;
  layoutControls: ReactNode;
  statisticsControl?: ReactNode;
  note?: TrainingNote;
  onOpenNote?: () => void;
  onClearNote?: () => void;
  onSettled?: (settled: boolean) => void;
};

type TimeSharingResult = {
  key: string;
  scope: string;
  through: string;
  phase: ReplayPhase;
  data: Awaited<ReturnType<typeof fetchReplayTimeSharing>>;
};

// 同一时刻先收上一根 K 线，再开下一根 K 线。
const phaseOrder: Record<ReplayPhase, number> = { ready: 0, close: 1, open: 2 };

export default function ReplayTimeSharingPanel({
  session, dataRevision, chartCache, days, focused, periodControls, layoutControls, statisticsControl,
  note, onOpenNote, onClearNote, onSettled,
}: ReplayTimeSharingPanelProps) {
  const { symbol, id, date, phase } = session;
  const { through } = replayChartCutoff(session);
  const label = days === 1 ? "分时" : `${days}日`;
  const [activeSubCharts, setActiveSubCharts] = useState(DEFAULT_SUB_CHARTS);
  const [crosshair, setCrosshair] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<TimeSharingResult | null>(null);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  const scope = JSON.stringify([symbol, id, days, dataRevision, isReplayDayKey(through)]);
  const key = JSON.stringify([scope, through, phase, attempt]);
  const cached = readCachedReplayTimeSharing(symbol, id, days, { through, throughPhase: phase, cache: chartCache });
  const error = failure?.key === key ? failure.message : null;
  const loading = !cached && result?.key !== key && error === null;
  const settled = !loading && error === null;
  useEffect(() => { onSettled?.(settled); }, [onSettled, settled]);
  // 只在顺向推进时沿用旧图，避免回退或切换期间显示未揭晓行情。
  const keepPrevious = loading && result?.scope === scope && (
    result.through < through || (result.through === through && phaseOrder[result.phase] < phaseOrder[phase])
  );
  const data = cached ?? (result?.key === key || keepPrevious ? result?.data : undefined);
  const hasPrices = data?.sessions.some(({ rows }) => rows.some(({ price }) => price !== null));
  const anonymousDay = data && isReplayDayKey(data.sessions[0]?.date ?? date)
    ? (value: string) => `第 ${formatReplayDay(value)} 日`
    : undefined;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void fetchReplayTimeSharing(symbol, id, days, { through, throughPhase: phase, signal, cache: chartCache })
      .then((data) => {
        if (!signal.aborted) {
          setResult({ key, scope, through, phase, data });
          setFailure(null);
        }
      })
      .catch((error: unknown) => {
        if (!signal.aborted) setFailure({ key, message: error instanceof Error ? error.message : "盲测分时读取失败" });
      });
    return () => controller.abort();
  }, [symbol, id, days, through, phase, scope, key, chartCache]);

  return (
    <section className="replay-chart" aria-label={`盲测${label}${focused ? "，当前视图" : ""}`}
      onKeyDown={(event) => {
        if (event.code === "Space" && event.target instanceof HTMLButtonElement) event.stopPropagation();
      }}>
      <header className="replay-chart-header">
        <div className="replay-chart-period-controls">{periodControls}</div>
        <div className="detail-tools">{statisticsControl}</div>
        {layoutControls}
      </header>
      {note && <div className="replay-note-context" role="status">
        <div><strong>{note.tag || "操作笔记"}</strong>
          <p>{note.text}</p>
          <button className="detail-tool-button" type="button" onClick={onOpenNote}>打开笔记的{periodLabel(note.period)}</button>
        </div>
        <button className="detail-tool-button" type="button" onClick={onClearNote}>查看结算位置</button>
      </div>}
      <div className="detail-chart-canvas replay-chart-canvas">
        {data && hasPrices ? <TimeSharingChart data={data} label={label} activeSubCharts={activeSubCharts}
            formatDay={anonymousDay}
            crosshairEnabled={crosshair} onCrosshairEnabledChange={setCrosshair} />
          : loading ? <div className="detail-chart-state" role="status">正在加载已揭晓{label}…</div>
          : error !== null ? <div className="detail-chart-state" role="alert">
            {error} <button className="detail-tool-button" type="button" onClick={() => setAttempt((value) => value + 1)}>重试</button>
          </div>
          : <div className="detail-chart-state" role="status">当前回放范围内暂无已揭晓的 1 分钟行情，可切换到日线。</div>}
      </div>
      {hasPrices && <SubChartToolbar active={activeSubCharts} onChange={setActiveSubCharts} />}
    </section>
  );
}
