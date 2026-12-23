"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createChart,
  createSeriesMarkers,
  CandlestickSeries,
  LineSeries,
  HistogramSeries,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
} from "lightweight-charts";
import { MousePointer2, Minus, TrendingUp, Bell, BellOff, BellRing, Trash2 } from "lucide-react";
import { AlertEditor } from "@/components/chart/alert-editor";
import { FIELD_LABELS, PRICE_FIELDS, comparatorOf, type StoredAlert } from "@/lib/alerts/rules";
import { ChartTradeWidget } from "@/components/trade/chart-trade-widget";
import { CandleReadoutPanel } from "@/components/chart/candle-readout";
import { buildReadout, indexAtTime, type ReadoutBar } from "@/lib/chart/readout";
import { movedPastThreshold, resolveDrawGesture } from "@/lib/chart/drawGesture";
import { etCrosshair, etTickMark } from "@/lib/chart/etTime";
import type { Bar, Timeframe } from "@/lib/types";
import {
  DEFAULT_VISIBLE_BARS,
  EXTENDED_HOURS_TFS,
  INTRADAY_TFS,
  TF_CANDLE_LABEL,
  TF_LABEL,
  TIMEFRAMES,
} from "@/lib/timeframe";
import { barSession, isExtended } from "@/lib/market/session";
import {
  sma,
  ema,
  bollinger,
  rsi,
  macd,
  psar,
  supertrend,
  vwap,
  donchian,
  stochastic,
  volumeBars,
  type Candle as CalcCandle,
} from "@/lib/indicators";
import { STRATEGY_MODE_LABELS, type StrategyModeId } from "@/lib/strategies/types";
import { IndicatorSettings } from "@/components/chart/indicator-settings";
import {
  DEFAULT_INDICATOR_PARAMS,
  effectiveParams,
  indicatorLabel,
  resolveChartIndicatorPrefs,
  type ChartOverlay,
  type ChartPreset,
  type ChartStudy,
  type IndicatorParams,
  type ParamIndicator,
} from "@/lib/chart/indicatorParams";
import { classifySeries } from "@/lib/strat/classify";
import { countElliott, countPoints } from "@/lib/strategies/elliottCount";
import { isIntradayChart, markersForTimeframe } from "@/lib/chart/planForTimeframe";
import { cn, parseJsonResponse } from "@/lib/utils";

export interface PriceMarker {
  price: number;
  label: string;
  kind: "entry" | "stop" | "target" | "structural";
}

// Protocol levels are reference lines, not data — they run translucent and
// dashed so a candle body crossing one stays fully readable underneath.
const MARKER_COLOR: Record<PriceMarker["kind"], string> = {
  entry: "rgba(37,99,235,0.35)",
  stop: "rgba(220,38,38,0.35)",
  target: "rgba(5,150,105,0.35)",
  structural: "rgba(148,163,184,0.35)",
};
/** lightweight-charts LineStyle: 0 solid, 2 dashed, 3 large-dashed, 4 dotted. */
const MARKER_LINE_STYLE = 2;

const DRAW_COLOR = "#a855f7"; // user-drawn trendlines / h-lines
const ALERT_COLOR = "#f59e0b";

// Regular-session candle colors; extended-hours prints are dimmed so they read
// as a distinct session at a glance.
const UP = "#059669";
const DOWN = "#dc2626";
const UP_EXT = "rgba(5,150,105,0.40)";
const DOWN_EXT = "rgba(220,38,38,0.40)";

/**
 * Best-effort, fire-and-forget sync of the chart's price alert to
 * /api/price-alerts (migration 0077) — durable, cross-device storage
 * alongside the existing localStorage copy this file already keeps for the
 * in-tab drag/crossing-detection experience. Never awaited by a caller and
 * never throws: a signed-out viewer, an offline tab, or a transient 5xx
 * must not disturb the local, already-working alert UX this augments.
 */
function syncPriceAlert(symbol: string, targetPrice: number): void {
  fetch("/api/price-alerts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ symbol, targetPrice }),
  }).catch(() => {
    /* best-effort — the local alert still works even if this fails */
  });
}

function formatAlertPrice(price: number): string {
  return price.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
}

function clearPersistedPriceAlert(symbol: string): void {
  fetch(`/api/price-alerts?symbol=${encodeURIComponent(symbol)}`, { method: "DELETE" }).catch(() => {
    /* best-effort */
  });
}

type Tool = "none" | "hline" | "trend";
type Point = { time: Time; price: number };
type Trendline = { a: Point; b: Point };

// Overlay indicators drawn in the main price pane.
// The ids are kept from before periods were configurable (Q2 item 6,
// lib/chart/indicatorParams.ts); the chip labels read the periods in force.
type Overlay = ChartOverlay;
// Study indicators drawn in their own pane below price.
type Study = ChartStudy;

// Colours only: each chip's label reads the periods in force (`indicatorLabel`).
const OVERLAY_META: Record<Overlay, { color: string }> = {
  sma20: { color: "#f59e0b" },
  sma50: { color: "#8b5cf6" },
  ema9: { color: "#06b6d4" },
  bb: { color: "#94a3b8" },
  // Neither is computed anywhere else in this codebase (AGENTS.md's
  // "PSAR/Supertrend" bullet — previously just a dormant optional-flip-count
  // hook in the Signal & Regime Engine). Same user-driven, display-only
  // carve-out as the rest of this chip strip: never wired into scoring, a
  // signal gate, or the trade plan — see the boundary comment on psar()/
  // supertrend() in lib/indicators.ts. Ungated for now by explicit project-
  // owner direction; the stated intent is to gate this behind the higher
  // tiers once it's confirmed working, so don't read "ungated" here as
  // settled the way the always-free SMA/EMA/RSI/MACD family is.
  psar: { color: "#eab308" },
  supertrend: { color: "#14b8a6" },
  // Added 2026-10-16 so every explain-the-math technique has its line on the
  // chart (AGENTS.md "Strategy Modes"). Display only, same carve-out as above.
  vwap: { color: "#ec4899" },
  donchian: { color: "#64748b" },
  // Added 2026-10-28 with the Elliott Wave mode: the latest count that keeps
  // Elliott's rules, drawn as a line through its labelled points. Display
  // only, same carve-out; the count is `lib/strategies/elliottCount.ts`, the
  // one the mode and its reading use.
  elliott: { color: "#8b5cf6" },
};
/**
 * What the chart switches on when a technique is chosen to explain the plan
 * (owner decision 2026-10-16: automatic). The bar-pattern technique has no
 * line; its per-bar labels stay behind their own tier opt-in.
 */
const EXPLAIN_CHART: Record<
  Exclude<StrategyModeId, "gsps">,
  { overlays: Overlay[]; studies: Study[] }
> = {
  psarSupertrend: { overlays: ["psar", "supertrend"], studies: [] },
  saraStrat: { overlays: [], studies: [] },
  maCrossover: { overlays: ["ema9", "sma20"], studies: [] },
  bollinger: { overlays: ["bb"], studies: [] },
  rsiReversal: { overlays: [], studies: ["rsi"] },
  macdMomentum: { overlays: [], studies: ["macd"] },
  vwap: { overlays: ["vwap"], studies: [] },
  stochastic: { overlays: [], studies: ["stoch"] },
  donchian: { overlays: ["donchian"], studies: [] },
  elliottWave: { overlays: ["elliott"], studies: [] },
};

/**
 * Studies that get a chip in the indicator strip. Volume is deliberately not
 * one of them: it is a reading of the same bars the chart already draws rather
 * than a derived indicator, so it sits with the other display switches
 * (extended hours, structural levels) where someone looking to turn it off
 * will actually look. The chip strip scrolls sideways on a phone, which is
 * where "Volume" spent most of its life off the edge of the screen.
 */
const CHIP_STUDIES: Study[] = ["rsi", "macd", "stoch"];

const MACD_LINE = "#2563eb";
const MACD_SIGNAL = "#f59e0b";

function isCryptoSym(sym: string): boolean {
  const known = ["BTC", "ETH", "SOL", "DOGE", "LTC", "AVAX", "LINK", "XRP", "BCH", "UNI"];
  const base = sym.toUpperCase().replace(/[-/]?USD[TC]?$/, "");
  return sym.includes("/") || known.includes(base);
}

function roundPrice(n: number): number {
  return n >= 100 ? Math.round(n * 100) / 100 : Math.round(n * 10000) / 10000;
}

type Candle = {
  time: Time;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  color?: string;
  wickColor?: string;
  extended?: boolean;
};

function paint(c: Candle): Candle {
  const up = c.close >= c.open;
  if (c.extended) {
    const col = up ? UP_EXT : DOWN_EXT;
    return { ...c, color: col, wickColor: col };
  }
  const col = up ? UP : DOWN;
  return { ...c, color: col, wickColor: col };
}

