import { useCallback, useEffect, useRef, useState } from "react";
import { clearMarketCache, fetchMarketCacheInfo, openMarketCache, type CacheScope, type MarketCacheInfo } from "../app/marketCacheApi";
import "../styles/market-cache.css";

function formatBytes(bytes: number) {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(2)} MB` : `${(bytes / 1024).toFixed(1)} KB`;
}

export default function MarketCacheContent() {
  const requestRef = useRef<AbortController | null>(null);
  const [info, setInfo] = useState<MarketCacheInfo | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [scope, setScope] = useState<CacheScope>("market");

  const perform = useCallback(async (action: "read" | "clear" | "open") => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      if (action === "open") {
        await openMarketCache(controller.signal, scope);
        if (!controller.signal.aborted) setMessage("已打开缓存目录");
      } else {
        const result = await (action === "clear" ? clearMarketCache(controller.signal, scope) : fetchMarketCacheInfo(controller.signal, scope));
        if (controller.signal.aborted) return;
        setInfo(result);
        if (action === "clear") setMessage("缓存已清理，下次读取行情时重新生成。");
      }
    } catch (caught: unknown) {
      if (!controller.signal.aborted) setError(caught instanceof Error ? caught.message : "行情缓存操作失败");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }, [scope]);

  useEffect(() => {
    void perform("read");
    return () => requestRef.current?.abort();
  }, [perform]);

  return (
    <div className="market-cache-content">
      <div className="market-cache-scopes" role="group" aria-label="缓存类型">
        {([ ["market", "列表缓存"], ["detail", "详情缓存"] ] as const).map(([value, label]) => (
          <button className="detail-tool-button" key={value} type="button" aria-pressed={scope === value}
            onClick={() => {
              if (scope === value) return;
              requestRef.current?.abort();
              setInfo(null);
              setError(null);
              setMessage(null);
              setScope(value);
            }}>{label}</button>
        ))}
      </div>
      {info ? (
        <>
          <dl>
            <dt>缓存位置</dt><dd className="market-cache-path">{info.directory}</dd>
            <dt>磁盘占用</dt><dd>{formatBytes(info.total_bytes)} · {info.files.length} 个文件</dd>
            <dt>{scope === "detail" ? "内存中的标的" : "内存中的交易日"}</dt>
            <dd>{(scope === "detail" ? info.memory_symbols : info.memory_dates)?.join("、") || "暂无"}</dd>
          </dl>
          <p>仅清理当前类型的可重建缓存，原始行情、自选和绘图保留。</p>
        </>
      ) : busy ? <p role="status">正在读取缓存信息…</p> : null}
      {message && <p className="market-cache-message" role="status">{message}</p>}
      {error && <p className="market-cache-error" role="alert">{error}</p>}
      <footer>
        <button type="button" className="detail-tool-button" disabled={busy} onClick={() => void perform("read")}>刷新</button>
        <button type="button" className="detail-tool-button" disabled={busy || !info} onClick={() => void perform("open")}>打开目录</button>
        <button type="button" className="detail-tool-button" disabled={busy || !info} onClick={() => void perform("clear")}>
          {busy ? "处理中…" : "清理当前缓存"}
        </button>
      </footer>
    </div>
  );
}
