import Link from "next/link";
import type { DashboardStatus } from "@/lib/dashboard-status";

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The summary only sees the recent deploys the dashboard loads; say so. */
function basisLine(deployCount: number): string {
  if (deployCount === 0) return "No deploys yet.";
  return deployCount === 1 ? "No current failures in the last deploy." : `No current failures in the last ${deployCount} deploys.`;
}

/** Lead of the dashboard: answers "is anything wrong or running right now". */
export function StatusPanel({ status, deployCount, deviceCount }: { status: DashboardStatus; deployCount: number; deviceCount: number }) {
  const { level, issues, running, serversOnline, serversTotal, serversUnchecked } = status;
  const serversLine = `${serversOnline} of ${plural(serversTotal, "server", "servers")} online`;

  let title: string;
  let sub: string | null = null;
  let dot: string | null;
  if (level === "attention") {
    title = issues.length === 1 ? "1 item needs attention" : `${issues.length} items need attention`;
    // Red only for an offline server or a real failure, amber otherwise.
    dot = issues.some((i) => i.tone === "offline" || i.tone === "failed") ? "failed" : "warning";
  } else if (level === "running") {
    title = `${plural(running.length, "deploy", "deploys")} running`;
    dot = "running";
  } else if (level === "unchecked") {
    title = "No problems found";
    sub = `${serversLine}, ${serversUnchecked} status unknown. ${basisLine(deployCount)}`;
    dot = "unknown";
  } else if (level === "ok") {
    title = "All systems operational";
    sub = `${serversLine}. ${basisLine(deployCount)}`;
    dot = "online";
  } else if (deviceCount > 0) {
    // Devices are left out of this summary; say so instead of asking for a first server.
    title = "No servers to monitor";
    sub = `This summary covers servers only, not your ${deviceCount === 1 ? "device" : "devices"}.`;
    dot = null;
  } else {
    title = "Nothing to monitor yet";
    sub = "Add a server to see its status here.";
    dot = null;
  }

  return (
    <section className="card status-panel" aria-labelledby="dashboard-status-title" data-level={level}>
      <div className="status-panel-head">
        {dot && <span className={`status-dot status-dot-${dot}`} aria-hidden="true" />}
        <h2 id="dashboard-status-title" className="status-panel-title">{title}</h2>
      </div>
      {sub && <p className="status-panel-sub">{sub}</p>}
      {issues.length > 0 && (
        <ul className="status-list">
          {issues.map((i) => (
            <li key={i.key}>
              <Link href={i.href} className="status-row">
                <span className={`status-dot status-dot-${i.tone}`} aria-hidden="true" />
                <span className="status-row-subject">{i.subject}</span>{" "}
                <span>{i.detail}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {running.length > 0 && (
        <>
          {level === "attention" && <div className="status-list-label">Running now</div>}
          <ul className="status-list">
            {running.map((r) => (
              <li key={r.key}>
                <Link href="/deploys" className="status-row">
                  <span className="status-dot status-dot-running" aria-hidden="true" />
                  <span className="status-row-subject">{r.subject}</span>{" "}
                  <span>deploying</span>
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
