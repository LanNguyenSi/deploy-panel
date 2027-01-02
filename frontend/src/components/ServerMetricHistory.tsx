"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import { getServerMetrics, setServerAlerts, type MetricBucket, type MetricRange } from "@/lib/api";
import { useToast } from "@/components/Toast";

// The backend stores one sample per minute, so asking more often shows nothing new.
const REFRESH_MS = 60_000;

const RANGES: { value: MetricRange; label: string; text: string }[] = [
  { value: "24h", label: "24 hours", text: "last 24 hours" },
  { value: "7d", label: "7 days", text: "last 7 days" },
  { value: "30d", label: "30 days", text: "last 30 days" },
];

const SERIES = [
  { key: "cpuPercent", label: "CPU" },
  { key: "memoryPercent", label: "RAM" },
  { key: "diskPercent", label: "Disk" },
] as const;

type History = { bucketSeconds: number; buckets: MetricBucket[] };

/** CPU, RAM and disk of one server over time. `children` sits in the card header. */
export function ServerMetricHistory({ serverId, children }: { serverId: string; children?: ReactNode }) {
  const [range, setRange] = useState<MetricRange>("24h");
  // Keyed by server and range: an answer for another selection never shows.
  // `outdated`: the history shown is older than the last refresh, which failed.
  const [result, setResult] = useState<{ key: string; history: History | "failed"; outdated?: boolean } | null>(null);
  const key = `${serverId}:${range}`;

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The next refresh is planned after the answer, so requests never overlap.
    async function load() {
      let history: History | "failed";
      try {
        const data = await getServerMetrics(serverId, range);
        history = { bucketSeconds: data.bucketSeconds, buckets: data.buckets };
      } catch {
        history = "failed";
      }
      if (cancelled) return;
      const key = `${serverId}:${range}`;
      setResult((last) =>
        history === "failed" && last?.key === key && last.history !== "failed"
          ? { ...last, outdated: true }
          : { key, history },
      );
      timer = setTimeout(load, REFRESH_MS);
    }
    void load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [serverId, range]);

  const current = result?.key === key ? result : null;
  const history = current?.history ?? null;
  const rangeText = RANGES.find((r) => r.value === range)!.text;
  const empty =
    history !== null &&
    history !== "failed" &&
    history.buckets.every((b) => SERIES.every((s) => b[s.key] === null));

  return (
    <section
      className="card"
      aria-labelledby="metric-history-title"
      style={{ marginBottom: "var(--space-4)", padding: "var(--space-4) var(--space-5)" }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "var(--space-3)", marginBottom: "var(--space-3)" }}>
        <h2 id="metric-history-title" style={{ fontSize: "var(--text-md)", fontWeight: 600 }}>Resource history</h2>
        <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "var(--space-4)" }}>
          {children}
          <div className="filter-group" role="group" aria-label="History range">
            {RANGES.map((r) => (
              <button
                key={r.value}
                type="button"
                onClick={() => setRange(r.value)}
                className={`btn btn-sm ${range === r.value ? "btn-primary" : "btn-secondary"}`}
                aria-pressed={range === r.value}
              >
                {r.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {current?.outdated && (
        <p style={{ fontSize: "var(--text-sm)", color: "var(--warning-fg)", marginBottom: "var(--space-3)" }}>
          The last refresh failed, so this history may be out of date. It is tried again every minute.
        </p>
      )}

      {history === null ? (
        <div>
          <span className="sr-only">Loading resource history</span>
          <div className="skeleton" aria-hidden="true" style={{ height: 96 }} />
        </div>
      ) : history === "failed" ? (
        <p style={{ fontSize: "var(--text-sm)", color: "var(--muted)" }}>
          The resource history could not be loaded. It is tried again every minute.
        </p>
      ) : empty ? (
        <p style={{ fontSize: "var(--text-sm)", color: "var(--muted)" }}>No samples in the {rangeText} yet.</p>
      ) : (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 260px), 1fr))", gap: "var(--space-5)" }}>
            {SERIES.map((s) => (
              <MetricChart
                key={s.key}
                label={s.label}
                rangeText={rangeText}
                longRange={range !== "24h"}
                starts={history.buckets.map((b) => b.start)}
                values={history.buckets.map((b) => b[s.key])}
              />
            ))}
          </div>
          <p style={{ marginTop: "var(--space-3)", fontSize: "var(--text-xs)", color: "var(--muted)" }}>
            Each point is an average over {history.bucketSeconds / 60} minutes. A gap means there was no reading.
          </p>
        </>
      )}
    </section>
  );
}

const W = 1000;
const H = 100;
const PAD = 3;

const dayOf = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
const clockOf = (d: Date) => d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
const momentOf = (iso: string) => `${dayOf(new Date(iso))}, ${clockOf(new Date(iso))}`;

