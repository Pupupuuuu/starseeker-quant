import { useEffect, useState } from "react";
import { fetchReplayReport, ReplayRequestError, type ReplayReport, type ReplaySession } from "../../app/replayApi";

type ReportSnapshot = { session: ReplaySession; report: ReplayReport };
type ReportFailure = { session: ReplaySession; message: string; stale: boolean };
const REPORT_DEBOUNCE_MS = 180;

function sameReportView(previous: ReplaySession, current: ReplaySession) {
  return previous.id === current.id && previous.symbol === current.symbol
    && Boolean(previous.identity) === Boolean(current.identity) && previous.show_real_dates === current.show_real_dates;
}

export function useReplayReport(session: ReplaySession, enabled = true) {
  const [snapshot, setSnapshot] = useState<ReportSnapshot | null>(null);
  const [failure, setFailure] = useState<ReportFailure | null>(null);
  const [attempt, setAttempt] = useState(0);
  const visibleSnapshot = snapshot && sameReportView(snapshot.session, session) ? snapshot : null;
  const current = visibleSnapshot?.session.revision === session.revision;
  const error = failure?.session.revision === session.revision && sameReportView(failure.session, session) ? failure : null;

  useEffect(() => {
    if (!enabled || current) return;
    const request = new AbortController();
    const timer = window.setTimeout(() => {
      void fetchReplayReport(session.symbol, session.id, session.revision, request.signal)
        .then((report) => {
          if (!request.signal.aborted) {
            setFailure(null);
            setSnapshot({ session, report });
          }
        }).catch((caught: unknown) => {
          if (!request.signal.aborted) setFailure({
            session,
            message: caught instanceof Error ? caught.message : "盲测分析加载失败。",
            stale: caught instanceof ReplayRequestError && caught.status === 409,
          });
        });
    }, REPORT_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      request.abort();
    };
  }, [attempt, current, enabled, session]);

  return {
    snapshot: visibleSnapshot,
    current,
    error,
    retry: () => {
      setFailure(null);
      setAttempt((value) => value + 1);
    },
  };
}

export type ReplayReportResource = ReturnType<typeof useReplayReport>;
