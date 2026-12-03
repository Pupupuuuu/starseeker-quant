import { useEffect, useState } from "react";
import DataSupplementButton from "../components/DataSupplementButton";
import ReplayChartWorkspace from "../components/replay/ReplayChartWorkspace";
import { ReplayControls, ReplayHeaderPlayback, ReplayRewindButton, type ReplaySessionDialog } from "../components/replay/ReplayControls";
import ReplayHeading from "../components/replay/ReplayHeading";
import ReplaySessionLayout from "../components/replay/ReplaySessionLayout";
import { useReplaySession } from "../components/replay/useReplaySession";
import "../styles/replay-page.css";

type StockReplayPageProps = {
  symbol: string;
  name?: string;
  onReturnToDetail: () => void;
  autoResume?: boolean;
  dataRevision: number;
};

export default function StockReplayPage({ symbol, name, onReturnToDetail, autoResume = false, dataRevision }: StockReplayPageProps) {
  const replay = useReplaySession(symbol, { initialModalOpen: !autoResume, dataRevision });
  const { session, open } = replay;
  const [dialog, setDialog] = useState<ReplaySessionDialog | null>(null);
  const [statisticsVisible, setStatisticsVisible] = useState(true);
  const busy = Boolean(replay.pending);
  const canPauseToSupplement = replay.playing && replay.pending === "advance";
  const timestamp = session?.timestamp ?? (session && `${session.date}T${session.phase === "open" ? "09:30" : "15:00"}:00`);

  useEffect(() => {
    setStatisticsVisible(true);
  }, [session?.id]);

  useEffect(() => { void open(autoResume ? "session" : "setup"); }, [autoResume, open]);

  const showDialog = (next: ReplaySessionDialog) => {
    replay.pause();
    setDialog(next);
  };

  return (
    <section className="stock-replay" aria-label="盲测">
      <header className="stock-replay-header">
        <ReplayHeading session={session} name={name}>
          <time className="detail-summary-date" dateTime={timestamp ?? undefined} aria-label="盲测时间">
            {timestamp?.slice(0, 16).replace("T", " ")}
          </time>
          <ReplayHeaderPlayback replay={replay} onFinish={() => showDialog("finish")} />
        </ReplayHeading>
        <div className="stock-replay-header-actions" role="group" aria-label="盲测操作" onKeyDown={(event) => {
          if (event.code === "Space" && event.target instanceof HTMLButtonElement) event.stopPropagation();
        }}>
          {session && (
            <>
              <ReplayRewindButton replay={replay} />
              <DataSupplementButton key={session.id} className="detail-tool-button"
                disabled={busy && !canPauseToSupplement} onOpen={replay.pause}
                targetLabel={session.symbol} target={{ type: "replay-supplement", source: "stock", session_id: session.id, symbol }} />
              <button className="detail-tool-button" type="button" disabled={busy} aria-haspopup="dialog"
                onClick={() => showDialog("orders")}>交易记录</button>
              {session.status === "active" ? (
                <button className="detail-tool-button" type="button" disabled={busy || replay.error?.conflict} aria-haspopup="dialog"
                  onClick={() => showDialog("finish")}>结束盲测</button>
              ) : (
                <button className="detail-tool-button" type="button" disabled={busy} onClick={replay.backToChooser}>返回盲测入口</button>
              )}
            </>
          )}
          <button className="detail-tool-button" type="button" onClick={onReturnToDetail}>返回个股详情</button>
        </div>
      </header>
      {session ? (
        <ReplaySessionLayout sidebarVisible={statisticsVisible}
          chart={<ReplayChartWorkspace key={session.id} session={session}
            loadVersion={replay.loadVersion} dataRevision={dataRevision} onPeriodChange={replay.setFocusedPeriod}
            prefetchEnabled={!busy && !replay.playing && !dialog}
            statisticsVisible={statisticsVisible} onToggleStatistics={() => setStatisticsVisible((visible) => !visible)} />}>
          <ReplayControls replay={replay} name={name} dialog={dialog} onDialogChange={setDialog}
            statisticsVisible={statisticsVisible} />
        </ReplaySessionLayout>
      ) : (
        <div className="stock-replay-body">
          <ReplayControls replay={replay} name={name} dialog={dialog} onDialogChange={setDialog} />
        </div>
      )}
    </section>
  );
}
