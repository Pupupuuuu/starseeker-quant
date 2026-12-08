import { lazy, Suspense, useEffect, useRef, useState, type FormEvent } from "react";
import type { TrainingReplayTarget } from "../app/navigationHistory";
import { BLIND_REPLAY_SOURCE, STRATEGY_REPLAY_SOURCE, type BlindReplayPeriod, type ReplaySession } from "../app/replayApi";
import { formatReplayDay, formatReplayTimestamp, isReplayDayKey } from "../app/replayTime";
import type { TrainingNote } from "../app/trainingAccountApi";
import DataSupplementButton from "../components/DataSupplementButton";
import { ReplayControls, ReplayDialog, ReplayHeaderPlayback, ReplayRewindButton, type ReplaySessionDialog } from "../components/replay/ReplayControls";
import ReplayHeading from "../components/replay/ReplayHeading";
import ReplaySessionLayout from "../components/replay/ReplaySessionLayout";
import ReplayNoteDialog, { type ReplayNoteDraft } from "../components/replay/ReplayNoteDialog";
import { replayOrderChartDate } from "../components/replay/replayTrades";
import { useReplaySession } from "../components/replay/useReplaySession";
import TrainingAccountPage from "./TrainingAccountPage";
import "../styles/replay-page.css";

const ReplayChartWorkspace = lazy(() => import("../components/replay/ReplayChartWorkspace"));

const periods = [
  { value: "month", label: "1 个月", detail: "约 21 个交易日" },
  { value: "half_year", label: "半年", detail: "约 126 个交易日" },
  { value: "year", label: "1 年", detail: "约 252 个交易日" },
  { value: "two_years", label: "2 年", detail: "约 504 个交易日" },
  { value: "unlimited", label: "不设期限", detail: "直到主动结束或行情结束" },
] as const;

const phaseLabels = { ready: "开局", open: "开盘", close: "收盘" };
const blindRules = [
  { key: "allow_extension", label: "延长期限", choices: ["不允许", "允许"] },
  { key: "sell_on_finish", label: "结束时卖出", choices: ["按市值结算", "卖出可卖持仓"] },
  { key: "show_real_dates", label: "日期显示", choices: ["匿名日序", "真实日期"] },
] as const;

function BlindReplayDeadline({ session }: { session: ReplaySession }) {
  if (session.status !== "active") return null;
  const progress = session.period_progress;
  if (!progress && session.test_period !== "unlimited") return null;
  const label = !progress ? "不设期限"
    : progress.remaining_days === 0 ? (session.awaiting_deadline ? "末日已收盘 · 等待延长或结算" : "末日已收盘 · 再推进即结算")
      : progress.final_day ? "最后一个交易日" : `还剩 ${progress.remaining_days} 个交易日`;
  return <span className={`blind-replay-deadline${progress?.final_day ? " is-final-day" : ""}`}>{label}</span>;
}

