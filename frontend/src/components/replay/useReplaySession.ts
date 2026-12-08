import { useCallback, useEffect, useRef, useState } from "react";
import {
  actOnReplay, BLIND_REPLAY_SOURCE, extendBlindReplay, fetchReplaySession, fetchReplayState, ReplayRequestError,
  setBlindReplayReveal, startReplay, STRATEGY_REPLAY_SOURCE,
  type ReplayAction, type ReplayPeriod, type ReplaySession, type ReplayStartInput, type ReplayState,
} from "../../app/replayApi";

type Pending = "load" | "start" | "advance" | "rewind" | "decision" | "condition" | "finish" | "extend" | "refresh";
type ConditionAction = Extract<ReplayAction, { action: "set_condition" | "cancel_condition" }>;
type ReplayError = { message: string; conflict: boolean };
type PlaybackSettings = { seconds: number; steps: number };
type PlaybackTiming = { durationMs: number; deadlineMs: number };

const playbackSettingsKey = "starseeker.replay.playback.v3";
const defaultSettings: PlaybackSettings = { seconds: 1, steps: 2 };

function isValidSteps(steps: unknown): steps is number {
  return typeof steps === "number" && Number.isSafeInteger(steps) && steps >= 1;
}

function isValidSeconds(seconds: unknown): seconds is number {
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0.1;
}

function loadPlaybackSettings(key: string): PlaybackSettings {
  try {
    const stored: Partial<PlaybackSettings> | null = JSON.parse(localStorage.getItem(key) ?? "null");
    return {
      seconds: isValidSeconds(stored?.seconds) ? stored.seconds : defaultSettings.seconds,
      steps: isValidSteps(stored?.steps) ? stored.steps : defaultSettings.steps,
    };
  } catch {
    return defaultSettings;
  }
}

function findSession(state: ReplayState, sessionId: string) {
  return state.active?.id === sessionId ? state.active : state.history.find(({ id }) => id === sessionId);
}

