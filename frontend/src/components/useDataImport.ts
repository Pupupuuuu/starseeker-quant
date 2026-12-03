import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { isSupplementJob, requestDataImport, type DataImportAction, type DataImportJob, type DataImportState } from "../app/dataImportApi";

export function useDataImport(onImportComplete: (job: DataImportJob) => void) {
  const [state, setState] = useState<DataImportState | null>(null);
  const [pending, setPending] = useState<DataImportAction | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{ action: DataImportAction; message: string } | null>(null);
  const [reportId, setReportId] = useState<string | null>(null);
  const [observers, setObservers] = useState(0);
  const latestJob = useRef<DataImportJob | null | undefined>(undefined);
  const request = useRef<{ controller: AbortController; action?: DataImportAction } | null>(null);

  const perform = useCallback(async function perform(action?: DataImportAction): Promise<DataImportState | null> {
    if (request.current && (!action || request.current.action)) return null;
    if (action && action.type !== "directory" && latestJob.current?.status === "running") return null;
    request.current?.controller.abort();
    const controller = new AbortController();
    request.current = { controller, action };
    if (action) {
      setPending(action);
      setActionError(null);
    }
    let recoverState = false;
    try {
      const result = await requestDataImport(controller.signal, action);
      if (controller.signal.aborted) return null;
      const previous = latestJob.current;
      const job = result.job;
      latestJob.current = job;
      setState(result);
      setReadError(null);
      if (previous !== undefined && job && job.status !== "running"
        && (previous?.id !== job.id || previous.status !== job.status)) {
        if (!isSupplementJob(job)) setReportId(job.id);
        onImportComplete(job);
      }
      return result;
    } catch (caught: unknown) {
      if (controller.signal.aborted) return null;
      const message = caught instanceof Error ? caught.message : "行情导入请求失败";
      if (action) {
        setActionError({ action, message });
        recoverState = true;
      } else {
        setReadError(message);
      }
      return null;
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        if (action) setPending(null);
        if (recoverState) void perform();
      }
    }
  }, [onImportComplete]);

  const observe = useCallback(() => {
    setObservers((count) => count + 1);
    return () => setObservers((count) => count - 1);
  }, []);

  const refreshMarketLibrary = useCallback(() => {
    setReportId(null);
    setActionError(null);
    latestJob.current = undefined;
    setState(null);
    if (request.current?.action) return;
    request.current?.controller.abort();
    request.current = null;
    void perform();
  }, [perform]);

  // 关闭窗口或切换标的后，仍跟踪正在运行的任务。
  const polling = observers > 0 || state?.job?.status === "running";
  useEffect(() => {
    if (!polling) return;
    void perform();
    const timer = window.setInterval(() => void perform(), 1000);
    return () => window.clearInterval(timer);
  }, [polling, perform]);

  useEffect(() => () => {
    request.current?.controller.abort();
    request.current = null;
  }, []);

  return {
    state, pending, readError, actionError, reportId, perform, observe, refreshMarketLibrary,
    openReport: (id: string) => setReportId(id),
    closeReport: () => setReportId(null),
  };
}

export const DataImportContext = createContext<ReturnType<typeof useDataImport> | null>(null);

export function useDataImportContext() {
  const importer = useContext(DataImportContext);
  if (!importer) throw new Error("行情导入状态未初始化");
  return importer;
}