function BlindReplaySetup({ onEnter, onClose }: {
  onEnter: (session: ReplaySession) => void;
  onClose: () => void;
}) {
  const replay = useReplaySession(BLIND_REPLAY_SOURCE);
  const { open } = replay;
  const [period, setPeriod] = useState<BlindReplayPeriod>("unlimited");
  const [rules, setRules] = useState({ allow_extension: false, sell_on_finish: false, show_real_dates: false });
  const [initialCash, setInitialCash] = useState("100000");
  const [commissionPercent, setCommissionPercent] = useState("0.03");
  const active = replay.catalog?.active;
  const busy = Boolean(replay.pending);

  useEffect(() => { open(); }, [open]);

  const start = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!replay.catalog || busy) return;
    replay.start({
      period,
      ...rules,
      allow_extension: period !== "unlimited" && rules.allow_extension,
      start_date: null,
      initial_cash: Number(initialCash),
      commission_rate: Number(commissionPercent) / 100,
      active_id: active?.id ?? null,
      revision: active?.revision ?? null,
    }, onEnter);
  };

  return (
    <ReplayDialog title="开始匿名盲测" className="blind-replay-settings"
      onClose={onClose} closeDisabled={replay.pending === "start"}>
      {replay.error ? (
        <div className="replay-error" role="alert">
          <span>{replay.error.message}</span>
          {replay.error.conflict || !replay.catalog
            ? <button type="button" onClick={replay.refresh}>重新读取</button>
            : <button type="button" aria-label="关闭提示" onClick={replay.dismissError}>×</button>}
        </div>
      ) : null}
      {active ? (
        <div className="replay-resume">
          <div>
            <strong>上次进度</strong>
            <p>{formatReplayDay(active.date)} · {phaseLabels[active.phase]}</p>
          </div>
          <button className="replay-primary" type="button" disabled={busy || replay.error?.conflict} onClick={() => onEnter(active)}>继续盲测</button>
        </div>
      ) : null}
      <form className="blind-replay-form" onSubmit={start}>
        <fieldset className="blind-replay-choices" disabled={busy}>
          <legend>测试周期</legend>
          <div className="blind-replay-choice-buttons">
            {periods.map((item) => (
              <label key={item.value}>
                <input type="radio" name="test-period" value={item.value} checked={period === item.value}
                  onChange={() => setPeriod(item.value)} />
                <span>{item.label}</span>
              </label>
            ))}
          </div>
          <p className="replay-muted">{periods.find((item) => item.value === period)?.detail}</p>
        </fieldset>
        {blindRules.map(({ key, label, choices }) => {
          const unavailable = key === "allow_extension" && period === "unlimited";
          return (
            <fieldset key={key} className="blind-replay-choices" disabled={busy || unavailable}>
              <legend>{label}</legend>
              <div className="blind-replay-choice-buttons">
                {choices.map((choice, index) => (
                  <label key={choice}>
                    <input type="radio" name={key} checked={(index === 1) === (!unavailable && rules[key])}
                      onChange={() => setRules((current) => ({ ...current, [key]: index === 1 }))} />
                    <span>{choice}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          );
        })}
        <div className="replay-fields">
          <label>
            <span>初始资金</span>
            <input type="number" min="0.01" step="0.01" required value={initialCash}
              disabled={busy} onChange={(event) => setInitialCash(event.target.value)} />
          </label>
          <label>
            <span>佣金率 (%)</span>
            <input type="number" min="0" max="100" step="0.01" required value={commissionPercent}
              disabled={busy} onChange={(event) => setCommissionPercent(event.target.value)} />
          </label>
        </div>
        {active && <p className="replay-muted">开新局会将上次练习保存为提前结束。
          {active.sell_on_finish && " 上次练习的可卖持仓将按当前价格卖出。"}</p>}
        <button className="replay-primary" type="submit" disabled={busy || !replay.catalog || replay.error?.conflict}>
          {replay.pending === "start" ? "正在随机开局…" : active ? "确认重新开始" : "开始盲测"}
        </button>
      </form>
      {replay.catalog === null && replay.pending === "load" ? <p role="status">正在准备匿名盲测…</p> : null}
    </ReplayDialog>
  );
}

function BlindReplaySessionPage({ target, initialSession, dataRevision, onReturnToOverview }: {
  target: TrainingReplayTarget;
  initialSession?: ReplaySession;
  dataRevision: number;
  onReturnToOverview: () => void;
}) {
  const readOnly = target.source === STRATEGY_REPLAY_SOURCE;
  const replay = useReplaySession(target.source ?? BLIND_REPLAY_SOURCE, { initialModalOpen: false, initialSession, dataRevision });
  const [openedFromSetup] = useState(Boolean(initialSession));
  const { session, open } = replay;
  const [dialog, setDialog] = useState<ReplaySessionDialog | null>(null);
  const [noteDraft, setNoteDraft] = useState<ReplayNoteDraft | null>(null);
  const [showNote, setShowNote] = useState(true);
  const [noteSaved, setNoteSaved] = useState(false);
  const [statisticsVisible, setStatisticsVisible] = useState(true);
  const busy = Boolean(replay.pending);
  const canPauseToSupplement = replay.playing && replay.pending === "advance";
  const timestamp = session?.timestamp ?? session?.date;
  const canAddNote = !readOnly && session && session.status !== "active";
  const note = !readOnly && showNote && session?.id === target.sessionId ? target.note : undefined;
  const reviewLabel = readOnly ? "V1 策略复盘" : "匿名盲测";

  useEffect(() => {
    if (!openedFromSetup) open("session", target.sessionId);
  }, [open, openedFromSetup, target.sessionId]);
  useEffect(() => { setStatisticsVisible(true); }, [target.sessionId]);

  const showDialog = (next: ReplaySessionDialog) => {
    replay.pause();
    setDialog(next);
  };

  const addOrderNote = (index: number) => {
    const order = session?.orders[index];
    if (!order) return;
    const period = replay.period === "weekly" || replay.period === "monthly" ? "daily" : replay.period;
    const chartDate = replayOrderChartDate(order, period);
    setDialog(null);
    setNoteSaved(false);
    setNoteDraft({ period: chartDate === order.date ? "daily" : period, date: chartDate, order_index: index });
  };

  return (
    <section className="stock-replay" aria-label={reviewLabel}>
      <header className="stock-replay-header">
        <ReplayHeading session={session}>
          {session && timestamp && <>
            <time className="detail-summary-date" dateTime={isReplayDayKey(timestamp) ? undefined : timestamp} aria-label="盲测时间">
              {session.phase === "ready" ? phaseLabels.ready : formatReplayTimestamp(timestamp)}
            </time>
            {readOnly ? <span>V1 日线策略</span> : <>
              <BlindReplayDeadline session={session} />
              <ReplayHeaderPlayback replay={replay} onFinish={() => showDialog("finish")} />
            </>}
            {noteSaved && <span className="replay-note-saved" role="status">已保存到操作笔记</span>}
          </>}
        </ReplayHeading>
        <div className="stock-replay-header-actions" role="group" aria-label={`${reviewLabel}操作`} onKeyDown={(event) => {
          if (event.code === "Space" && event.target instanceof HTMLButtonElement) event.stopPropagation();
        }}>
          {session && <>
            {!readOnly && <>
              <ReplayRewindButton replay={replay} />
              <DataSupplementButton key={session.id} className="detail-tool-button"
                disabled={busy && !canPauseToSupplement} onOpen={replay.pause}
                targetLabel={session.identity?.symbol ?? "匿名标的"}
                target={{ type: "replay-supplement", source: "blind", session_id: session.id }} />
            </>}
            <button className="detail-tool-button" type="button" disabled={busy} onClick={() => showDialog("orders")}>交易记录</button>
            {!readOnly && (session.status === "active" ? (!session.awaiting_deadline &&
              <button className="detail-tool-button" type="button" disabled={busy || replay.error?.conflict}
                onClick={() => showDialog("finish")}>结束盲测</button>
            ) : (
              <button className="detail-tool-button" type="button" disabled={busy || replay.error?.conflict}
                onClick={replay.toggleReveal}>{session.show_real_dates
                  ? (session.identity ? "隐藏标的" : "揭晓标的")
                  : (session.identity ? "显示匿名时间" : "揭晓标的与日期")}</button>
            ))}
          </>}
          <button className="detail-tool-button" type="button" disabled={busy && Boolean(session)}
            onClick={onReturnToOverview}>{readOnly ? "返回策略结果" : "返回盲测首页"}</button>
        </div>
      </header>
      {session ? (
        <ReplaySessionLayout sidebarVisible={statisticsVisible} chart={
          <Suspense fallback={<p className="detail-route-loading" role="status">正在打开盲测图表…</p>}>
            <ReplayChartWorkspace key={session.id} session={session} readOnly={readOnly}
              loadVersion={replay.loadVersion} dataRevision={dataRevision} onPeriodChange={replay.setFocusedPeriod}
              prefetchEnabled={!busy && !replay.playing && !dialog && !noteDraft}
              statisticsVisible={statisticsVisible}
              onToggleStatistics={() => setStatisticsVisible((visible) => !visible)}
              onNoteBar={canAddNote ? (period, date) => {
                setNoteSaved(false);
                setNoteDraft({ period, date, order_index: null });
              } : undefined} note={note} onClearNote={() => setShowNote(false)} />
          </Suspense>
        }>
          <ReplayControls replay={replay} name={session.identity?.name ?? session.identity?.symbol ?? "匿名标的"}
            dialog={dialog} onDialogChange={setDialog} onNoteOrder={canAddNote ? addOrderNote : undefined}
            statisticsVisible={statisticsVisible} />
          {noteDraft && <ReplayNoteDialog sessionId={session.id} draft={noteDraft} onClose={() => setNoteDraft(null)}
            onSaved={() => {
              setNoteDraft(null);
              setNoteSaved(true);
            }} />}
        </ReplaySessionLayout>
      ) : replay.error ? (
        <div className="replay-error" role="alert">
          <span>{replay.error.message}</span>
          <button type="button" onClick={() => open("session", target.sessionId)}>重新读取</button>
        </div>
      ) : <p className="detail-route-loading" role="status">正在打开{readOnly ? "策略复盘" : "盲测场次"}…</p>}
    </section>
  );
}

export default function BlindReplayPage({ active, entryId, target, dataRevision, onOpenReplay, onReturnToOverview }: {
  active: boolean;
  entryId: number;
  target?: TrainingReplayTarget;
  dataRevision: number;
  onOpenReplay: (sessionId: string, note?: TrainingNote, source?: TrainingReplayTarget["source"]) => void;
  onReturnToOverview: () => void;
}) {
  const [setupOpen, setSetupOpen] = useState(false);
  const [pendingSession, setPendingSession] = useState<{ originEntryId: number; session: ReplaySession } | null>(null);
  const setupTrigger = useRef<HTMLButtonElement | null>(null);
  const initialSession = !target?.source && pendingSession && pendingSession.originEntryId !== entryId && pendingSession.session.id === target?.sessionId
    ? pendingSession.session : undefined;

  useEffect(() => {
    // 快照只用于下一次打开场次，返回或重新进入时仍读取当前进度。
    if (pendingSession && pendingSession.originEntryId !== entryId) setPendingSession(null);
  }, [entryId, pendingSession]);

  useEffect(() => {
    if (setupOpen || !setupTrigger.current) return;
    if (active && !target) setupTrigger.current.focus({ preventScroll: true });
    setupTrigger.current = null;
  }, [active, setupOpen, target]);

  return (
    <>
      <TrainingAccountPage active={active && !target} onOpenReplay={onOpenReplay} onStartReplay={(trigger) => {
        setupTrigger.current = trigger;
        setSetupOpen(true);
      }} />
      {active && target ? (
        <BlindReplaySessionPage key={entryId} target={target} initialSession={initialSession}
          dataRevision={dataRevision} onReturnToOverview={onReturnToOverview} />
      ) : active && setupOpen ? (
        <BlindReplaySetup onClose={() => setSetupOpen(false)} onEnter={(session) => {
          setPendingSession({ originEntryId: entryId, session });
          setSetupOpen(false);
          onOpenReplay(session.id);
        }} />
      ) : null}
    </>
  );
}