export function useReplaySession(symbol: string, { initialModalOpen = true, initialSession, dataRevision }: {
  initialModalOpen?: boolean;
  initialSession?: ReplaySession;
  dataRevision?: number;
} = {}) {
  const readOnly = symbol === STRATEGY_REPLAY_SOURCE;
  const settingsKey = symbol === BLIND_REPLAY_SOURCE ? `${playbackSettingsKey}.blind` : playbackSettingsKey;
  const [session, setSession] = useState<ReplaySession | null>(initialSession ?? null);
  const [loadVersion, setLoadVersion] = useState(0);
  const [catalog, setCatalog] = useState<ReplayState | null>(null);
  // 详情页点击「盲测」后，入口直接展示设置弹窗，避免先出现一层空的过渡页。
  const [modalOpen, setModalOpen] = useState(initialModalOpen);
  const [playing, setPlaying] = useState(false);
  const [playbackTiming, setPlaybackTiming] = useState<PlaybackTiming | null>(null);
  const [focusedPeriod, setFocusedPeriod] = useState<ReplayPeriod>("daily");
  const [settings, setSettings] = useState(() => loadPlaybackSettings(settingsKey));
  const [pending, setPending] = useState<Pending | null>(null);
  const [error, setError] = useState<ReplayError | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const autoplayTimer = useRef<number | undefined>(undefined);
  const seenDataRevision = useRef(dataRevision);
  const loadedSymbol = useRef(symbol);
  const sessionId = session?.id;
  const period = session?.available_periods?.includes(focusedPeriod) ? focusedPeriod : "daily";
  const awaitingDeadline = Boolean(session?.awaiting_deadline);
  const canDecide = Boolean(!readOnly && session?.status === "active"
    && (session.decision_periods?.includes(period) ?? (session.phase !== "ready" && period === "daily")));

  useEffect(() => {
    if (loadedSymbol.current !== symbol) {
      loadedSymbol.current = symbol;
      setSession(null);
      setCatalog(null);
      setModalOpen(false);
      setPlaying(false);
      setFocusedPeriod("daily");
      setPending(null);
      setError(null);
    }
    return () => {
      requestRef.current?.abort();
      requestRef.current = null;
    };
  }, [symbol]);

  useEffect(() => {
    if (readOnly) return;
    try {
      localStorage.setItem(settingsKey, JSON.stringify(settings));
    } catch {
      // 浏览器存储不可用时，当前页面仍可调整播放设置。
    }
  }, [readOnly, settings, settingsKey]);

  const run = useCallback(async <T,>(
    label: Pending, request: (signal: AbortSignal) => Promise<T>, apply: (result: T) => void,
  ) => {
    if (requestRef.current) return;
    const controller = new AbortController();
    requestRef.current = controller;
    setPending(label);
    setError(null);
    try {
      const result = await request(controller.signal);
      if (!controller.signal.aborted) apply(result);
    } catch (caught) {
      if (controller.signal.aborted) return;
      setPlaying(false);
      setError({
        message: caught instanceof Error ? caught.message : "盲测操作失败，请重试。",
        conflict: caught instanceof ReplayRequestError && caught.status === 409,
      });
    } finally {
      if (requestRef.current === controller) {
        requestRef.current = null;
        setPending(null);
      }
    }
  }, []);

  useEffect(() => {
    if (seenDataRevision.current === dataRevision || pending || requestRef.current) return;
    seenDataRevision.current = dataRevision;
    if (!sessionId) return;
    // 补数后重新读取可用周期，保留当前图表视图和推进状态。
    if (symbol === BLIND_REPLAY_SOURCE || symbol === STRATEGY_REPLAY_SOURCE) {
      void run("refresh", (signal) => fetchReplaySession(symbol, sessionId, signal), setSession);
      return;
    }
    void run("refresh", (signal) => fetchReplayState(symbol, signal), (state) => {
      const saved = findSession(state, sessionId);
      if (saved) setSession(saved);
    });
  }, [dataRevision, pending, run, sessionId, symbol]);

  const enterSession = useCallback((saved: ReplaySession) => {
    setPlaying(false);
    setFocusedPeriod("daily");
    setSession(saved);
    setLoadVersion((previous) => previous + 1);
    setCatalog(null);
    setModalOpen(false);
    setError(null);
  }, []);

  const open = useCallback((mode: "setup" | "session" = "setup", sessionId?: string) => {
    setPlaying(false);
    setModalOpen(mode === "setup");
    if (symbol === STRATEGY_REPLAY_SOURCE || (symbol === BLIND_REPLAY_SOURCE && sessionId)) {
      if (sessionId) void run("load", (signal) => fetchReplaySession(symbol, sessionId, signal), enterSession);
      return;
    }
    void run("load", async (signal) => {
      if (symbol === BLIND_REPLAY_SOURCE) {
        // 设置弹窗挂载后立即关闭时，无需读取活动场次。
        await Promise.resolve();
        signal.throwIfAborted();
      }
      return fetchReplayState(symbol, signal);
    }, (state) => {
      const saved = sessionId
        ? findSession(state, sessionId)
        : mode === "session" ? state.active : null;
      if (saved) enterSession(saved);
      else setCatalog(state);
      if (sessionId && !saved) setError({ message: "该盲测场次已无法打开。", conflict: false });
    });
  }, [enterSession, run, symbol]);

  const close = () => {
    if (pending === "start") return;
    setModalOpen(false);
    setError(null);
  };

  const start = (input: ReplayStartInput, onStarted = enterSession) => {
    if (readOnly) return;
    void run("start", (signal) => startReplay(symbol, input, signal), onStarted);
  };

  const backToChooser = () => {
    setSession(null);
    open();
  };

  const refresh = () => {
    if (!session) {
      open();
      return;
    }
    if (symbol === BLIND_REPLAY_SOURCE || symbol === STRATEGY_REPLAY_SOURCE) {
      void run("refresh", (signal) => fetchReplaySession(symbol, session.id, signal), enterSession);
      return;
    }
    void run("refresh", (signal) => fetchReplayState(symbol, signal), (state) => {
      const saved = findSession(state, session.id);
      if (saved) {
        enterSession(saved);
      } else {
        setSession(null);
        setCatalog(state);
        setModalOpen(true);
      }
    });
  };

  const send = useCallback((label: Pending, input: ReplayAction, onSuccess?: (result: ReplaySession) => void) => {
    if (readOnly || session?.status !== "active") return;
    void run(label, (signal) => actOnReplay(symbol, session.id, {
      ...input, revision: session.revision, interval: period,
    }, signal), (result) => {
      setSession(result);
      if (result.status !== "active" || result.awaiting_deadline) setPlaying(false);
      onSuccess?.(result);
    });
  }, [period, readOnly, run, session, symbol]);

  const pause = useCallback(() => {
    window.clearTimeout(autoplayTimer.current);
    setPlaying(false);
  }, []);
  const advanceBySteps = useCallback(() => {
    if (!awaitingDeadline) send("advance", { action: "advance", steps: settings.steps });
  }, [awaitingDeadline, send, settings.steps]);

  const advance = useCallback(() => {
    pause();
    advanceBySteps();
  }, [advanceBySteps, pause]);

  const rewindDay = () => {
    if (!session?.can_rewind_day || pending || error?.conflict) return;
    pause();
    send("rewind", { action: "rewind_day" }, () => {
      setLoadVersion((previous) => previous + 1);
    });
  };

  const togglePlay = () => {
    if (playing) {
      pause();
    } else if (!readOnly && !pending && !error?.conflict && session?.status === "active" && !awaitingDeadline) {
      setError(null);
      setPlaying(true);
    }
  };

  const decide = (input: ReplayAction, onSuccess?: (result: ReplaySession) => void) => {
    if (!canDecide) return;
    pause();
    send("decision", input, onSuccess);
  };

  const updateCondition = (input: ConditionAction, onSuccess?: () => void) => {
    pause();
    send("condition", input, onSuccess);
  };

  const finish = (onFinished?: () => void) => {
    pause();
    send("finish", { action: "finish" }, onFinished);
  };

  const extend = () => {
    if (symbol !== BLIND_REPLAY_SOURCE || !session?.awaiting_deadline) return;
    pause();
    void run("extend", (signal) => extendBlindReplay(session.id, session.revision, signal), setSession);
  };

  const toggleReveal = () => {
    if (symbol !== BLIND_REPLAY_SOURCE || !session || session.status === "active") return;
    void run("refresh", (signal) => setBlindReplayReveal(session.id, session.revision, !session.identity, signal), enterSession);
  };

  useEffect(() => {
    if (!playing || pending || error || session?.status !== "active" || awaitingDeadline) {
      setPlaybackTiming(null);
      return;
    }
    const durationMs = settings.seconds * 1000;
    const started = performance.now();
    setPlaybackTiming({ durationMs, deadlineMs: started + durationMs });
    const timer = window.setTimeout(advanceBySteps, durationMs);
    autoplayTimer.current = timer;
    return () => window.clearTimeout(timer);
  }, [advanceBySteps, awaitingDeadline, error, pending, playing, session?.status, settings.seconds]);

  useEffect(() => {
    if (readOnly || session?.status !== "active" || modalOpen || awaitingDeadline) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.code !== "Space" || event.defaultPrevented || event.isComposing
        || event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return;
      if (event.target instanceof Element
        && event.target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return;
      const hasDialog = [...document.querySelectorAll<HTMLElement>('dialog[open], [role="dialog"]')]
        .some((dialog) => dialog.getClientRects().length > 0 && getComputedStyle(dialog).visibility !== "hidden");
      if (hasDialog) return;
      event.preventDefault();
      if (!event.repeat && !pending && !error?.conflict) advance();
    };
    const handleVisibility = () => { if (document.hidden) pause(); };
    window.addEventListener("keydown", handleKey);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("keydown", handleKey);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [advance, awaitingDeadline, error, modalOpen, pause, pending, readOnly, session?.status]);

  return {
    symbol, session, loadVersion, catalog, modalOpen, playing, playbackTiming, settings, pending, error,
    period, focusedPeriod, setFocusedPeriod, canDecide,
    open, close, resume: enterSession, start, backToChooser, refresh, togglePlay, pause, advance, decide, updateCondition,
    rewindDay, finish, extend, toggleReveal,
    dismissError: () => setError(null),
    setSeconds: (seconds: number) => {
      if (isValidSeconds(seconds)) setSettings((current) => ({ ...current, seconds }));
    },
    setSteps: (steps: number) => {
      if (isValidSteps(steps)) setSettings((current) => ({ ...current, steps }));
    },
  };
}

export type ReplayController = ReturnType<typeof useReplaySession>;