/** One path per unbroken run of readings; a single reading is a zero-length line, drawn as a dot. */
function runsOf(values: (number | null)[]): { d: string; single: boolean }[] {
  const runs: string[][] = [];
  let open = false;
  values.forEach((value, i) => {
    if (value === null) {
      open = false;
      return;
    }
    const x = values.length > 1 ? (i / (values.length - 1)) * W : W / 2;
    const y = PAD + (1 - value / 100) * (H - PAD * 2);
    if (!open) runs.push([]);
    open = true;
    runs[runs.length - 1].push(`${Number(x.toFixed(1))} ${Number(y.toFixed(1))}`);
  });
  return runs.map((points) => ({
    d: points.length === 1 ? `M ${points[0]} h 0` : `M ${points.join(" L ")}`,
    single: points.length === 1,
  }));
}

function MetricChart({ label, rangeText, longRange, starts, values }: {
  label: string;
  rangeText: string;
  longRange: boolean;
  starts: string[];
  values: (number | null)[];
}) {
  const latestAt = values.reduce<number>((found, v, i) => (v === null ? found : i), -1);
  const latest = values[latestAt] ?? null;
  const highest = latest === null ? null : Math.max(...values.filter((v): v is number => v !== null));
  const summary = latest === null
    ? "No readings"
    : `Latest ${Math.round(latest)}% (${momentOf(starts[latestAt])}), highest ${Math.round(highest!)}%`;

  // First, middle and last bucket: three labels fit a narrow screen.
  const ticks = [0, Math.floor((starts.length - 1) / 2), starts.length - 1].map((i) => new Date(starts[i]));
  const tickText = (d: Date, i: number) => (longRange ? dayOf(d) : i === 1 ? clockOf(d) : `${dayOf(d)}, ${clockOf(d)}`);

  return (
    <div data-testid={`chart-${label.toLowerCase()}`} style={{ minWidth: 0 }}>
      <h3 style={{ fontSize: "var(--text-sm)", fontWeight: 600, color: "var(--text-secondary)" }}>{label}</h3>
      <p aria-hidden="true" style={{ fontSize: "var(--text-xs)", color: "var(--muted)", marginBottom: "var(--space-2)" }}>{summary}</p>
      <div style={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr)", columnGap: "var(--space-2)", fontSize: "var(--text-xs)", color: "var(--muted)" }}>
        <div aria-hidden="true" style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", alignItems: "flex-end", height: 80, lineHeight: 1 }}>
          <span>100%</span>
          <span>0%</span>
        </div>
        <svg
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={`${label}, ${rangeText}: ${summary}`}
          // A reading in the first or last bucket sits on the edge; its dot may reach past it.
          style={{ width: "100%", height: 80, display: "block", overflow: "visible" }}
        >
          {[PAD, H / 2, H - PAD].map((y) => (
            <line key={y} x1="0" x2={W} y1={y} y2={y} stroke="var(--border)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
          ))}
          {runsOf(values).map((run) => (
            <path
              key={run.d}
              data-testid="chart-run"
              d={run.d}
              fill="none"
              stroke="var(--primary)"
              strokeWidth={run.single ? 4 : 2}
              strokeLinecap="round"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </svg>
        <span />
        <div aria-hidden="true" data-testid="chart-times" style={{ display: "flex", justifyContent: "space-between", gap: "var(--space-2)", whiteSpace: "nowrap" }}>
          {ticks.map((d, i) => (
            <span key={i}>{tickText(d, i)}</span>
          ))}
        </div>
      </div>
    </div>
  );
}

/** Turns one alert setting on and off; shows the stored value again when saving fails. */
export function AlertsSwitch({ serverId, stored, onStored, onSaving, label = "Alerts for this server", subject = "Alerts", hint, save = setServerAlerts }: {
  serverId: string;
  stored: boolean;
  onStored: (enabled: boolean) => void;
  onSaving: (saving: boolean) => void;
  label?: string;
  /** Names the setting in the messages: "<subject> turned on". */
  subject?: string;
  /** Said next to the switch and read out as its description. */
  hint?: string;
  save?: (serverId: string, enabled: boolean) => Promise<unknown>;
}) {
  // The value being saved; null when nothing is on its way.
  const [pending, setPending] = useState<boolean | null>(null);
  const { toast } = useToast();
  const hintId = useId();

  async function change(next: boolean) {
    if (pending !== null) return;
    setPending(next);
    onSaving(true);
    try {
      await save(serverId, next);
      onStored(next);
      toast(`${subject} turned ${next ? "on" : "off"}`, "success");
    } catch (err) {
      toast(`${subject} could not be changed, they are still ${stored ? "on" : "off"}: ${(err as Error).message}`, "error");
    } finally {
      onSaving(false);
      setPending(null);
    }
  }

  const control = (
    <label style={{ display: "flex", alignItems: "center", gap: "var(--space-2)", fontSize: "var(--text-sm)", color: "var(--text-secondary)", cursor: "pointer" }}>
      <input
        type="checkbox"
        role="switch"
        className="switch"
        checked={pending ?? stored}
        aria-busy={pending !== null}
        aria-describedby={hint ? hintId : undefined}
        onChange={(e) => void change(e.target.checked)}
      />
      {label}
    </label>
  );
  if (!hint) return control;
  return (
    <div style={{ display: "grid", gap: "var(--space-1)" }}>
      {control}
      <span id={hintId} style={{ fontSize: "var(--text-xs)", color: "var(--muted)" }}>{hint}</span>
    </div>
  );
}