export function CandleChart({
  symbol,
  markers,
  livePrice,
  initialTimeframe = "1Day",
  enableTrading = false,
  saraMarkersUnlocked = false,
  explainMode = null,
  explainScriptId = null,
  intradayMarkers,
}: {
  symbol: string;
  /** The daily (Swing) plan's lines and the structural levels. */
  markers: PriceMarker[];
  /**
   * The intraday alert's plan lines. When given (even empty), an intraday
   * timeframe draws these in place of the daily plan's, so the timeframe
   * buttons switch between Swing and Intraday (`lib/chart/planForTimeframe.ts`).
   * Left out (the public chart, the onboarding snapshot), every timeframe draws
   * `markers`.
   */
  intradayMarkers?: PriceMarker[];
  livePrice?: number | null;
  initialTimeframe?: Timeframe;
  /** Show the Buy/Sell overlay + live P/L drawer. Off on the public chart. */
  enableTrading?: boolean;
  /**
   * `hasFeature(tier, "sara_sniper_chart_markers")` from the caller — the
   * System Mastery-tier opt-in for the STRAT reversal-pattern taxonomy's
   * per-bar (1/2U/2D/3) labels on the chart itself. Off by default so a
   * caller that doesn't pass a tier (the public chart, the onboarding
   * snapshot) never shows it.
   */
  saraMarkersUnlocked?: boolean;
  /**
   * The technique chosen on the order ticket to explain GSPS's plan. Its lines
   * switch on automatically (owner decision 2026-10-16); the person can still
   * switch them off. Never changes the plan's own lines.
   */
  explainMode?: StrategyModeId | null;
  /** A custom script chosen on the order ticket: its lines plot the same way. */
  explainScriptId?: string | null;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const seriesMarkersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const lastBarRef = useRef<Candle | null>(null);
  const allBarsRef = useRef<Candle[]>([]);
  const [timeframe, setTimeframe] = useState<Timeframe>(initialTimeframe);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [errorMsg, setErrorMsg] = useState("");
  // Structural (Gann/harmonic) levels and entry/stop/target levels both draw
  // in-pane title labels that stack up and cover the candles on a phone-sized
  // chart, so they start off and are opt-in rather than opt-out.
  const [showGann, setShowGann] = useState(false);
  const [showLevels, setShowLevels] = useState(false);
  // The STRAT reversal-pattern taxonomy's per-bar labels — System
  // Mastery-tier opt-in, off by default even when unlocked (same reasoning
  // as showGann/showLevels above: a label on every bar covers the candles
  // unless someone asks for it).
  const [showSara, setShowSara] = useState(false);
  const [showExtended, setShowExtended] = useState(true);
  // The docked per-candle stat panel. It is how you read a bar you cannot
  // hover on a phone, but it is painted over the price pane, so it defaults
  // off and stays easy to switch on when it's actually needed.
  const [showReadout, setShowReadout] = useState(false);
  const [candleData, setCandleData] = useState<Candle[]>([]);
  // Bars actually on screen (post extended-hours filter) — what the readout
  // panel indexes into, so a hidden bar can never be reported.
  const [shownBars, setShownBars] = useState<Candle[]>([]);
  // Epoch seconds of the bar under the crosshair; null when the pointer is off
  // the chart, where the readout falls back to the most recent bar.
  const [hoverTime, setHoverTime] = useState<number | null>(null);

  // ---- Indicator toggles
  // Volume is hidden by default to preserve screen space on mobile, but users
  // can enable it via the toggle chip below the timeframes.
  const [overlays, setOverlays] = useState<Set<Overlay>>(new Set());
  const [studies, setStudies] = useState<Set<Study>>(new Set());
  // Custom-script Strategy Modes chart hook (lib/strategies/custom/plot.ts,
  // docs/STRATEGY_MODES.md's "Custom-script / plugin system" section, Phase
  // 3). Reuses this same overlay-series rendering path (see the effect
  // below) rather than a new one. `customScripts` is server-resolved and
  // private to the signed-in user (`/api/strategy-plugins` is RLS- and
  // tier-scoped to the author) — an empty list means either no saved
  // scripts or a tier that can't author them, and the picker renders
  // nothing either way, same convention order-ticket.tsx uses.
  const [customScripts, setCustomScripts] = useState<{ id: string; name: string }[]>([]);
  const [selectedCustomScriptId, setSelectedCustomScriptId] = useState("");

  // Explain-the-math (AGENTS.md "Strategy Modes", 2026-10-16): when the order
  // ticket picks a technique or a script, its lines come on automatically. A
  // change of technique adds the new one's lines and leaves the rest as the
  // person set them.
  useEffect(() => {
    if (!explainMode || explainMode === "gsps") return;
    const want = EXPLAIN_CHART[explainMode];
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setOverlays((prev) =>
      want.overlays.every((o) => prev.has(o))
        ? prev
        : new Set([...prev, ...want.overlays]),
    );
    setStudies((prev) =>
      want.studies.every((o) => prev.has(o))
        ? prev
        : new Set([...prev, ...want.studies]),
    );
  }, [explainMode]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (explainScriptId) setSelectedCustomScriptId(explainScriptId);
  }, [explainScriptId]);

  // ---- Indicator periods and presets (Q2 item 6, lib/chart/indicatorParams.ts).
  // The member's own, from settings; the published periods when signed out or
  // the read fails. A technique chosen on the ticket draws its own lines on its
  // own periods, so a preset never changes what the technique shows.
  const [indicatorParams, setIndicatorParams] = useState<IndicatorParams>(DEFAULT_INDICATOR_PARAMS);
  const [presets, setPresets] = useState<ChartPreset[]>([]);
  const [showIndicatorSettings, setShowIndicatorSettings] = useState(false);
  const [indicatorSaving, setIndicatorSaving] = useState(false);
  const [indicatorMessage, setIndicatorMessage] = useState<string | null>(null);
  // Set once the member's settings are read; signed out, nothing is saved.
  const [canSaveIndicators, setCanSaveIndicators] = useState(false);
  useEffect(() => {
    let cancelled = false;
    fetch("/api/settings/chart-indicators")
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => {
        if (cancelled || !body) return;
        setCanSaveIndicators(true);
        const prefs = resolveChartIndicatorPrefs(body);
        setIndicatorParams(prefs.params);
        setPresets(prefs.presets);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  const techniqueKeys = useMemo(() => {
    const keys = new Set<ParamIndicator>();
    if (explainMode && explainMode !== "gsps") {
      const want = EXPLAIN_CHART[explainMode];
      for (const k of [...want.overlays, ...want.studies]) if (k in DEFAULT_INDICATOR_PARAMS) keys.add(k as ParamIndicator);
    }
    return keys;
  }, [explainMode]);
  const drawParams = useMemo(() => effectiveParams(indicatorParams, techniqueKeys), [indicatorParams, techniqueKeys]);
  const paramsKey = JSON.stringify(drawParams);
  const saveIndicatorPrefs = useCallback(async (body: unknown) => {
    setIndicatorSaving(true);
    setIndicatorMessage(null);
    try {
      const r = await fetch("/api/settings/chart-indicators", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = await r.json().catch(() => null);
      if (!r.ok) {
        setIndicatorMessage(
          (json && typeof json.error === "string" ? json.error : "Couldn't save.") + " The chart keeps these settings until you leave the page.",
        );
        return;
      }
      const prefs = resolveChartIndicatorPrefs(json);
      setPresets(prefs.presets);
    } catch {
      setIndicatorMessage("Couldn't save. The chart keeps these settings until you leave the page.");
    } finally {
      setIndicatorSaving(false);
    }
  }, []);
  const [customScriptSeries, setCustomScriptSeries] = useState<
    { label: string; points: { time: number; value: number }[] }[]
  >([]);

  // ---- Drawing tools + alert state
  const [tool, setTool] = useState<Tool>("none");
  const [hlines, setHlines] = useState<number[]>([]);
  const [trendlines, setTrendlines] = useState<Trendline[]>([]);
  const [pending, setPending] = useState<Point | null>(null);
  const [alertPrice, setAlertPrice] = useState<number | null>(null);
  const [alertHit, setAlertHit] = useState<string | null>(null);
  const [alertInput, setAlertInput] = useState("");
  // The last change to the alert line, so a slip of the finger or mouse can
  // be put back (owner, 2026-11-12: a saved SPY alert was dragged away by
  // accident while drawing, and its old price was gone).
  const [alertUndo, setAlertUndo] = useState<{ from: number; to: number | null } | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [ruleAlerts, setRuleAlerts] = useState<StoredAlert[]>([]);

  // Refs mirror state for use inside imperative chart event handlers.
  const toolRef = useRef<Tool>(tool);
  const pendingRef = useRef<Point | null>(pending);
  const alertRef = useRef<number | null>(alertPrice);
  const draggingRef = useRef(false);
  const dragFromRef = useRef<number | null>(null);
  const lastPriceRef = useRef<number | null>(null);
  // The delay the server's bars window applied (`/api/bars`), null until read.
  const [feedDelayMs, setFeedDelayMs] = useState<number | null>(null);
  const [simulated, setSimulated] = useState(false);
  useEffect(() => void (toolRef.current = tool), [tool]);
  useEffect(() => void (pendingRef.current = pending), [pending]);
  useEffect(() => void (alertRef.current = alertPrice), [alertPrice]);

  const crypto = isCryptoSym(symbol);
  const assetClass = crypto ? "crypto" : "us_equity";
  const intraday = INTRADAY_TFS.includes(timeframe);
  // Read by the crosshair's time label, which is set once when the chart is made.
  const intradayRef = useRef(intraday);
  useEffect(() => void (intradayRef.current = intraday), [intraday]);
  // All timeframes poll live — the last bar's close updates independently of
  // the chart's display period.
  const live = status === "ready";
  // Extended-hours shading only applies to stock timeframes whose candles sit
  // entirely inside one session (a 2H/4H bar straddles the open/close).
  const extendedApplies = !crypto && EXTENDED_HOURS_TFS.includes(timeframe);

  // Create the chart once.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const styles = getComputedStyle(document.documentElement);
    const chart = createChart(el, {
      autoSize: true,
      layout: {
        background: { color: "transparent" },
        textColor: styles.getPropertyValue("--muted").trim() || "#64748b",
        attributionLogo: false,
      },
      grid: {
        vertLines: { color: "rgba(148,163,184,0.12)" },
        horzLines: { color: "rgba(148,163,184,0.12)" },
      },
      rightPriceScale: { borderVisible: false },
      timeScale: {
        borderVisible: false,
        timeVisible: true,
        secondsVisible: false,
        // New York time, 12-hour clock, never the library's UTC default.
        tickMarkFormatter: (time: Time, tickMarkType: number) => etTickMark(time, tickMarkType),
      },
      localization: {
        timeFormatter: (time: Time) => etCrosshair(time, intradayRef.current),
      },
      crosshair: { mode: 0 },
    });

    const series = chart.addSeries(CandlestickSeries, {
      upColor: UP,
      downColor: DOWN,
      borderVisible: false,
      wickUpColor: UP,
      wickDownColor: DOWN,
      // The current price's line and axis box in the page's text colour, never
      // the last candle's green or red: next to a stop (red) or a target
      // (green) a coloured box reads as that level (owner, 2026-10-29).
      priceLineColor: styles.getPropertyValue("--foreground").trim() || "#0f172a",
    });

    chartRef.current = chart;
    seriesRef.current = series;

    // Drawing reads the pointer itself (the effect below), not the chart's
    // click, so it works the same with a finger as with a mouse.

    // Track which bar the crosshair is over. `time` is absent once the pointer
    // leaves the data area, which resets the readout to the latest bar.
    const onCrosshair = (param: { time?: Time }) => {
      setHoverTime(typeof param.time === "number" ? param.time : null);
    };
    chart.subscribeCrosshairMove(onCrosshair);

    return () => {
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      seriesMarkersRef.current = null;
    };
  }, []);

  // Push the current bar set (respecting the extended-hours toggle) to the series.
  const render = useCallback(
    (opts?: { keepView?: boolean }) => {
      const series = seriesRef.current;
      if (!series) return;
      const bars = extendedApplies && !showExtended
        ? allBarsRef.current.filter((b) => !b.extended)
        : allBarsRef.current;
      series.setData(bars);
      setShownBars(bars);
      lastBarRef.current = bars[bars.length - 1] ?? null;
      if (opts?.keepView) return;
      // Frame the most recent candles rather than the whole window, so deep
      // history stays available by panning without squashing what's on screen.
      const ts = chartRef.current?.timeScale();
      if (!ts) return;
      if (bars.length > DEFAULT_VISIBLE_BARS) {
        ts.setVisibleLogicalRange({ from: bars.length - DEFAULT_VISIBLE_BARS, to: bars.length - 1 });
      } else {
        ts.fitContent();
      }
    },
    [extendedApplies, showExtended],
  );

  // Load bars for the active timeframe.
  const loadBars = useCallback(
    async (opts?: { keepView?: boolean }) => {
      if (!opts?.keepView) setStatus("loading");
      try {
        const res = await fetch(`/api/bars?symbol=${encodeURIComponent(symbol)}&timeframe=${timeframe}`);
        const data = await parseJsonResponse<{ bars: Bar[]; feedDelayMs?: number; source?: string }>(res);
        if (!seriesRef.current) return;
        setSimulated(data.source === "synthetic");
        setFeedDelayMs(typeof data.feedDelayMs === "number" ? data.feedDelayMs : null);
        const candles = data.bars.map((b) =>
          paint({
            time: (new Date(b.t).getTime() / 1000) as Time,
            open: b.o,
            high: b.h,
            low: b.l,
            close: b.c,
            volume: b.v,
            // Only shade where a candle sits inside one session. A 1D+ bar is
            // stamped 00:00 UTC — 19:00 the previous day in ET — which the
            // session classifier would otherwise read as after-hours.
            extended: extendedApplies && isExtended(barSession(b.t, assetClass)),
          }),
        );
        allBarsRef.current = candles;
        setCandleData(candles);
        render(opts);
        setStatus("ready");
      } catch (err) {
        if (opts?.keepView) return; // background refresh failure — keep current chart
        setErrorMsg(err instanceof Error ? err.message : String(err));
        setStatus("error");
      }
    },
    [symbol, timeframe, assetClass, extendedApplies, render],
  );

  useEffect(() => {
    loadBars();
  }, [loadBars]);

  // Show clock time on the axis only where a candle is shorter than a day —
  // on 1D and up the time part is always midnight and just adds noise.
  useEffect(() => {
    chartRef.current?.applyOptions({
      timeScale: { timeVisible: intraday, secondsVisible: false },
    });
  }, [intraday]);

  // Reset drawings + load the persisted alert when the symbol changes.
  useEffect(() => {
    setHlines([]);
    setTrendlines([]);
    setPending(null);
    setTool("none");
    setAlertHit(null);
    setAlertUndo(null);
    let stored: number | null = null;
    try {
      const raw = localStorage.getItem(`gsps.alert.${symbol.toUpperCase()}`);
      stored = raw ? Number(raw) : null;
    } catch {
      /* localStorage unavailable */
    }
    setAlertPrice(stored && Number.isFinite(stored) ? stored : null);

    // No local copy (a different device/browser set this alert, or this
    // one's localStorage was cleared) — fall back to the durable,
    // cross-device copy. Best-effort and cancellable: a fast symbol switch
    // must not let a stale response for the previous symbol land after this
    // effect has already moved on.
    if (stored == null) {
      let cancelled = false;
      const thisSymbol = symbol.toUpperCase();
      fetch(`/api/price-alerts?symbol=${encodeURIComponent(thisSymbol)}`)
        .then((res) => (res.ok ? res.json() : null))
        .then((body: { alerts?: StoredAlert[] } | null) => {
          // The chart line's own row: the editor's alerts draw separately.
          const own = body?.alerts?.find((a) => (a.origin ?? "chart") === "chart" && !a.triggered);
          if (cancelled || !own) return;
          const price = Number(own.target_price);
          if (Number.isFinite(price)) {
            setAlertPrice(price);
            try {
              localStorage.setItem(`gsps.alert.${thisSymbol}`, String(price));
            } catch {
              /* ignore */
            }
          }
        })
        .catch(() => {
          /* signed out, offline, or transient — local-only alert experience stands */
        });
      return () => {
        cancelled = true;
      };
    }
  }, [symbol]);

  // Re-render (without refetch) when the extended-hours toggle flips.
  useEffect(() => {
    if (status === "ready") render({ keepView: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showExtended, status]);

  // Alert crossing detection against the live price.
  const checkAlertCross = useCallback((price: number) => {
    const a = alertRef.current;
    const prev = lastPriceRef.current;
    lastPriceRef.current = price;
    if (a == null || prev == null) return;
    const crossedUp = prev < a && price >= a;
    const crossedDown = prev > a && price <= a;
    if (crossedUp || crossedDown) {
      const msg = `Price ${crossedUp ? "rose through" : "fell through"} ${a}`;
      setAlertHit(msg);
      if (typeof Notification !== "undefined" && Notification.permission === "granted") {
        new Notification(`${symbol.toUpperCase()} alert`, { body: msg });
      }
    }
  }, [symbol]);

  // Live candle update: fold the polled live price (from the shared useLiveQuote
  // hook upstream) into the last bar, and check it against the price alert.
  useEffect(() => {
    if (status !== "ready" || typeof livePrice !== "number") return;
    const lb = lastBarRef.current;
    const series = seriesRef.current;
    if (!lb || !series) return;
    const updated = paint({
      ...lb,
      high: Math.max(lb.high, livePrice),
      low: Math.min(lb.low, livePrice),
      close: livePrice,
    });
    lastBarRef.current = updated;
    series.update(updated);
    // Keep the readout's copy of the forming bar in step with the series, so a
    // ticking close is reported rather than the close it had on load.
    setShownBars((prev) =>
      prev.length > 0 && prev[prev.length - 1].time === updated.time
        ? [...prev.slice(0, -1), updated]
        : prev,
    );
    checkAlertCross(livePrice);
  }, [livePrice, status, checkAlertCross]);

  // Periodic new-bar roll for intraday timeframes so a fresh candle appears.
  useEffect(() => {
    if (!live) return;
    const rollInterval = setInterval(() => loadBars({ keepView: true }), 30000);
    return () => clearInterval(rollInterval);
  }, [live, loadBars]);

  // ---- Draggable alert line: grab the line near its y-coordinate and drag.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const localY = (clientY: number) => clientY - el.getBoundingClientRect().top;
    const nearAlert = (y: number): boolean => {
      const a = alertRef.current;
      const s = seriesRef.current;
      if (a == null || !s) return false;
      const yc = s.priceToCoordinate(a);
      return yc != null && Math.abs(yc - y) < 7;
    };

    const onHover = (e: PointerEvent) => {
      if (draggingRef.current || toolRef.current !== "none" || e.pointerType === "touch") return;
      el.style.cursor = nearAlert(localY(e.clientY)) ? "ns-resize" : "";
    };
    const onDown = (e: PointerEvent) => {
      // A finger moves the alert through the price box beside the bell, never
      // by dragging: on a phone a press that meant to pan or draw lands on the
      // line too easily, and the move is saved at once.
      if (e.pointerType === "touch" || e.button > 0) return;
      if (toolRef.current !== "none" || !nearAlert(localY(e.clientY))) return;
      draggingRef.current = true;
      dragFromRef.current = alertRef.current;
      el.style.cursor = "ns-resize";
      e.stopPropagation();
      e.preventDefault();
    };
    const onMove = (e: PointerEvent) => {
      if (!draggingRef.current) return;
      const s = seriesRef.current;
      if (s) {
        const p = s.coordinateToPrice(localY(e.clientY));
        if (p != null && p > 0) setAlertPrice(roundPrice(p));
      }
      e.stopPropagation();
      e.preventDefault();
    };
    const onUp = () => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      el.style.cursor = "";
      const a = alertRef.current;
      try {
        if (a != null) localStorage.setItem(`gsps.alert.${symbol.toUpperCase()}`, String(a));
      } catch {
        /* ignore */
      }
      const from = dragFromRef.current;
      dragFromRef.current = null;
      if (a == null || a === from) return;
      if (from != null) setAlertUndo({ from, to: a });
      syncPriceAlert(symbol.toUpperCase(), a);
    };

    el.addEventListener("pointermove", onHover);
    el.addEventListener("pointerdown", onDown, true);
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
    return () => {
      el.removeEventListener("pointermove", onHover);
      el.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp, true);
    };
  }, [symbol]);

  // ---- Drawing with the pointer (mouse, pen or finger) while a tool is armed.
  // The chart doesn't pan or zoom meanwhile, so a press-and-drag draws a trend
  // line rather than scrolling, and two taps draw one however quickly they
  // come (lib/chart/drawGesture.ts).
  useEffect(() => {
    const chart = chartRef.current;
    const el = containerRef.current;
    if (!chart || !el || tool === "none") return;
    chart.applyOptions({ handleScroll: false, handleScale: false });
    el.style.touchAction = "none";
    el.style.cursor = "crosshair";

    const local = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const at = (x: number, y: number) => ({
      time: chartRef.current?.timeScale().coordinateToTime(x) ?? null,
      price: seriesRef.current?.coordinateToPrice(y) ?? null,
    });
    let down: { id: number; x: number; y: number } | null = null;
    let dragged = false;
    let preview: ISeriesApi<"Line"> | null = null;
    const clearPreview = () => {
      if (preview) chartRef.current?.removeSeries(preview);
      preview = null;
    };

    const onDown = (e: PointerEvent) => {
      if (e.button > 0 || down) return;
      const p = local(e);
      down = { id: e.pointerId, ...p };
      dragged = false;
      e.stopPropagation();
      e.preventDefault();
    };
    const onMove = (e: PointerEvent) => {
      if (!down || e.pointerId !== down.id) return;
      const p = local(e);
      if (!dragged && movedPastThreshold(p.x - down.x, p.y - down.y)) dragged = true;
      if (dragged && toolRef.current === "trend") {
        const a = at(down.x, down.y);
        const b = at(p.x, p.y);
        if (a.time != null && b.time != null && a.price != null && b.price != null && a.time !== b.time) {
          if (!preview) {
            preview = chart.addSeries(LineSeries, {
              color: DRAW_COLOR,
              lineWidth: 2,
              lineStyle: 2,
              priceLineVisible: false,
              lastValueVisible: false,
              crosshairMarkerVisible: false,
            });
          }
          preview.setData(
            [
              { time: a.time, value: a.price },
              { time: b.time, value: b.price },
            ].sort((x, y) => (x.time as number) - (y.time as number)),
          );
        }
      }
      e.stopPropagation();
      e.preventDefault();
    };
    const onUp = (e: PointerEvent) => {
      if (!down || e.pointerId !== down.id) return;
      const p = local(e);
      const start = down;
      down = null;
      clearPreview();
      const outcome = resolveDrawGesture({
        tool: toolRef.current,
        down: at(start.x, start.y),
        up: at(p.x, p.y),
        dragged,
        pending: pendingRef.current,
      });
      if (outcome.kind === "hline") {
        setHlines((prev) => [...prev, roundPrice(outcome.price)]);
        setTool("none");
      } else if (outcome.kind === "pending") {
        setPending(outcome.point);
      } else if (outcome.kind === "trend") {
        setTrendlines((prev) => [...prev, { a: outcome.a, b: outcome.b }]);
        setPending(null);
        setTool("none");
      }
      e.stopPropagation();
      e.preventDefault();
    };
    const onCancel = (e: PointerEvent) => {
      if (!down || e.pointerId !== down.id) return;
      down = null;
      clearPreview();
    };

    el.addEventListener("pointerdown", onDown, true);
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onCancel, true);
    return () => {
      el.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onCancel, true);
      clearPreview();
      el.style.touchAction = "";
      el.style.cursor = "";
      chartRef.current?.applyOptions({ handleScroll: true, handleScale: true });
    };
  }, [tool]);

  // Price-line overlays for scan markers. Structural (Gann/harmonic) levels
  // and entry/stop/target levels are each independently toggleable, since
  // both draw in-pane labels that can crowd out the candles.
  const planMarkers = useMemo(
    () => (intradayMarkers === undefined ? markers : markersForTimeframe(timeframe, markers, intradayMarkers)),
    [markers, intradayMarkers, timeframe],
  );
  const displayMarkers = useMemo(
    () =>
      planMarkers.filter((m) =>
        m.kind === "structural" ? showGann : showLevels,
      ),
    [showGann, showLevels, planMarkers],
  );
  useEffect(() => {
    const series = seriesRef.current;
    if (!series || status !== "ready") return;
    const lines = displayMarkers.map((m) =>
      series.createPriceLine({
        price: m.price,
        color: MARKER_COLOR[m.kind],
        lineWidth: 1,
        lineStyle: m.kind === "structural" ? 3 : MARKER_LINE_STYLE,
        axisLabelVisible: true,
        title: m.label,
      }),
    );
    return () => lines.forEach((l) => series.removePriceLine(l));
  }, [displayMarkers, status]);

  // User-drawn horizontal lines.
  useEffect(() => {
    const series = seriesRef.current;
    if (!series || status !== "ready") return;
    const lines: IPriceLine[] = hlines.map((price) =>
      series.createPriceLine({
        price,
        color: DRAW_COLOR,
        lineWidth: 1,
        lineStyle: 0,
        axisLabelVisible: true,
        title: "",
      }),
    );
    return () => lines.forEach((l) => series.removePriceLine(l));
  }, [hlines, status]);

  // User-drawn trendlines (each is a 2-point line series).
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || status !== "ready") return;
    const created: ISeriesApi<"Line">[] = trendlines.map((t) => {
      const s = chart.addSeries(LineSeries, {
        color: DRAW_COLOR,
        lineWidth: 2,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
      });
      const pts = [
        { time: t.a.time, value: t.a.price },
        { time: t.b.time, value: t.b.price },
      ].sort((x, y) => (x.time as number) - (y.time as number));
      s.setData(pts);
      return s;
    });
    return () => created.forEach((s) => chart.removeSeries(s));
  }, [trendlines, status]);

  // The alert price line.
  useEffect(() => {
    const series = seriesRef.current;
    if (!series || status !== "ready" || alertPrice == null) return;
    const line = series.createPriceLine({
      price: alertPrice,
      color: ALERT_COLOR,
      lineWidth: 2,
      lineStyle: 2,
      axisLabelVisible: true,
      title: "⏰ alert",
    });
    return () => series.removePriceLine(line);
  }, [alertPrice, status]);

  // The alert editor's waiting alerts on price fields, drawn dotted beside the
  // chart line, labelled with what they watch (lib/alerts/rules.ts).
  useEffect(() => {
    const series = seriesRef.current;
    if (!series || status !== "ready") return;
    const lines = ruleAlerts
      .filter((a) => a.origin === "editor" && !a.triggered && PRICE_FIELDS.has(a.field ?? "last"))
      .map((a) =>
        series.createPriceLine({
          price: Number(a.target_price),
          color: ALERT_COLOR,
          lineWidth: 1,
          lineStyle: 3,
          axisLabelVisible: true,
          title: `⏰ ${FIELD_LABELS[a.field ?? "last"]} ${comparatorOf(a)}`,
        }),
      );
    return () => lines.forEach((l) => series.removePriceLine(l));
  }, [ruleAlerts, status]);

  // Load the editor's alerts for this symbol (signed-in chart only).
  useEffect(() => {
    if (!enableTrading) return;
    let cancelled = false;
    fetch(`/api/price-alerts?symbol=${encodeURIComponent(symbol.toUpperCase())}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { alerts?: StoredAlert[] } | null) => {
        if (!cancelled) setRuleAlerts(body?.alerts ?? []);
      })
      .catch(() => {
        /* signed out or offline: no editor alerts drawn */
      });
    return () => {
      cancelled = true;
    };
  }, [symbol, enableTrading]);

  // Load the signed-in user's own saved custom scripts, if any — populates
  // the picker below only, same one-time-fetch convention
  // order-ticket.tsx's own customScripts state uses.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/strategy-plugins")
      .then((res) => (res.ok ? res.json() : { plugins: [] }))
      .then((body: { plugins?: { id: string; name: string; active: boolean }[] }) => {
        if (!cancelled) {
          setCustomScripts((body.plugins ?? []).filter((p) => p.active).map((p) => ({ id: p.id, name: p.name })));
        }
      })
      .catch(() => {
        if (!cancelled) setCustomScripts([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Re-evaluate the selected custom script against the current symbol/
  // timeframe. `lib/strategies/custom/plot.ts` supplies the referenced
  // indicator series; `/api/strategy-plugins/[id]/evaluate` zips them to
  // each bar's own timestamp so they line up on this chart's time axis
  // regardless of exactly which bars this fetch vs. the candle fetch
  // returned (see that route's own comment).
  useEffect(() => {
    if (!selectedCustomScriptId) {
      setCustomScriptSeries((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    let cancelled = false;
    fetch(
      `/api/strategy-plugins/${selectedCustomScriptId}/evaluate?symbol=${encodeURIComponent(symbol)}&timeframe=${timeframe}`,
    )
      .then((res) => (res.ok ? res.json() : { series: [] }))
      .then((body: { series?: typeof customScriptSeries }) => {
        if (!cancelled) setCustomScriptSeries(body.series ?? []);
      })
      .catch(() => {
        if (!cancelled) setCustomScriptSeries([]);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedCustomScriptId, symbol, timeframe]);

  // Plots the selected custom script's referenced indicator series, reusing
  // the exact same addLine/LineSeries pattern as the built-in overlay
  // effect just below (docs/STRATEGY_MODES.md's Phase 3 instruction: reuse
  // this rendering path rather than build a second one). A small fixed
  // palette cycles across a script's series since the DSL doesn't assign
  // its own colors.
  const CUSTOM_SERIES_COLORS = ["#f472b6", "#22d3ee", "#a3e635", "#fb923c", "#818cf8"];
  const customSeriesKey = customScriptSeries.map((s) => s.label).join(",");
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || status !== "ready" || customScriptSeries.length === 0) return;
    const created: ISeriesApi<"Line">[] = customScriptSeries.map((s, i) => {
      const line = chart.addSeries(LineSeries, {
        color: CUSTOM_SERIES_COLORS[i % CUSTOM_SERIES_COLORS.length],
        lineWidth: 2,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
        title: s.label,
      });
      line.setData(s.points.map((p) => ({ time: p.time as Time, value: p.value })));
      return line;
    });
    return () => created.forEach((s) => chart.removeSeries(s));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customSeriesKey, status]);

  // Indicator overlays in the main price pane (SMA/EMA/Bollinger).
  const calcCandles: CalcCandle[] = candleData.map((c) => ({
    time: c.time as number,
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    volume: c.volume,
  }));
  const overlayKey = [...overlays].sort().join(",");
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || status !== "ready" || calcCandles.length === 0) return;
    const created: ISeriesApi<"Line">[] = [];
    const addLine = (data: { time: number; value: number }[], color: string, width = 2, dashed = false) => {
      if (data.length === 0) return;
      const s = chart.addSeries(LineSeries, {
        color,
        lineWidth: width as 1 | 2 | 3 | 4,
        lineStyle: dashed ? 2 : 0,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
      });
      s.setData(data.map((d) => ({ time: d.time as Time, value: d.value })));
      created.push(s);
    };

    if (overlays.has("sma20")) addLine(sma(calcCandles, drawParams.sma20.period), OVERLAY_META.sma20.color);
    if (overlays.has("sma50")) addLine(sma(calcCandles, drawParams.sma50.period), OVERLAY_META.sma50.color);
    if (overlays.has("ema9")) addLine(ema(calcCandles, drawParams.ema9.period), OVERLAY_META.ema9.color);
    if (overlays.has("bb")) {
      const bb = bollinger(calcCandles, drawParams.bb.period, drawParams.bb.mult);
      addLine(bb.upper, OVERLAY_META.bb.color, 1, true);
      addLine(bb.middle, OVERLAY_META.bb.color, 1, false);
      addLine(bb.lower, OVERLAY_META.bb.color, 1, true);
    }

    // PSAR renders as dots (no connecting line) — the standard presentation,
    // and the one that actually reads as "stop level," not a trend line.
    if (overlays.has("psar")) {
      const points = psar(calcCandles, drawParams.psar.step, drawParams.psar.max);
      if (points.length > 0) {
        const s = chart.addSeries(LineSeries, {
          color: OVERLAY_META.psar.color,
          lineVisible: false,
          pointMarkersVisible: true,
          pointMarkersRadius: 2,
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
        });
        s.setData(points.map((p) => ({ time: p.time as Time, value: p.value })));
        created.push(s);
      }
    }

    // Supertrend flips between acting as support (uptrend) and resistance
    // (downtrend), so it's drawn as separate green/red runs rather than one
    // line — a single color would hide the flip the indicator exists to show.
    if (overlays.has("supertrend")) {
      const points = supertrend(calcCandles, drawParams.supertrend.period, drawParams.supertrend.multiplier);
      let run: { time: number; value: number }[] = [];
      let runTrend: "up" | "down" | null = null;
      const flushRun = () => {
        if (run.length > 0) addLine(run, runTrend === "up" ? "#059669" : "#dc2626");
        run = [];
      };
      for (const p of points) {
        if (p.trend !== runTrend) {
          flushRun();
          runTrend = p.trend;
        }
        run.push({ time: p.time, value: p.value });
      }
      flushRun();
    }

    if (overlays.has("vwap"))
      addLine(vwap(calcCandles), OVERLAY_META.vwap.color);
    if (overlays.has("donchian")) {
      const ch = donchian(calcCandles, drawParams.donchian.period);
      addLine(ch.upper, OVERLAY_META.donchian.color, 1, true);
      addLine(ch.lower, OVERLAY_META.donchian.color, 1, true);
    }
    if (overlays.has("elliott")) {
      const bars: Bar[] = calcCandles.map((c) => ({
        t: new Date((c.time as number) * 1000).toISOString(),
        o: c.open,
        h: c.high,
        l: c.low,
        c: c.close,
        v: c.volume ?? 0,
      }));
      const points = countPoints(countElliott(bars));
      if (points.length >= 2) {
        const s = chart.addSeries(LineSeries, {
          color: OVERLAY_META.elliott.color,
          lineWidth: 2,
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
        });
        s.setData(points.map((p) => ({ time: calcCandles[p.index].time as Time, value: p.price })));
        createSeriesMarkers(
          s,
          points.map((p) => ({
            time: calcCandles[p.index].time as Time,
            position: p.kind === "high" ? ("aboveBar" as const) : ("belowBar" as const),
            color: OVERLAY_META.elliott.color,
            shape: "circle" as const,
            text: p.text,
            size: 0,
          })),
        );
        created.push(s);
      }
    }

    return () => created.forEach((s) => chart.removeSeries(s));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overlayKey, paramsKey, candleData, status]);

  /**
   * The STRAT reversal-pattern taxonomy's per-bar labels — `1` (inside),
   * `2U`/`2D` (directional), `3` (outside), from `lib/strat/classify.ts`'s
   * `classifySeries`. The same classifier `lib/strat/patterns.ts` runs to arm
   * a bar-sequence pattern, so a candle labeled `2D` here is exactly the bar
   * a "failed-push reversal" pattern description elsewhere on the page would
   * call "the down bar" — one classifier, two presentations, per AGENTS.md's
   * cross-platform consistency principle. This is the reference-only display
   * this taxonomy keeps (see AGENTS.md's "Audit outcomes"); it never decides
   * the trade plan drawn by the Trade levels / structural-level overlays
   * above.
   */
  useEffect(() => {
    const series = seriesRef.current;
    if (!series || status !== "ready") return;
    if (!showSara || !saraMarkersUnlocked || calcCandles.length < 2) {
      seriesMarkersRef.current?.setMarkers([]);
      return;
    }

    const bars: Bar[] = calcCandles.map((c) => ({
      t: new Date((c.time as number) * 1000).toISOString(),
      o: c.open,
      h: c.high,
      l: c.low,
      c: c.close,
      v: c.volume ?? 0,
    }));
    const states = classifySeries(bars); // states[i] classifies bars[i + 1]

    const stratMarkers: SeriesMarker<Time>[] = states.map((s, i) => {
      const above = s === "2U" || s === "3";
      const marker: SeriesMarker<Time> = {
        time: candleData[i + 1].time,
        position: above ? "aboveBar" : "belowBar",
        color: s === "1" ? "#94a3b8" : s === "3" ? "#a855f7" : s === "2U" ? "#059669" : "#dc2626",
        shape: "circle",
        text: s,
        size: 0,
      };
      return marker;
    });

    if (!seriesMarkersRef.current) {
      seriesMarkersRef.current = createSeriesMarkers(series, stratMarkers);
    } else {
      seriesMarkersRef.current.setMarkers(stratMarkers);
    }

    return () => {
      seriesMarkersRef.current?.setMarkers([]);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showSara, saraMarkersUnlocked, candleData, status]);

  // Study panes below price (Volume, RSI) — each in its own pane.
  const studyKey = [...studies].sort().join(",");
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || status !== "ready" || calcCandles.length === 0) return;
    const created: ISeriesApi<"Histogram" | "Line">[] = [];
    let paneIndex = 1;

    if (studies.has("volume")) {
      const vol = chart.addSeries(
        HistogramSeries,
        { priceFormat: { type: "volume" }, priceLineVisible: false, lastValueVisible: false },
        paneIndex,
      );
      vol.setData(volumeBars(calcCandles).map((v) => ({ time: v.time as Time, value: v.value, color: v.color })));
      created.push(vol);
      paneIndex += 1;
    }
    if (studies.has("rsi")) {
      const line = chart.addSeries(
        LineSeries,
        { color: "#6366f1", lineWidth: 1, priceLineVisible: false, lastValueVisible: true },
        paneIndex,
      );
      line.setData(rsi(calcCandles, drawParams.rsi.period).map((d) => ({ time: d.time as Time, value: d.value })));
      line.createPriceLine({ price: 70, color: "#dc2626", lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: "70" });
      line.createPriceLine({ price: 30, color: "#059669", lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: "30" });
      created.push(line);
      paneIndex += 1;
    }
    if (studies.has("macd")) {
      const m = macd(calcCandles, drawParams.macd.fast, drawParams.macd.slow, drawParams.macd.signal);
      // Histogram first so the MACD/signal lines draw over the bars.
      const hist = chart.addSeries(
        HistogramSeries,
        { priceLineVisible: false, lastValueVisible: false },
        paneIndex,
      );
      hist.setData(m.histogram.map((h) => ({ time: h.time as Time, value: h.value, color: h.color })));
      created.push(hist);

      const macdLine = chart.addSeries(
        LineSeries,
        { color: MACD_LINE, lineWidth: 2, priceLineVisible: false, lastValueVisible: true },
        paneIndex,
      );
      macdLine.setData(m.macd.map((d) => ({ time: d.time as Time, value: d.value })));
      created.push(macdLine);

      const signalLine = chart.addSeries(
        LineSeries,
        { color: MACD_SIGNAL, lineWidth: 1, priceLineVisible: false, lastValueVisible: true },
        paneIndex,
      );
      signalLine.setData(m.signal.map((d) => ({ time: d.time as Time, value: d.value })));
      // Zero line — the crossover that matters on MACD.
      signalLine.createPriceLine({
        price: 0,
        color: "rgba(148,163,184,0.5)",
        lineWidth: 1,
        lineStyle: 2,
        axisLabelVisible: false,
        title: "",
      });
      created.push(signalLine);
      paneIndex += 1;
    }
    if (studies.has("stoch")) {
      const st = stochastic(calcCandles, drawParams.stoch.period, drawParams.stoch.k, drawParams.stoch.d);
      const k = chart.addSeries(
        LineSeries,
        {
          color: MACD_LINE,
          lineWidth: 2,
          priceLineVisible: false,
          lastValueVisible: true,
        },
        paneIndex,
      );
      k.setData(st.k.map((d) => ({ time: d.time as Time, value: d.value })));
      k.createPriceLine({
        price: 80,
        color: "#dc2626",
        lineWidth: 1,
        lineStyle: 2,
        axisLabelVisible: true,
        title: "80",
      });
      k.createPriceLine({
        price: 20,
        color: "#059669",
        lineWidth: 1,
        lineStyle: 2,
        axisLabelVisible: true,
        title: "20",
      });
      created.push(k);
      const d = chart.addSeries(
        LineSeries,
        {
          color: MACD_SIGNAL,
          lineWidth: 1,
          priceLineVisible: false,
          lastValueVisible: true,
        },
        paneIndex,
      );
      d.setData(st.d.map((p) => ({ time: p.time as Time, value: p.value })));
      created.push(d);
      paneIndex += 1;
    }

    return () => created.forEach((s) => chart.removeSeries(s));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [studyKey, paramsKey, candleData, status]);

  const toggleSet = <T,>(set: Set<T>, setSet: (s: Set<T>) => void, key: T) => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setSet(next);
  };

  // ---- Per-candle readout. Follows the crosshair; idles on the newest bar.
  const readoutBars: ReadoutBar[] = useMemo(
    () =>
      shownBars.map((c) => ({
        time: c.time as number,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
        extended: c.extended,
      })),
    [shownBars],
  );
  const readoutIndex = useMemo(() => {
    if (readoutBars.length === 0) return -1;
    if (hoverTime == null) return readoutBars.length - 1;
    const i = indexAtTime(readoutBars, hoverTime);
    // The crosshair can sit past the last bar in the whitespace to its right.
    return i === -1 ? readoutBars.length - 1 : i;
  }, [readoutBars, hoverTime]);
  const readout = useMemo(
    () => buildReadout(readoutBars, readoutIndex),
    [readoutBars, readoutIndex],
  );
  const readoutIsLatest = readoutIndex === readoutBars.length - 1;

  // The chart's plan and Gann lines, offered to the alert editor as levels.
  const alertLevels = useMemo(() => planMarkers.map((m) => ({ price: m.price, label: m.label })), [planMarkers]);
  const hasGann = planMarkers.some((m) => m.kind === "structural");
  const hasLevels = planMarkers.some((m) => m.kind !== "structural");
  // Which plan the lines belong to, said under the chart when the switch applies.
  const planNote =
    intradayMarkers === undefined
      ? null
      : isIntradayChart(timeframe)
        ? intradayMarkers.length > 0
          ? "Intraday chart: the lines are today's intraday alert levels. The daily (Swing) plan is on the Daily chart."
          : "Intraday chart: no intraday alert stands for this symbol, so no plan lines are drawn. The daily (Swing) plan is on the Daily chart."
        : "Daily chart: the lines are the daily (Swing) plan. Switch to an intraday timeframe, such as 15m or 1h, for today's intraday alert levels.";
  const hasDrawings = hlines.length > 0 || trendlines.length > 0 || pending != null;

  function toggleAlert() {
    if (alertPrice != null) {
      setAlertUndo({ from: alertPrice, to: null });
      setAlertPrice(null);
      setAlertHit(null);
      try {
        localStorage.removeItem(`gsps.alert.${symbol.toUpperCase()}`);
      } catch {
        /* ignore */
      }
      clearPersistedPriceAlert(symbol.toUpperCase());
      return;
    }
    const seed = lastBarRef.current?.close ?? markers[0]?.price ?? 0;
    const price = roundPrice(seed);
    setAlertUndo(null);
    setAlertPrice(price);
    try {
      if (typeof Notification !== "undefined" && Notification.permission === "default") {
        Notification.requestPermission();
      }
      localStorage.setItem(`gsps.alert.${symbol.toUpperCase()}`, String(price));
    } catch {
      /* ignore */
    }
    syncPriceAlert(symbol.toUpperCase(), price);
  }

  // Lets someone key in the exact tick they want rather than drag the line —
  // the drag gesture is imprecise on a phone, and some traders just know the
  // number they want.
  function setAlertAt(price: number) {
    if (!(price > 0)) return;
    const rounded = roundPrice(price);
    if (alertPrice != null && alertPrice !== rounded) setAlertUndo({ from: alertPrice, to: rounded });
    setAlertHit(null);
    setAlertPrice(rounded);
    try {
      if (typeof Notification !== "undefined" && Notification.permission === "default") {
        Notification.requestPermission();
      }
      localStorage.setItem(`gsps.alert.${symbol.toUpperCase()}`, String(rounded));
    } catch {
      /* ignore */
    }
    syncPriceAlert(symbol.toUpperCase(), rounded);
  }

  // Puts the alert line back where it was before its last move or removal.
  function undoAlertChange() {
    if (!alertUndo) return;
    const price = alertUndo.from;
    setAlertUndo(null);
    setAlertHit(null);
    setAlertPrice(price);
    try {
      localStorage.setItem(`gsps.alert.${symbol.toUpperCase()}`, String(price));
    } catch {
      /* ignore */
    }
    syncPriceAlert(symbol.toUpperCase(), price);
  }

  function clearDrawings() {
    setHlines([]);
    setTrendlines([]);
    setPending(null);
    setTool("none");
  }

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {/* Ten timeframes don't fit a phone; they scroll rather than wrap into
            three rows that push the chart below the fold. */}
        <div className="scroll-x no-scrollbar -mx-1 flex items-center gap-1 px-1">
          {TIMEFRAMES.map((tf) => (
            <button
              key={tf}
              onClick={() => setTimeframe(tf)}
              title={`${TF_CANDLE_LABEL[tf]} per candle`}
              aria-pressed={tf === timeframe}
              className={cn(
                "min-h-9 shrink-0 rounded-md px-2 py-1 text-xs font-medium cursor-pointer",
                tf === timeframe ? "bg-accent-soft text-accent" : "text-muted hover:text-foreground",
              )}
            >
              {TF_LABEL[tf]}
            </button>
          ))}
        </div>

        {/* Drawing toolbar */}
        <div className="flex shrink-0 items-center gap-0.5 border-l border-border pl-2">
          <ToolButton
            active={tool === "none"}
            onClick={() => {
              setTool("none");
              setPending(null);
            }}
            title="Cursor"
          >
            <MousePointer2 className="h-3.5 w-3.5" />
          </ToolButton>
          <ToolButton
            active={tool === "trend"}
            onClick={() => setTool(tool === "trend" ? "none" : "trend")}
            title="Trend line (drag, or tap two points)"
          >
            <TrendingUp className="h-3.5 w-3.5" />
          </ToolButton>
          <ToolButton
            active={tool === "hline"}
            onClick={() => setTool(tool === "hline" ? "none" : "hline")}
            title="Horizontal line (click a level)"
          >
            <Minus className="h-3.5 w-3.5" />
          </ToolButton>
          <ToolButton
            active={alertPrice != null}
            onClick={toggleAlert}
            title={alertPrice != null ? "Remove price alert" : "Add price alert (drag the line, or type an exact price)"}
          >
            {alertPrice != null ? <BellOff className="h-3.5 w-3.5" /> : <Bell className="h-3.5 w-3.5" />}
          </ToolButton>
          {alertPrice != null && (
            <form
              className="flex items-center gap-1"
              onSubmit={(e) => {
                e.preventDefault();
                const v = Number(alertInput);
                if (Number.isFinite(v) && v > 0) setAlertAt(v);
                setAlertInput("");
              }}
            >
              <input
                type="number"
                inputMode="decimal"
                step="any"
                min={0}
                placeholder={String(alertPrice)}
                value={alertInput}
                onChange={(e) => setAlertInput(e.target.value)}
                title="Type the exact price to trigger the alert at"
                className="h-7 w-20 rounded-md border border-border bg-background px-1.5 text-xs"
              />
            </form>
          )}
          {enableTrading && (
            <ToolButton
              active={ruleAlerts.some((a) => a.origin === "editor" && !a.triggered)}
              onClick={() => setEditorOpen(true)}
              title="Alert editor: Last, Bid, Ask, Mark, Close and more, or a level on the chart"
            >
              <BellRing className="h-3.5 w-3.5" />
            </ToolButton>
          )}
          {hasDrawings && (
            <ToolButton active={false} onClick={clearDrawings} title="Clear drawings">
              <Trash2 className="h-3.5 w-3.5" />
            </ToolButton>
          )}
        </div>

        {live && (
          <span className="flex items-center gap-1.5 text-xs font-medium text-bull">
            <span className="relative flex h-2 w-2">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-bull opacity-75" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-bull" />
            </span>
            LIVE
          </span>
        )}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 sm:ml-auto">
          {extendedApplies && (
            <label className="flex items-center gap-1.5 text-xs text-muted cursor-pointer">
              <input
                type="checkbox"
                checked={showExtended}
                onChange={(e) => setShowExtended(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
              Extended hours
            </label>
          )}
          {/*
           * The two things the chart draws besides the candles themselves, each
           * switchable. Both cost screen: the volume pane takes height from the
           * price pane, and the stat panel covers a corner of it.
           */}
          <label className="flex items-center gap-1.5 text-xs text-muted cursor-pointer">
            <input
              type="checkbox"
              checked={studies.has("volume")}
              onChange={() => toggleSet(studies, setStudies, "volume")}
              className="h-3.5 w-3.5 accent-[var(--accent)]"
            />
            Volume pane
          </label>
          <label className="flex items-center gap-1.5 text-xs text-muted cursor-pointer">
            <input
              type="checkbox"
              checked={showReadout}
              onChange={(e) => setShowReadout(e.target.checked)}
              className="h-3.5 w-3.5 accent-[var(--accent)]"
            />
            Candle stats
          </label>
          {hasLevels && (
            <label className="flex items-center gap-1.5 text-xs text-muted cursor-pointer">
              <input
                type="checkbox"
                checked={showLevels}
                onChange={(e) => setShowLevels(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
              Trade levels
            </label>
          )}
          {hasGann && (
            <label className="flex items-center gap-1.5 text-xs text-muted cursor-pointer">
              <input
                type="checkbox"
                checked={showGann}
                onChange={(e) => setShowGann(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
              Show structural levels
            </label>
          )}
          {saraMarkersUnlocked && (
            <label className="flex items-center gap-1.5 text-xs text-muted cursor-pointer">
              <input
                type="checkbox"
                checked={showSara}
                onChange={(e) => setShowSara(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
              Reversal-pattern bar labels
              <span className="text-[10px] text-muted/70">(reference only)</span>
            </label>
          )}
        </div>
      </div>

      {/* Indicator toggles */}
      <div className="scroll-x no-scrollbar -mx-1 flex items-center gap-1.5 px-1 sm:flex-wrap sm:overflow-visible">
        {(Object.keys(OVERLAY_META) as Overlay[]).map((k) => (
          <IndicatorChip
            key={k}
            label={indicatorLabel(k, drawParams)}
            color={OVERLAY_META[k].color}
            active={overlays.has(k)}
            onClick={() => toggleSet(overlays, setOverlays, k)}
          />
        ))}
        {CHIP_STUDIES.map((k) => (
          <IndicatorChip
            key={k}
            label={indicatorLabel(k, drawParams)}
            active={studies.has(k)}
            onClick={() => toggleSet(studies, setStudies, k)}
          />
        ))}
        <IndicatorChip
          label={showIndicatorSettings ? "Periods and presets ▴" : "Periods and presets ▾"}
          active={showIndicatorSettings}
          expanded={showIndicatorSettings}
          onClick={() => setShowIndicatorSettings((v) => !v)}
        />
        {customScripts.length > 0 && (
          <select
            className="min-h-8 rounded-md border px-2 py-1 text-xs bg-background"
            value={selectedCustomScriptId}
            onChange={(e) => setSelectedCustomScriptId(e.target.value)}
          >
            <option value="">My scripts: none</option>
            {customScripts.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        )}
      </div>

      {showIndicatorSettings && (
        <IndicatorSettings
          params={indicatorParams}
          presets={presets}
          overlays={overlays}
          studies={studies}
          techniqueKeys={techniqueKeys}
          techniqueName={explainMode && explainMode !== "gsps" ? STRATEGY_MODE_LABELS[explainMode] : null}
          saving={indicatorSaving}
          message={indicatorMessage}
          canSave={canSaveIndicators}
          onChangeParams={(next) => {
            setIndicatorParams(next);
            if (canSaveIndicators) void saveIndicatorPrefs({ params: next });
          }}
          onSavePreset={(name) =>
            void saveIndicatorPrefs({
              savePreset: { name, overlays: [...overlays], studies: [...studies], params: indicatorParams },
            })
          }
          onDeletePreset={(name) => void saveIndicatorPrefs({ deletePreset: name })}
          onLoadPreset={(preset) => {
            setOverlays(new Set(preset.overlays));
            setStudies(new Set(preset.studies));
            setIndicatorParams(preset.params);
            if (canSaveIndicators) void saveIndicatorPrefs({ params: preset.params });
          }}
        />
      )}

      {/* Contextual hint while a drawing tool is armed. */}
      {tool !== "none" && (
        <div className="text-xs text-accent">
          {tool === "hline"
            ? "Tap or click a price level to drop a horizontal line."
            : pending
              ? "Tap or click the second point to finish the trend line."
              : "Drag from one point to another, or tap or click two points, to draw the trend line."}
        </div>
      )}
      {enableTrading && (
        <AlertEditor
          open={editorOpen}
          onClose={() => setEditorOpen(false)}
          symbol={symbol}
          chartLevels={alertLevels}
          fallbackPrice={livePrice ?? readoutBars[readoutBars.length - 1]?.close ?? null}
          onAlertsChanged={setRuleAlerts}
          onChartLineRemoved={() => {
            setAlertPrice(null);
            setAlertHit(null);
            try {
              localStorage.removeItem(`gsps.alert.${symbol.toUpperCase()}`);
            } catch {
              /* ignore */
            }
          }}
        />
      )}
      {alertUndo && (
        <div className="flex flex-wrap items-center gap-2 rounded-md bg-accent/10 px-2.5 py-1 text-xs text-accent" role="status">
          <Bell className="h-3.5 w-3.5" />
          {alertUndo.to == null
            ? `Price alert at ${formatAlertPrice(alertUndo.from)} removed.`
            : `Price alert moved from ${formatAlertPrice(alertUndo.from)} to ${formatAlertPrice(alertUndo.to)}.`}
          <button className="cursor-pointer font-medium underline" onClick={undoAlertChange}>
            Undo
          </button>
          <button className="ml-auto cursor-pointer underline" onClick={() => setAlertUndo(null)}>
            dismiss
          </button>
        </div>
      )}
      {alertHit && (
        <div className="flex items-center gap-2 rounded-md bg-warn/10 px-2.5 py-1 text-xs text-warn">
          <Bell className="h-3.5 w-3.5" /> {alertHit}
          <button className="ml-auto cursor-pointer underline" onClick={() => setAlertHit(null)}>
            dismiss
          </button>
        </div>
      )}

      {/* Chart height tracks the device: tall enough to read structure on a
          phone without pushing the order ticket off-screen, and taller on a
          desktop where the vertical space is free. */}
      <div className="relative h-[300px] w-full min-w-0 sm:h-[360px] lg:h-[420px] 2xl:h-[520px]">
        <div ref={containerRef} className="absolute inset-0" />
        {/* Per-candle readout. Docked top-left, dropped below the Buy/Sell bar
            when the trade overlay owns that corner. */}
        {status === "ready" && showReadout && (
          <div
            className={cn(
              "pointer-events-none absolute left-2 z-10",
              enableTrading ? "top-13" : "top-2",
            )}
          >
            <CandleReadoutPanel
              readout={readout}
              timeframeLabel={TF_LABEL[timeframe]}
              live={live && readoutIsLatest}
            />
          </div>
        )}
        {/* Trade overlay lives inside the canvas box so its panels stay tethered
            to the chart. Pointer events are re-enabled per child so the wrapper
            never swallows chart drags. */}
        {enableTrading && (
          <div className="pointer-events-none absolute inset-0">
            <ChartTradeWidget symbol={symbol} livePrice={livePrice} />
          </div>
        )}
        {status === "loading" && (
          <div className="absolute inset-0 flex items-center justify-center text-sm text-muted">
            Loading chart…
          </div>
        )}
        {status === "error" && (
          <div className="absolute inset-0 flex items-center justify-center text-sm text-bear">
            {errorMsg}
          </div>
        )}
      </div>

      {/* Plain-English glossary for the toggles above — a first-time viewer
          shouldn't need to leave the chart to know what a switch does. */}
      <div className="grid grid-cols-1 gap-x-4 gap-y-1 text-xs text-muted/90 sm:grid-cols-2 lg:grid-cols-3">
        <p><span className="font-medium text-foreground/70">Trade levels</span> — the entry, stop-loss, and profit-target lines from the current trade plan: the daily (Swing) plan on daily and longer charts, today&rsquo;s intraday alert on intraday charts.</p>
        <p><span className="font-medium text-foreground/70">Candle stats</span> — a small readout of the OHLC (Open, High, Low, Close — the four prices that make up one candle) and volume for whichever candle you&rsquo;re hovering (or the latest one).</p>
        <p><span className="font-medium text-foreground/70">Structure levels</span> — support/resistance zones the engine detected from prior price structure, not a live trade plan.</p>
        <p><span className="font-medium text-foreground/70">Volume pane</span> — a bar chart of shares/contracts traded per candle, shown below the price chart.</p>
        {extendedApplies && (
          <p><span className="font-medium text-foreground/70">Extended hours</span> — includes pre-market and after-hours candles, dimmed so they&rsquo;re easy to tell apart from regular-session trading.</p>
        )}
      </div>

      {planNote && (
        <p className="text-xs text-muted" data-testid="chart-plan-note">
          {planNote}
        </p>
      )}

      {/* Legend — explains the lines cluttering the right edge. */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
        <span className="font-medium text-foreground/70">
          1 candle = {TF_CANDLE_LABEL[timeframe]}
        </span>
        <LegendItem color="#2563eb" dashed label="Entry" />
        <LegendItem color="#dc2626" dashed label="Stop loss (SL)" />
        <LegendItem color="#059669" dashed label="TP1 & MTP (profit targets)" />
        <LegendItem color="#94a3b8" dashed label="Structural levels (support/resistance zones)" />
        {extendedApplies && <LegendItem color="rgba(5,150,105,0.40)" label="Extended-hours candles (dimmed)" solidBlock />}
        {alertPrice != null && <LegendItem color={ALERT_COLOR} dashed label="Price alert (drag the line, or type a price above)" />}
        {hasDrawings && <LegendItem color={DRAW_COLOR} label="Your drawings" />}
        <span className="text-muted/80">
          {simulated
            ? "Simulated candles: no market feed is connected."
            : crypto
            ? "Crypto: live, up-to-the-second."
            : feedDelayMs === 0
              ? timeframe === "1Day"
                ? "Stocks: live candles from one exchange's feed. Daily volume is the whole market's; today's is an estimate until after the close."
                : "Stocks: live candles from one exchange's feed, so volume is that exchange's share and some minutes have no candle."
              : `Stocks: candles are ~${Math.round((feedDelayMs ?? 15 * 60_000) / 60_000)} min delayed on the data feed; last price ticks live.`}
        </span>
      </div>
    </div>
  );
}

function ToolButton({
  active,
  onClick,
  title,
  children,
}: {
  active: boolean;
  onClick: () => void;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      title={title}
      aria-label={title}
      className={cn(
        "flex h-7 w-7 items-center justify-center rounded-md cursor-pointer transition-colors",
        active ? "bg-accent-soft text-accent" : "text-muted hover:text-foreground hover:bg-border/50",
      )}
    >
      {children}
    </button>
  );
}

function IndicatorChip({
  label,
  color,
  active,
  expanded,
  onClick,
}: {
  label: string;
  color?: string;
  active: boolean;
  /** Set on a chip that opens a panel. */
  expanded?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      aria-expanded={expanded}
      className={cn(
        "flex min-h-9 shrink-0 items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium cursor-pointer transition-colors",
        active ? "border-accent bg-accent-soft text-accent" : "border-border text-muted hover:text-foreground",
      )}
    >
      {color && <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: color }} />}
      {label}
    </button>
  );
}

function LegendItem({
  color,
  label,
  dashed,
  solidBlock,
}: {
  color: string;
  label: string;
  dashed?: boolean;
  solidBlock?: boolean;
}) {
  return (
    <span className="flex items-center gap-1.5">
      {solidBlock ? (
        <span className="inline-block h-3 w-3 rounded-sm" style={{ background: color }} />
      ) : (
        <span
          className="inline-block h-0 w-4"
          style={{ borderTop: `2px ${dashed ? "dashed" : "solid"} ${color}` }}
        />
      )}
      {label}
    </span>
  );
}
