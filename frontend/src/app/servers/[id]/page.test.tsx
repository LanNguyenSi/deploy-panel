import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act, StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BULK_MAX_POLLS, BULK_POLL_MS } from "@/lib/bulk-deploy";
import { Providers } from "@/components/Providers";
import ServerDetailPage from "./page";

// This pins the exact regression the task fixes: agent-relay answers a
// blocked (or otherwise failed) rollback with HTTP 200 (the same
// convention as a blocked deploy), so the panel's fetch wrapper never
// throws — the old handleRollback toasted "Rollback triggered" success
// unconditionally. These tests click the real Rollback button through the
// real ConfirmDialog and assert the toast that lands in the DOM.

vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "srv-a" }),
}));

const mGetServer = vi.fn();
const mGetApps = vi.fn();
const mSyncServer = vi.fn();
const mRollbackApp = vi.fn();
const mDeployApp = vi.fn();
const mGetDeployStatus = vi.fn();
const mGetServerRelayStatus = vi.fn();
const mSelfUpdateServerRelay = vi.fn();
const mBulkDeploy = vi.fn();
const mGetAppsUpstream = vi.fn();
const mTagApp = vi.fn();
const mHideApp = vi.fn();
const mSetAppLiveUrl = vi.fn();
const mUpdateRelayImageStream = vi.fn();
const mReinstallRelayStream = vi.fn();
// Pending unless a test answers it; resetAllMocks returns to this, so no test reaches the real API.
const mGetServerMetrics = vi.fn((..._args: unknown[]): Promise<unknown> => new Promise(() => {}));
const mSetServerAlerts = vi.fn();
const mSetServerUnreachableAlert = vi.fn();
// Says nothing about the relay unless a test answers it.
const mGetServerSystem = vi.fn((..._args: unknown[]): Promise<unknown> => Promise.reject(new Error("no live reading")));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    getServer: (...args: unknown[]) => mGetServer(...args),
    getServerSystem: (...args: unknown[]) => mGetServerSystem(...args),
    getServerMetrics: (...args: unknown[]) => mGetServerMetrics(...args),
    setServerAlerts: (...args: unknown[]) => mSetServerAlerts(...args),
    setServerUnreachableAlert: (...args: unknown[]) => mSetServerUnreachableAlert(...args),
    getApps: (...args: unknown[]) => mGetApps(...args),
    syncServer: (...args: unknown[]) => mSyncServer(...args),
    rollbackApp: (...args: unknown[]) => mRollbackApp(...args),
    deployApp: (...args: unknown[]) => mDeployApp(...args),
    getDeployStatus: (...args: unknown[]) => mGetDeployStatus(...args),
    getServerRelayStatus: (...args: unknown[]) => mGetServerRelayStatus(...args),
    selfUpdateServerRelay: (...args: unknown[]) => mSelfUpdateServerRelay(...args),
    bulkDeploy: (...args: unknown[]) => mBulkDeploy(...args),
    getAppsUpstream: (...args: unknown[]) => mGetAppsUpstream(...args),
    tagApp: (...args: unknown[]) => mTagApp(...args),
    hideApp: (...args: unknown[]) => mHideApp(...args),
    setAppLiveUrl: (...args: unknown[]) => mSetAppLiveUrl(...args),
    updateRelayImageStream: (...args: unknown[]) => mUpdateRelayImageStream(...args),
    reinstallRelayStream: (...args: unknown[]) => mReinstallRelayStream(...args),
  };
});

// Keep the real dialogs: only capture the callbacks the page passes in,
// so the tests drive the real form and stream handling.
vi.mock("@/components/ServerUpdateImageDialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ServerUpdateImageDialog")>();
  return {
    ServerUpdateImageDialog: (props: any) => {
      (globalThis as any).__updateImageProps = props;
      return <actual.ServerUpdateImageDialog {...props} />;
    },
  };
});

vi.mock("@/components/ServerReinstallDialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ServerReinstallDialog")>();
  return {
    ServerReinstallDialog: (props: any) => {
      (globalThis as any).__reinstallProps = props;
      return <actual.ServerReinstallDialog {...props} />;
    },
  };
});

const SERVER = {
  server: {
    id: "srv-a",
    name: "srv-a",
    host: "1.2.3.4",
    status: "online",
    lastSeenAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    relayMode: null,
    hasHostKeyPinned: false,
    relayDir: null,
    relayComposeFile: null,
  },
};

const APPS = {
  apps: [
    {
      id: "app-a",
      serverId: "srv-a",
      name: "my-app",
      status: "healthy",
      health: null,
      tag: null,
      liveUrl: null,
      lastDeployAt: null,
      _count: { deploys: 3 },
    },
  ],
};

async function renderPage() {
  mGetServer.mockResolvedValue(SERVER);
  mGetApps.mockResolvedValue(APPS);
  mSyncServer.mockResolvedValue({ synced: true, apps: 1, created: 0, updated: 0 });

  const user = userEvent.setup();
  render(
    <Providers>
      <ServerDetailPage />
    </Providers>,
  );

  await screen.findByText("my-app");
  return user;
}

async function clickRollbackAndConfirm(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Rollback" }));
  const dialog = await screen.findByRole("dialog");
  await user.click(within(dialog).getByRole("button", { name: "Rollback" }));
}

// The polling blocks below use `vi.useFakeTimers()` without `shouldAdvanceTime`:
// the clock moves only when a test moves it. `waitFor`, `findBy` and `userEvent`
// hang there, because Testing Library drains through `setTimeout`, which is
// faked, and only advances jest's clock. So those blocks use `fireEvent`, the
// helpers below and direct assertions. The page arms each next bulk poll from an
// effect, which runs when an `act` scope closes: one step per bulk poll.
async function tick(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
}

async function flush() {
  await tick(0);
}

// Moves to the next scheduled timer, for the single deploy poll, whose delay
// changes: a fixed step would shift every later poll.
async function nextTimer() {
  await act(async () => {
    vi.advanceTimersToNextTimer();
  });
}

async function click(node: HTMLElement) {
  fireEvent.click(node);
  await flush();
}

// Runs after a failed test too. Reset, not clear: a queued one-time answer or a
// persistent implementation must not reach the next test.
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("ServerDetailPage — Rollback result surfacing", () => {
  it("blocked:true shows a short error toast naming only the failing check, not the full preflight message", async () => {
    const user = await renderPage();
    mRollbackApp.mockResolvedValueOnce({
      deploy: {
        id: "deploy-1",
        success: false,
        blocked: true,
        preflight: {
          passed: false,
          checks: [
            { name: "compose_bind_mount_sources_exist", passed: false, message: "bind mount source missing: /data/foo" },
          ],
        },
      },
    });

    await clickRollbackAndConfirm(user);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("compose_bind_mount_sources_exist");
    // The full per-check message goes to the preflight panel, not the
    // 4s-auto-dismiss toast (see the "opens the preflight panel" test below).
    expect(alert).not.toHaveTextContent("bind mount source missing: /data/foo");
    // Toast.tsx prefixes an error toast with "✗ " (success gets "✓ ") — this
    // is the DOM signal that pins the toast's severity, not just its text.
    // A mutant that keeps the error message but reports it via the success
    // variant flips this prefix without changing the
    // text assertions above, so this is required to catch it.
    expect(alert.textContent?.startsWith("✗ ")).toBe(true);
  });

  it("blocked:true opens the preflight panel with the full per-check details", async () => {
    const user = await renderPage();
    mRollbackApp.mockResolvedValueOnce({
      deploy: {
        id: "deploy-1",
        success: false,
        blocked: true,
        preflight: {
          passed: false,
          checks: [
            { name: "compose_bind_mount_sources_exist", passed: false, message: "bind mount source missing: /data/foo" },
          ],
        },
      },
    });

    await clickRollbackAndConfirm(user);

    await screen.findByText("Preflight Checks");
    expect(screen.getByText("compose_bind_mount_sources_exist")).toBeInTheDocument();
    expect(screen.getByText("bind mount source missing: /data/foo")).toBeInTheDocument();
    // A long key in a name or message wraps instead of widening the list.
    expect(screen.getByText("compose_bind_mount_sources_exist").parentElement).toHaveStyle({ overflowWrap: "anywhere" });
  });

  it("blocked:true still calls load() afterward (list refresh is not skipped)", async () => {
    const user = await renderPage();
    mRollbackApp.mockResolvedValueOnce({
      deploy: {
        id: "deploy-1",
        success: false,
        blocked: true,
        preflight: {
          passed: false,
          checks: [{ name: "compose_bind_mount_sources_exist", passed: false, message: "bind mount source missing: /data/foo" }],
        },
      },
    });
    mGetApps.mockClear();
    mGetServer.mockClear();

    await clickRollbackAndConfirm(user);

    await screen.findByRole("alert");
    await waitFor(() => expect(mGetApps).toHaveBeenCalled());
  });

  it("success:false (not blocked) shows an error toast, not a success toast (defensive: not currently emitted by agent-relay — non-preflight failures are HTTP 400 { error })", async () => {
    const user = await renderPage();
    mRollbackApp.mockResolvedValueOnce({
      deploy: { id: "deploy-1", success: false },
    });

    await clickRollbackAndConfirm(user);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Rollback failed");
    expect(alert.textContent?.startsWith("✗ ")).toBe(true);
  });

  it("success:true still shows the existing success toast (positive case unchanged)", async () => {
    const user = await renderPage();
    mRollbackApp.mockResolvedValueOnce({
      deploy: { id: "deploy-1", success: true, commitBefore: "abc", commitAfter: "def" },
    });

    await clickRollbackAndConfirm(user);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Rollback triggered");
    expect(alert.textContent?.startsWith("✓ ")).toBe(true);
  });

  it("names the relay's history warning in the rollback result", async () => {
    const user = await renderPage();
    mRollbackApp.mockResolvedValueOnce({
      deploy: { id: "deploy-1", success: true, historyWarning: "history entry for my-app was not saved (ENOSPC)" },
    });

    await clickRollbackAndConfirm(user);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Rollback triggered. History warning: history entry for my-app was not saved (ENOSPC)");
    expect(alert.textContent?.startsWith("✓ ")).toBe(true);
  });
});

// A failed deploy step's stored output (agent-relay rejection text or an
// SSE error) is otherwise invisible in the UI: PR #128 persists it on the
// step, but the panel only rendered step.name/status/durationMs, so a human
// saw a bare "failed" row with no reason. These tests pin that the step's
// output text now renders, and that steps without output are unaffected.
describe("ServerDetailPage - deploy step output", () => {
  async function clickDeployAndConfirm(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole("button", { name: "Deploy" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Deploy" }));
  }

  it("shows a failed step's stored output text, disclosure open by default", async () => {
    const user = await renderPage();
    mDeployApp.mockResolvedValueOnce({ deploy: { id: "deploy-1" } });
    mGetDeployStatus.mockResolvedValueOnce({
      deploy: {
        id: "deploy-1",
        status: "failure",
        log: JSON.stringify([
          {
            name: "docker-compose-up",
            status: "failure",
            durationMs: 1200,
            output: "relay rejected: 403 forbidden",
          },
        ]),
      },
    });

    await clickDeployAndConfirm(user);

    await screen.findByText("Deploy Progress");
    const outputText = await waitFor(
      () => screen.getByText("relay rejected: 403 forbidden"),
      { timeout: 3000 },
    );
    // The failed step's <details> must be open by default (no extra click)
    // so the failure reason is visible immediately.
    expect(outputText).toBeVisible();
    const details = outputText.closest("details");
    expect(details).not.toBeNull();
    expect(details).toHaveAttribute("open");
  });

  it("collapses a success step's output until the summary is clicked", async () => {
    const user = await renderPage();
    mDeployApp.mockResolvedValueOnce({ deploy: { id: "deploy-1" } });
    mGetDeployStatus.mockResolvedValueOnce({
      deploy: {
        id: "deploy-1",
        status: "success",
        log: JSON.stringify([
          {
            name: "docker-compose-up",
            status: "success",
            durationMs: 800,
            output: "up to date, nothing changed",
          },
        ]),
      },
    });

    await clickDeployAndConfirm(user);

    await screen.findByText("Deploy Progress");
    await waitFor(() => expect(screen.getByText("Output")).toBeInTheDocument(), {
      timeout: 3000,
    });
    const summary = screen.getByText("Output");
    const details = summary.closest("details") as HTMLDetailsElement;
    expect(details).not.toHaveAttribute("open");
    expect(screen.getByText("up to date, nothing changed")).not.toBeVisible();

    await user.click(summary);
    expect(details).toHaveAttribute("open");
    expect(screen.getByText("up to date, nothing changed")).toBeVisible();
  });

  it("renders a step without output as before (no output block)", async () => {
    const user = await renderPage();
    mDeployApp.mockResolvedValueOnce({ deploy: { id: "deploy-1" } });
    mGetDeployStatus.mockResolvedValueOnce({
      deploy: {
        id: "deploy-1",
        status: "success",
        log: JSON.stringify([
          { name: "docker-compose-up", status: "success", durationMs: 800 },
        ]),
      },
    });

    await clickDeployAndConfirm(user);

    await screen.findByText("Deploy Progress");
    const { container } = await waitFor(() => {
      expect(screen.getByText("docker-compose-up")).toBeInTheDocument();
      return { container: screen.getByText("docker-compose-up").closest("main") as HTMLElement };
    }, { timeout: 3000 });
    expect(screen.queryByText("Output")).not.toBeInTheDocument();
    expect(container.querySelectorAll("details").length).toBe(0);
  });

  it("renders an empty-string output as no output block at all", async () => {
    const user = await renderPage();
    mDeployApp.mockResolvedValueOnce({ deploy: { id: "deploy-1" } });
    mGetDeployStatus.mockResolvedValueOnce({
      deploy: {
        id: "deploy-1",
        status: "success",
        log: JSON.stringify([
          { name: "docker-compose-up", status: "success", durationMs: 800, output: "" },
        ]),
      },
    });

    await clickDeployAndConfirm(user);

    await screen.findByText("Deploy Progress");
    const { container } = await waitFor(() => {
      expect(screen.getByText("docker-compose-up")).toBeInTheDocument();
      return { container: screen.getByText("docker-compose-up").closest("main") as HTMLElement };
    }, { timeout: 3000 });
    expect(container.querySelectorAll("details").length).toBe(0);
  });

  it("puts long multi-line output inside the scrollable log-panel block", async () => {
    const user = await renderPage();
    const longOutput = Array.from({ length: 30 }, (_, i) => `line ${i}: something happened`).join("\n");
    mDeployApp.mockResolvedValueOnce({ deploy: { id: "deploy-1" } });
    mGetDeployStatus.mockResolvedValueOnce({
      deploy: {
        id: "deploy-1",
        status: "failure",
        log: JSON.stringify([
          { name: "docker-compose-up", status: "failure", durationMs: 800, output: longOutput },
        ]),
      },
    });

    await clickDeployAndConfirm(user);

    await screen.findByText("Deploy Progress");
    const pre = await waitFor(() => screen.getByText((_, el) => el?.tagName === "PRE" && el.textContent === longOutput), {
      timeout: 3000,
    });
    expect(pre).toHaveClass("log-panel");
    expect(pre).toHaveClass("deploy-step-output-pre");
  });

  it("malformed deploy log JSON renders no steps instead of throwing", async () => {
    const user = await renderPage();
    mDeployApp.mockResolvedValueOnce({ deploy: { id: "deploy-1" } });
    mGetDeployStatus.mockResolvedValueOnce({
      deploy: {
        id: "deploy-1",
        status: "failure",
        // Not an array: a defensive parse must fall back to no steps
        // rather than crashing the panel.
        log: JSON.stringify({ not: "an array" }),
      },
    });

    await clickDeployAndConfirm(user);

    await screen.findByText("Deploy Progress");
    await waitFor(() => expect(screen.queryByText("Output")).not.toBeInTheDocument());
  });
});

describe("ServerDetailPage - accessible names", () => {
  it("names each app's selection checkbox and tag select after the app", async () => {
    await renderPage();
    mGetServer.mockResolvedValue(SERVER);
    mGetApps.mockResolvedValue({
      apps: [APPS.apps[0], { ...APPS.apps[0], id: "app-b", name: "other-app" }],
    });
    // Re-render with two apps (checkboxes only show for more than one app).
    document.body.innerHTML = "";
    render(
      <Providers>
        <ServerDetailPage />
      </Providers>,
    );
    await screen.findByText("other-app");
    expect(screen.getByRole("checkbox", { name: "Select my-app" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Select other-app" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Deployment tag for my-app" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Deployment tag for other-app" })).toBeInTheDocument();
  });

  // The per-app checkboxes got a 24x24 box earlier; the Select all box of the
  // bulk bar kept only accentColor, so it stayed at the 13x13 native size.
  it("gives the Select all checkbox the same 24x24 box as the per-app ones", async () => {
    await renderPage();
    mGetServer.mockResolvedValue(SERVER);
    mGetApps.mockResolvedValue({
      apps: [APPS.apps[0], { ...APPS.apps[0], id: "app-b", name: "other-app" }],
    });
    // Re-render with two apps (the bulk bar only shows for more than one app).
    document.body.innerHTML = "";
    render(
      <Providers>
        <ServerDetailPage />
      </Providers>,
    );
    await screen.findByText("other-app");
    const selectAll = screen.getByRole("checkbox", { name: "Select all" });
    expect(selectAll).toHaveStyle({ width: "24px", height: "24px", margin: "0px", flexShrink: "0" });
  });

  it("gives the pin and URL glyph buttons aria-labels matching their titles and aria-pressed on the pin button", async () => {
    localStorage.clear();
    const user = await renderPage();

    const pin = screen.getByRole("button", { name: "Pin to dashboard" });
    expect(pin).toHaveAttribute("title", "Pin to dashboard");
    expect(pin).toHaveAttribute("aria-pressed", "false");

    const urlButton = screen.getByRole("button", { name: "Set live URL" });
    expect(urlButton).toHaveAttribute("title", "Set live URL");

    await user.click(pin);

    const pinned = screen.getByRole("button", { name: "Unpin from dashboard" });
    expect(pinned).toHaveAttribute("title", "Unpin from dashboard");
    expect(pinned).toHaveAttribute("aria-pressed", "true");

    localStorage.clear();
  });
});

describe("ServerDetailPage — relay outdated badge, one-click Update relay, and SSH fallback", () => {
  const OLD_SHA = "89b3f8b920be3ae58617395fddb4d73fe5138f72";
  const NEW_SHA = "6b2c7bb27d0db0f37b7abb9e3e8286cf44baa4a6";

  // StrictMode mounts, unmounts and mounts again: the first unmount must not
  // leave the page marked as left, or it never asks for the relay status.
  it("asks for the relay status in StrictMode too", async () => {
    mGetServer.mockResolvedValue(SERVER);
    mGetApps.mockResolvedValue(APPS);
    mSyncServer.mockResolvedValue({ synced: true, apps: 1, created: 0, updated: 0 });
    mGetServerRelayStatus.mockResolvedValue({
      relayRevision: OLD_SHA,
      latestRevision: NEW_SHA,
      relayOutdated: true,
      state: "outdated",
    });

    render(
      <StrictMode>
        <Providers>
          <ServerDetailPage />
        </Providers>
      </StrictMode>,
    );

    expect(await screen.findByTestId("relay-outdated-badge")).toBeInTheDocument();
    await waitFor(() => expect(mSyncServer).toHaveBeenCalled());
  });

  // The skipped second load under StrictMode must not start the sync
  // before the first load has answered, and the sync must start once.
  it("starts the first sync once, only after the first load finishes, under StrictMode", async () => {
    let resolveServer!: (v: unknown) => void;
    const serverPending = new Promise((r) => (resolveServer = r));
    mGetServer.mockResolvedValue(SERVER);
    mGetServer.mockReturnValueOnce(serverPending);
    mGetApps.mockResolvedValue(APPS);
    mSyncServer.mockResolvedValue({ synced: true, apps: 1, created: 0, updated: 0 });

    render(
      <StrictMode>
        <Providers>
          <ServerDetailPage />
        </Providers>
      </StrictMode>,
    );
    await act(async () => {});
    expect(mSyncServer).not.toHaveBeenCalled();

    await act(async () => {
      resolveServer(SERVER);
    });
    await waitFor(() => expect(mSyncServer).toHaveBeenCalledTimes(1));
  });

  it("renders '▲ Relay outdated (89b3f8b → 6b2c7bb)' when relayOutdated is true and updates via one click", async () => {
    mGetServerRelayStatus.mockResolvedValue({
      relayRevision: OLD_SHA,
      latestRevision: NEW_SHA,
      relayOutdated: true,
      state: "outdated",
    });
    mSelfUpdateServerRelay.mockResolvedValueOnce({
      status: "online",
      previousRevision: OLD_SHA,
      relayRevision: NEW_SHA,
      latestRevision: NEW_SHA,
      relayOutdated: false,
    });

    const user = await renderPage();

    const badge = await screen.findByTestId("relay-outdated-badge");
    expect(badge).toHaveTextContent("▲ Relay outdated (89b3f8b → 6b2c7bb)");

    await user.click(screen.getByRole("button", { name: "Update relay" }));
    await waitFor(() => expect(mSelfUpdateServerRelay).toHaveBeenCalledWith("srv-a"));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Relay updated (89b3f8b → 6b2c7bb)");
    expect(alert.textContent?.startsWith("✓ ")).toBe(true);
  });

  for (const [relayStatus, label] of [
    ["in_progress", "in progress"],
    ["unverified", "unverified"],
  ] as const) {
    it(`shows an info toast, not an error, when the relay's own record is ${relayStatus} (pending result)`, async () => {
      mGetServerRelayStatus.mockResolvedValue({
        relayRevision: OLD_SHA,
        latestRevision: NEW_SHA,
        relayOutdated: true,
        state: "outdated",
      });
      mSelfUpdateServerRelay.mockResolvedValueOnce({
        status: "pending",
        relayStatus,
        message: `relay says ${relayStatus}`,
        previousRevision: OLD_SHA,
        relayRevision: null,
        latestRevision: NEW_SHA,
        relayOutdated: null,
      });

      const user = await renderPage();
      await user.click(screen.getByRole("button", { name: "Update relay" }));

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(`Relay self-update pending: relay says ${relayStatus}`);
      expect(alert.textContent?.startsWith("✗ ")).toBe(false);
      expect(alert).not.toHaveTextContent("Relay updated");
    });
  }

  it("shows an error toast when selfUpdateServerRelay fails and keeps 'Update via SSH (fallback)' reachable", async () => {
    mGetServerRelayStatus.mockResolvedValue({
      relayRevision: OLD_SHA,
      latestRevision: NEW_SHA,
      relayOutdated: true,
      state: "outdated",
    });
    mSelfUpdateServerRelay.mockRejectedValueOnce(new Error("Relay is currently busy with a deploy"));

    const user = await renderPage();
    await user.click(screen.getByRole("button", { name: "Update relay" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Relay self-update failed: Relay is currently busy with a deploy");
    expect(alert.textContent?.startsWith("✗ ")).toBe(true);

    await user.click(screen.getByRole("button", { name: "Update via SSH (fallback)" }));
    expect(
      await screen.findByRole("dialog", { name: /Update relay image on srv-a/i }),
    ).toBeInTheDocument();
  });
});

describe("ServerDetailPage - blocked deploys", () => {
  const BLOCKED_STEPS = [
    { name: "disk", kind: "preflight-check", status: "failure", durationMs: 0, message: "disk almost full", output: "disk almost full", critical: true },
  ];

  async function clickDeployAndConfirm(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole("button", { name: "Deploy" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Deploy" }));
  }

  async function renderTwoApps() {
    mGetServer.mockResolvedValue(SERVER);
    mGetApps.mockResolvedValue({
      apps: [APPS.apps[0], { ...APPS.apps[0], id: "app-b", name: "other-app" }],
    });
    mSyncServer.mockResolvedValue({ synced: true, apps: 2, created: 0, updated: 0 });
    const user = userEvent.setup();
    render(
      <Providers>
        <ServerDetailPage />
      </Providers>,
    );
    await screen.findByText("other-app");
    return user;
  }

  async function bulkDeployBoth(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole("checkbox", { name: "Select my-app" }));
    await user.click(screen.getByRole("checkbox", { name: "Select other-app" }));
    await user.click(screen.getByRole("button", { name: "Deploy 2 apps" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Deploy 2" }));
  }

  it("the deploy log view lists the failed preflight check and its message", async () => {
    const user = await renderPage();
    mDeployApp.mockResolvedValueOnce({ deploy: { id: "deploy-1" } });
    mGetDeployStatus.mockResolvedValueOnce({
      deploy: { id: "deploy-1", status: "failed", log: JSON.stringify(BLOCKED_STEPS) },
    });

    await clickDeployAndConfirm(user);

    await screen.findByText("Deploy Progress");
    expect(await screen.findByText("disk", {}, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByText("disk almost full")).toBeVisible();
    // header says blocked (from the step marker), and the critical check is marked in text
    expect(screen.getByText("Blocked (preflight)")).toBeVisible();
    expect(screen.getByText("(critical)")).toBeVisible();
  });

  it("the deploy log header keeps the plain status for a failure that is not a preflight block", async () => {
    const user = await renderPage();
    mDeployApp.mockResolvedValueOnce({ deploy: { id: "deploy-1" } });
    mGetDeployStatus.mockResolvedValueOnce({
      deploy: { id: "deploy-1", status: "failed", log: JSON.stringify([{ name: "build", status: "failure", durationMs: 1, output: "boom" }]) },
    });

    await clickDeployAndConfirm(user);

    expect(await screen.findByText("boom", {}, { timeout: 3000 })).toBeVisible();
    expect(screen.queryByText("Blocked (preflight)")).not.toBeInTheDocument();
    expect(screen.getByText("failed")).toBeVisible();
  });

  const FORWARD_FAIL = [
    { name: "git pull", status: "success", durationMs: 1 },
    { name: "health check", status: "failure", durationMs: 1, output: "503" },
    { name: "rollback: compose up", status: "success", durationMs: 1 },
  ];

  it("the deploy log header and note say rolled back (healthy) when the rollback health check succeeded", async () => {
    const user = await renderPage();
    mDeployApp.mockResolvedValueOnce({ deploy: { id: "deploy-1" } });
    const log = [...FORWARD_FAIL, { name: "rollback: health check", status: "success", durationMs: 1 }];
    mGetDeployStatus.mockResolvedValueOnce({ deploy: { id: "deploy-1", status: "failed", log: JSON.stringify(log) } });

    await clickDeployAndConfirm(user);

    expect(await screen.findByText("Failed, rolled back (healthy)", {}, { timeout: 3000 })).toBeVisible();
    expect(screen.getByTestId("deploy-outcome-note")).toHaveClass("alert-warning");
  });

  it.each([
    ["rollback health check succeeded", "success", "Deploy failed, rolled back"],
    ["rollback health check failed", "failure", "Deploy failed"],
  ])("the desktop notification when the %s", async (_label, healthStatus, title) => {
    const titles: string[] = [];
    class RecordingNotification {
      static permission: NotificationPermission = "granted";
      static requestPermission = vi.fn();
      onclick: (() => void) | null = null;
      constructor(t: string) {
        titles.push(t);
      }
      close() {}
    }
    vi.stubGlobal("Notification", RecordingNotification);
    try {
      const user = await renderPage();
      mDeployApp.mockResolvedValueOnce({ deploy: { id: "deploy-1" } });
      const log = [...FORWARD_FAIL, { name: "rollback: health check", status: healthStatus, durationMs: 1 }];
      mGetDeployStatus.mockResolvedValueOnce({ deploy: { id: "deploy-1", status: "failed", log: JSON.stringify(log) } });

      await clickDeployAndConfirm(user);

      await waitFor(() => expect(titles).toEqual([title]), { timeout: 3000 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("the deploy log view shows a loud danger note when the rollback health check failed", async () => {
    const user = await renderPage();
    mDeployApp.mockResolvedValueOnce({ deploy: { id: "deploy-1" } });
    const log = [...FORWARD_FAIL, { name: "rollback: health check", status: "failure", durationMs: 1, output: "ROLLBACK UNHEALTHY" }];
    mGetDeployStatus.mockResolvedValueOnce({ deploy: { id: "deploy-1", status: "failed", log: JSON.stringify(log) } });

    await clickDeployAndConfirm(user);

    expect(await screen.findByTestId("deploy-outcome-note", {}, { timeout: 3000 })).toHaveClass("alert-danger");
    expect(screen.queryByText("Failed, rolled back (healthy)")).not.toBeInTheDocument();
    expect(screen.getByText("failed")).toBeVisible();
  });

  it("a failed deploy without the rollback health step (older relay) shows no outcome note", async () => {
    const user = await renderPage();
    mDeployApp.mockResolvedValueOnce({ deploy: { id: "deploy-1" } });
    mGetDeployStatus.mockResolvedValueOnce({ deploy: { id: "deploy-1", status: "failed", log: JSON.stringify(FORWARD_FAIL) } });

    await clickDeployAndConfirm(user);

    expect(await screen.findByText("503", {}, { timeout: 3000 })).toBeVisible();
    expect(screen.queryByTestId("deploy-outcome-note")).not.toBeInTheDocument();
    expect(screen.queryByText("Failed, rolled back (healthy)")).not.toBeInTheDocument();
  });

  // The text is the relay's: markup in it must show as characters.
  it.each([
    ["with a history warning", "history entry for <b>my-app</b> was not saved (ENOSPC)"],
    ["without one", undefined],
  ])("the deploy log view of a finished deploy %s", async (_label, historyWarning) => {
    const user = await renderPage();
    mDeployApp.mockResolvedValueOnce({ deploy: { id: "deploy-1" } });
    mGetDeployStatus.mockResolvedValueOnce({
      deploy: { id: "deploy-1", status: "success", log: JSON.stringify([{ name: "compose up", status: "success", durationMs: 1 }]), historyWarning },
    });

    await clickDeployAndConfirm(user);

    expect(await screen.findByText("compose up", {}, { timeout: 3000 })).toBeVisible();
    const note = screen.queryByTestId("history-warning-note");
    if (historyWarning) {
      expect(note).toHaveTextContent(historyWarning);
      expect(note).toHaveClass("alert", "alert-warning");
      expect(note).toHaveAttribute("role", "status");
    } else {
      expect(note).not.toBeInTheDocument();
    }
  });

  it("the deploy log view still renders an old-format preflight report log", async () => {
    const user = await renderPage();
    mDeployApp.mockResolvedValueOnce({ deploy: { id: "deploy-1" } });
    mGetDeployStatus.mockResolvedValueOnce({
      deploy: {
        id: "deploy-1",
        status: "failed",
        log: JSON.stringify({
          passed: false,
          checks: [
            { name: "git", passed: true, message: "clean", critical: false },
            { name: "disk", passed: false, message: "disk almost full", critical: true },
          ],
        }),
      },
    });

    await clickDeployAndConfirm(user);

    expect(await screen.findByText("disk almost full", {}, { timeout: 3000 })).toBeVisible();
    expect(screen.queryByText("clean")).not.toBeInTheDocument();
  });

  it("bulk deploy result names the blocked app and its failed check, and shows the other app as succeeded", async () => {
    const user = await renderTwoApps();
    mBulkDeploy.mockResolvedValueOnce({
      deploys: [
        { app: "my-app", deployId: "d-1", status: "running" },
        { app: "other-app", deployId: "d-2", status: "running" },
      ],
    });
    mGetDeployStatus.mockImplementation(async (_srv: string, app: string) =>
      app === "my-app"
        ? { deploy: { id: "d-1", status: "failed", log: JSON.stringify(BLOCKED_STEPS) } }
        : { deploy: { id: "d-2", status: "success", log: JSON.stringify([{ name: "up", status: "success", durationMs: 1 }]) } },
    );

    await bulkDeployBoth(user);

    const result = await screen.findByRole("region", { name: "Bulk deploy result" });
    await waitFor(() => expect(result).toHaveTextContent("disk [critical] (disk almost full)"));
    const blocked = within(result).getByText("my-app").closest("li")!;
    // labelled from the step marker, not just "Failed"
    expect(blocked).toHaveTextContent("Blocked (preflight)");
    expect(blocked).not.toHaveTextContent("Failed");
    expect(blocked).toHaveTextContent("disk [critical] (disk almost full)");
    const ok = within(result).getByText("other-app").closest("li")!;
    expect(ok).toHaveTextContent("Success");
    expect(ok).not.toHaveTextContent("disk");
  });

  it("bulk deploy result lists a healthy rollback as rolled back, not as a failure", async () => {
    const user = await renderTwoApps();
    mBulkDeploy.mockResolvedValueOnce({
      deploys: [
        { app: "my-app", deployId: "d-1", status: "running" },
        { app: "other-app", deployId: "d-2", status: "running" },
      ],
    });
    const log = JSON.stringify([
      { name: "compose up", status: "failure", durationMs: 1, output: "boom" },
      { name: "rollback: health check", status: "success", durationMs: 1 },
    ]);
    mGetDeployStatus.mockImplementation(async (_srv: string, app: string) =>
      app === "my-app"
        ? { deploy: { id: "d-1", status: "failed", outcome: "rolled_back_healthy", log } }
        : { deploy: { id: "d-2", status: "failed", outcome: "outage", log } },
    );

    await bulkDeployBoth(user);

    const result = await screen.findByRole("region", { name: "Bulk deploy result" });
    await waitFor(() => expect(result).toHaveTextContent("1 rolled back (app up on the previous version)"));
    const rolledBack = within(result).getByText("my-app").closest("li")!;
    expect(rolledBack).toHaveTextContent("Failed, rolled back (healthy)");
    const outage = within(result).getByText("other-app").closest("li")!;
    expect(outage).toHaveTextContent("Failed");
    expect(outage).not.toHaveTextContent("rolled back");
  });

  it("bulk deploy result reports an app that could not be started with its error", async () => {
    const user = await renderTwoApps();
    mBulkDeploy.mockResolvedValueOnce({
      deploys: [
        { app: "my-app", deployId: "", status: "failed", error: "Invalid app name" },
        { app: "other-app", deployId: "d-2", status: "running" },
      ],
    });
    mGetDeployStatus.mockResolvedValue({ deploy: { id: "d-2", status: "success", log: null } });

    await bulkDeployBoth(user);

    const result = await screen.findByRole("region", { name: "Bulk deploy result" });
    expect(within(result).getByText("my-app").closest("li")).toHaveTextContent("deploy (Invalid app name)");
    await waitFor(() => expect(within(result).getByText("other-app").closest("li")).toHaveTextContent("Success"));
    // the failed-to-start app has no deployId and must not be polled
    expect(mGetDeployStatus).not.toHaveBeenCalledWith("srv-a", "my-app", "");
  });

  it("a failed deploy with an unreadable log still gets a line saying no details were recorded", async () => {
    const user = await renderTwoApps();
    mBulkDeploy.mockResolvedValueOnce({
      deploys: [
        { app: "my-app", deployId: "d-1", status: "running" },
        { app: "other-app", deployId: "d-2", status: "running" },
      ],
    });
    mGetDeployStatus.mockResolvedValue({ deploy: { id: "x", status: "failed", log: "not json" } });

    await bulkDeployBoth(user);

    const result = await screen.findByRole("region", { name: "Bulk deploy result" });
    await waitFor(() => expect(result).toHaveTextContent("no failure details recorded"));
  });
});

// These tests render the page once per poll, 200 times: more than the default
// five seconds on a busy machine.
const ALL_POLLS_TIMEOUT_MS = 30_000;

describe("ServerDetailPage - bulk result polling", () => {
  // One app is already settled (failed to start), one is pending, so every poll tick makes exactly one call.
  const START = {
    deploys: [
      { app: "my-app", deployId: "", status: "failed", error: "Invalid app name" },
      { app: "other-app", deployId: "d-2", status: "running" },
    ],
  };

  async function confirmBulk(answer: Promise<unknown>) {
    vi.useFakeTimers();
    mGetServer.mockResolvedValue(SERVER);
    mGetApps.mockResolvedValue({ apps: [APPS.apps[0], { ...APPS.apps[0], id: "app-b", name: "other-app" }] });
    mSyncServer.mockResolvedValue({ synced: true, apps: 2, created: 0, updated: 0 });
    mBulkDeploy.mockReturnValueOnce(answer);
    const view = render(
      <Providers>
        <ServerDetailPage />
      </Providers>,
    );
    await flush();
    expect(screen.getByText("other-app")).toBeInTheDocument();
    await click(screen.getByRole("checkbox", { name: "Select my-app" }));
    await click(screen.getByRole("checkbox", { name: "Select other-app" }));
    await click(screen.getByRole("button", { name: "Deploy 2 apps" }));
    const dialog = screen.getByRole("dialog");
    await click(within(dialog).getByRole("button", { name: "Deploy 2" }));
    await flush();
    return { view };
  }

  async function startBulk() {
    const started = await confirmBulk(Promise.resolve(START));
    expect(screen.getByRole("region", { name: "Bulk deploy result" })).toBeInTheDocument();
    return started;
  }

  // Every reload of the page asks for its server once.
  const serverReads = () => mGetServer.mock.calls.length;

  it("reloads the page data 5, 15 and 30 seconds after a bulk deploy", async () => {
    mGetDeployStatus.mockResolvedValue({ deploy: { id: "d-2", status: "running", log: null } });
    await startBulk();
    const before = serverReads();

    let now = 0;
    for (const [at, reloads] of [[4999, 0], [5000, 1], [14999, 1], [15000, 2], [29999, 2], [30000, 3], [90000, 3]]) {
      await tick(at - now);
      now = at;
      expect(serverReads() - before, `reloads after ${at} ms`).toBe(reloads);
    }
  });

  it("sends no pending reload of either of two bulk deploys after the page unmounts", async () => {
    mGetDeployStatus.mockResolvedValue({ deploy: { id: "d-2", status: "running", log: null } });
    const { view } = await startBulk();
    mBulkDeploy.mockResolvedValueOnce(START);
    await click(screen.getByRole("checkbox", { name: "Select my-app" }));
    await click(screen.getByRole("checkbox", { name: "Select other-app" }));
    await click(screen.getByRole("button", { name: "Deploy 2 apps" }));
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "Deploy 2" }));
    const before = serverReads();
    // A second bulk deploy adds its own reloads and leaves the first ones.
    await tick(5000);
    expect(serverReads() - before).toBe(2);

    view.unmount();
    await tick(60000);

    expect(serverReads() - before).toBe(2);
  });

  it("sends no follow-up request for a reload that is running when the page unmounts", async () => {
    mGetDeployStatus.mockResolvedValue({ deploy: { id: "d-2", status: "running", log: null } });
    const { view } = await startBulk();
    let resolve!: (v: unknown) => void;
    mGetServer.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    await tick(5000);
    const before = mGetServerRelayStatus.mock.calls.length;

    view.unmount();
    await act(async () => {
      resolve(SERVER);
    });

    expect(mGetServerRelayStatus.mock.calls.length).toBe(before);
  });

  const renderServerPage = () =>
    render(
      <Providers>
        <ServerDetailPage />
      </Providers>,
    );

  it("starts no sync when the page unmounts before the first load has answered", async () => {
    let resolve!: (v: unknown) => void;
    mGetServer.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    mGetApps.mockResolvedValue(APPS);
    const view = renderServerPage();

    view.unmount();
    await act(async () => {
      resolve(SERVER);
    });

    expect(mSyncServer).not.toHaveBeenCalled();
  });

  it.each([
    { held: "sync request", listReads: 1 },
    { held: "app list read after the sync", listReads: 2 },
  ])("sends nothing more when the page unmounts while the $held is running", async ({ held, listReads }) => {
    let resolve!: (v: unknown) => void;
    const pending = new Promise((r) => (resolve = r));
    mGetServer.mockResolvedValue(SERVER);
    mGetApps.mockResolvedValueOnce(APPS);
    if (held === "sync request") mSyncServer.mockReturnValueOnce(pending);
    else mGetApps.mockReturnValueOnce(pending);
    const view = renderServerPage();
    await act(async () => {});
    expect(mGetApps).toHaveBeenCalledTimes(listReads);

    view.unmount();
    await act(async () => {
      resolve(APPS);
    });

    expect(mGetApps).toHaveBeenCalledTimes(listReads);
    // The one upstream request is the first load's.
    expect(mGetAppsUpstream).toHaveBeenCalledTimes(1);
  });

  it.each([
    { load: "succeeds", failed: false },
    { load: "fails", failed: true },
  ])("syncs once when the first load $load and the page stays open", async ({ failed }) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    if (failed) mGetServer.mockRejectedValueOnce(new Error("down"));
    else mGetServer.mockResolvedValue(SERVER);
    mGetApps.mockResolvedValue(APPS);
    mSyncServer.mockResolvedValue({ synced: true, apps: 1, created: 0, updated: 0 });
    renderServerPage();
    await act(async () => {});

    expect(mSyncServer).toHaveBeenCalledTimes(1);
  });

  it("requests nothing more when the page unmounts while a manual sync is running", async () => {
    let resolve!: (v: unknown) => void;
    mGetServer.mockResolvedValue(SERVER);
    mGetApps.mockResolvedValue(APPS);
    mSyncServer.mockResolvedValue({ synced: true, apps: 1, created: 0, updated: 0 });
    const view = renderServerPage();
    await act(async () => {});
    mSyncServer.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    await act(async () => {
      screen.getByRole("button", { name: "Sync from Relay" }).click();
    });
    const before = [mGetServer.mock.calls.length, mGetApps.mock.calls.length];

    view.unmount();
    await act(async () => {
      resolve({ synced: true, apps: 1, created: 0, updated: 0 });
    });

    expect([mGetServer.mock.calls.length, mGetApps.mock.calls.length]).toEqual(before);
  });

  it("reloads after a manual sync on a page that stays open, under StrictMode too", async () => {
    mGetServer.mockResolvedValue(SERVER);
    mGetApps.mockResolvedValue(APPS);
    mSyncServer.mockResolvedValue({ synced: true, apps: 1, created: 0, updated: 0 });
    render(
      <StrictMode>
        <Providers>
          <ServerDetailPage />
        </Providers>
      </StrictMode>,
    );
    await act(async () => {});
    const before = mGetServer.mock.calls.length;

    await act(async () => {
      screen.getByRole("button", { name: "Sync from Relay" }).click();
    });

    expect(mGetServer).toHaveBeenCalledTimes(before + 1);
  });

  it("starts no reload when the page unmounts while the bulk deploy request is running", async () => {
    let resolve!: (v: unknown) => void;
    const { view } = await confirmBulk(new Promise((r) => (resolve = r)));
    const before = serverReads();

    view.unmount();
    await act(async () => {
      resolve(START);
    });
    await tick(60000);

    expect(serverReads()).toBe(before);
  });

  const pollCalls = () => mGetDeployStatus.mock.calls.filter((c) => c[2] === "d-2").length;

  it("stops polling after BULK_MAX_POLLS and says it stopped waiting", async () => {
    mGetDeployStatus.mockResolvedValue({ deploy: { id: "d-2", status: "running", log: null } });
    await startBulk();

    for (let i = 0; i < BULK_MAX_POLLS + 5; i++) await tick(BULK_POLL_MS);

    expect(pollCalls()).toBe(BULK_MAX_POLLS);
    expect(screen.getByRole("status")).toHaveTextContent("Stopped waiting for 1 deploy(s)");
  }, ALL_POLLS_TIMEOUT_MS);

  it("after giving up, a still-running entry shows Unknown with a hint instead of a stale Running", async () => {
    mGetDeployStatus.mockResolvedValue({ deploy: { id: "d-2", status: "running", log: null } });
    await startBulk();

    // startBulk ran the first poll: stop one short of the cap.
    while (pollCalls() < BULK_MAX_POLLS - 1) await tick(BULK_POLL_MS);
    expect(pollCalls()).toBe(BULK_MAX_POLLS - 1);
    const result = screen.getByRole("region", { name: "Bulk deploy result" });
    const line = () => within(result).getByText("other-app").closest("li")!;
    // still polling: running is the honest state
    expect(line()).toHaveTextContent("Running");
    expect(line()).not.toHaveTextContent("Unknown");
    expect(line()).not.toHaveTextContent("no failure details recorded");

    await tick(BULK_POLL_MS);
    expect(pollCalls()).toBe(BULK_MAX_POLLS);
    expect(line()).toHaveTextContent("Unknown");
    expect(line()).not.toHaveTextContent("Running");
    expect(line()).toHaveTextContent("check the deploy history");
    // the unknown entry gets only its hint, not the failure line of a settled entry
    expect(line()).not.toHaveTextContent("no failure details recorded");
    // the entry that failed to start keeps its badge and failure line, never Unknown
    const failed = within(result).getByText("my-app").closest("li")!;
    expect(failed).toHaveTextContent("Failed");
    expect(failed).toHaveTextContent("deploy (Invalid app name)");
    expect(failed).not.toHaveTextContent("Unknown");
    await tick(BULK_POLL_MS);
    expect(pollCalls()).toBe(BULK_MAX_POLLS);
  }, ALL_POLLS_TIMEOUT_MS);

  it("an entry that settled failed during polling keeps its failure line after the cap", async () => {
    // other-app (d-2) fails on its first poll, third-app (d-3) stays running until the cap
    mGetDeployStatus.mockImplementation(async (_srv: string, _app: string, deployId: string) =>
      deployId === "d-2"
        ? { deploy: { id: "d-2", status: "failed", log: JSON.stringify([{ name: "build", status: "failure", durationMs: 0, output: "boom" }]) } }
        : { deploy: { id: deployId, status: "running", log: null } },
    );
    vi.useFakeTimers();
    mGetServer.mockResolvedValue(SERVER);
    mGetApps.mockResolvedValue({
      apps: [APPS.apps[0], { ...APPS.apps[0], id: "app-b", name: "other-app" }, { ...APPS.apps[0], id: "app-c", name: "third-app" }],
    });
    mSyncServer.mockResolvedValue({ synced: true, apps: 3, created: 0, updated: 0 });
    mBulkDeploy.mockResolvedValueOnce({
      deploys: [
        { app: "my-app", deployId: "", status: "failed", error: "Invalid app name" },
        { app: "other-app", deployId: "d-2", status: "running" },
        { app: "third-app", deployId: "d-3", status: "running" },
      ],
    });
    render(
      <Providers>
        <ServerDetailPage />
      </Providers>,
    );
    await flush();
    expect(screen.getByText("third-app")).toBeInTheDocument();
    await click(screen.getByRole("checkbox", { name: "Select my-app" }));
    await click(screen.getByRole("checkbox", { name: "Select other-app" }));
    await click(screen.getByRole("checkbox", { name: "Select third-app" }));
    await click(screen.getByRole("button", { name: "Deploy 3 apps" }));
    const dialog = screen.getByRole("dialog");
    await click(within(dialog).getByRole("button", { name: "Deploy 3" }));
    await flush();
    const result = screen.getByRole("region", { name: "Bulk deploy result" });

    const d3Calls = () => mGetDeployStatus.mock.calls.filter((c) => c[2] === "d-3").length;
    expect(d3Calls()).toBe(1);
    while (d3Calls() < BULK_MAX_POLLS) await tick(BULK_POLL_MS);
    await tick(BULK_POLL_MS);

    expect(d3Calls()).toBe(BULK_MAX_POLLS);
    expect(screen.getByRole("status")).toHaveTextContent("Stopped waiting for 1 deploy(s)");
    const failedLine = within(result).getByText("other-app").closest("li")!;
    expect(failedLine).toHaveTextContent("Failed");
    expect(failedLine).toHaveTextContent("build (boom)");
    expect(failedLine).not.toHaveTextContent("Unknown");
    expect(failedLine).not.toHaveTextContent("still running when polling stopped");
    const unknownLine = within(result).getByText("third-app").closest("li")!;
    expect(unknownLine).toHaveTextContent("Unknown");
    expect(unknownLine).not.toHaveTextContent("build (boom)");
  }, ALL_POLLS_TIMEOUT_MS);

  it("a deploy that takes longer than two minutes still settles to Success", async () => {
    // depsight-like: about 150 s until the relay reports success (old cap was ~2 min)
    let calls = 0;
    mGetDeployStatus.mockImplementation(async () => {
      calls += 1;
      return { deploy: { id: "d-2", status: calls > 50 ? "success" : "running", log: null } };
    });
    await startBulk();

    for (let i = 0; i < 55; i++) await tick(BULK_POLL_MS);

    const result = screen.getByRole("region", { name: "Bulk deploy result" });
    expect(within(result).getByText("other-app").closest("li")).toHaveTextContent("Success");
    expect(screen.getByRole("status")).toHaveTextContent("All 2 deploys finished.");
    expect(pollCalls()).toBe(51);
  });

  it("while polling the live region only carries the short waiting line", async () => {
    mGetDeployStatus.mockResolvedValue({ deploy: { id: "d-2", status: "running", log: null } });
    await startBulk();
    await tick(BULK_POLL_MS);

    expect(screen.getByRole("status")).toHaveTextContent(/^Waiting for 1 deploy\(s\)\.$/);
    expect(screen.getByRole("heading", { name: "Bulk deploy result" })).toBeVisible();
    expect(screen.queryByText(/Stopped waiting/)).not.toBeInTheDocument();
  });

  it("makes no getDeployStatus call after Dismiss", async () => {
    mGetDeployStatus.mockResolvedValue({ deploy: { id: "d-2", status: "running", log: null } });
    await startBulk();
    await tick(BULK_POLL_MS);
    await tick(BULK_POLL_MS);
    expect(pollCalls()).toBeGreaterThan(0);

    await click(screen.getByRole("button", { name: "Dismiss" }));
    const before = pollCalls();
    for (let i = 0; i < 5; i++) await tick(BULK_POLL_MS);

    expect(pollCalls()).toBe(before);
    expect(screen.queryByRole("region", { name: "Bulk deploy result" })).not.toBeInTheDocument();
  });

  it("makes no getDeployStatus call after the page unmounts", async () => {
    mGetDeployStatus.mockResolvedValue({ deploy: { id: "d-2", status: "running", log: null } });
    const { view } = await startBulk();
    await tick(BULK_POLL_MS);
    await tick(BULK_POLL_MS);
    expect(pollCalls()).toBeGreaterThan(0);

    view.unmount();
    const before = pollCalls();
    for (let i = 0; i < 5; i++) await tick(BULK_POLL_MS);

    expect(pollCalls()).toBe(before);
  });

  it("a response that arrives after Dismiss does not bring the panel back", async () => {
    let resolve!: (v: unknown) => void;
    mGetDeployStatus.mockImplementation(() => new Promise((r) => (resolve = r)));
    await startBulk();
    expect(pollCalls()).toBe(1);

    await click(screen.getByRole("button", { name: "Dismiss" }));
    await act(async () => {
      resolve({ deploy: { id: "d-2", status: "failed", log: "not json" } });
    });
    await tick(BULK_POLL_MS);

    expect(screen.queryByRole("region", { name: "Bulk deploy result" })).not.toBeInTheDocument();
  });

  it("a rejected status call keeps the entry running and polls again on the next tick", async () => {
    mGetDeployStatus
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValue({ deploy: { id: "d-2", status: "success", log: null } });
    await startBulk();

    // The first poll rejected, which is never the deploy's outcome.
    expect(pollCalls()).toBe(1);
    const li = () => within(screen.getByRole("region", { name: "Bulk deploy result" })).getByText("other-app").closest("li")!;
    expect(li()).toHaveTextContent("Running");
    expect(li()).not.toHaveTextContent("Failed");

    await tick(BULK_POLL_MS);

    expect(pollCalls()).toBe(2);
    expect(li()).toHaveTextContent("Success");
    expect(screen.getByRole("status")).toHaveTextContent("All 2 deploys finished.");
  });
});

describe("ServerDetailPage - previous version hint", () => {
  async function renderWith(app: Record<string, unknown>) {
    mGetServer.mockResolvedValue(SERVER);
    mGetApps.mockResolvedValue({ apps: [{ ...APPS.apps[0], ...app }] });
    mSyncServer.mockResolvedValue({ synced: true, apps: 1, created: 0, updated: 0 });
    render(
      <Providers>
        <ServerDetailPage />
      </Providers>,
    );
    await screen.findByText("my-app");
  }

  it("shows the amber hint for a healthy app whose last deploy rolled back healthy", async () => {
    await renderWith({ lastDeployOutcome: "rolled_back_healthy" });
    expect(screen.getByText("running previous version")).toHaveClass("badge-warning");
  });

  it.each([["outage"], ["success"], [null], [undefined]])("shows no hint when the last outcome is %s", async (lastDeployOutcome) => {
    await renderWith({ lastDeployOutcome });
    expect(screen.queryByText("running previous version")).not.toBeInTheDocument();
  });

  it("shows no hint when the app is not healthy, whatever the last outcome was", async () => {
    await renderWith({ status: "unhealthy", lastDeployOutcome: "rolled_back_healthy" });
    expect(screen.queryByText("running previous version")).not.toBeInTheDocument();
  });
});

// The single-app deploy poll (handleDeploy) is a self-rescheduling setTimeout
// chain: a poll error is transient (a self-deploy takes the panel's own backend
// down, so every poll in the restart window fails), the delay doubles after
// each failed poll (2 s, 4 s, 8 s, ... capped at 15 s) and resets to 2 s after
// a successful one; 15 minutes after the POST the status is unknown, the
// optimistic state is cleared and a notice says a reload will show it; and the
// chain must die with the page.
describe("ServerDetailPage - single deploy poll backoff", () => {
  // deployAppImpl replaces the deploy POST mock (a test whose POST must stay
  // pending hands in its own deferred); the default resolves once.
  async function startDeploy(deployAppImpl?: () => Promise<unknown>) {
    vi.useFakeTimers();
    mGetServer.mockResolvedValue(SERVER);
    mGetApps.mockResolvedValue(APPS);
    mSyncServer.mockResolvedValue({ synced: true, apps: 1, created: 0, updated: 0 });
    if (deployAppImpl) mDeployApp.mockImplementation(deployAppImpl);
    else mDeployApp.mockResolvedValueOnce({ deploy: { id: "deploy-1" } });
    const view = render(
      <Providers>
        <ServerDetailPage />
      </Providers>,
    );
    await flush();
    expect(screen.getByText("my-app")).toBeInTheDocument();
    await click(screen.getByRole("button", { name: "Deploy" }));
    const dialog = screen.getByRole("dialog");
    await click(within(dialog).getByRole("button", { name: "Deploy" }));
    await flush();
    return view;
  }

  const pollCalls = () => mGetDeployStatus.mock.calls.filter((c) => c[2] === "deploy-1").length;
  const deployButton = (name: "Deploy" | "Deploying...") => screen.queryByRole("button", { name });

  it("poll errors back off (2 s, 4 s), a running answer resets to 2 s, and success settles", async () => {
    // The times of the polls are the backoff schedule.
    const answers: Array<() => Promise<unknown>> = [
      () => Promise.reject(new Error("502 Bad Gateway")),
      () => Promise.reject(new Error("502 Bad Gateway")),
      () => Promise.resolve({ deploy: { id: "deploy-1", status: "running", log: null } }),
      () => Promise.resolve({ deploy: { id: "deploy-1", status: "success", log: null } }),
    ];
    const pollAt: number[] = [];
    mGetDeployStatus.mockImplementation(async () => {
      pollAt.push(Date.now());
      return answers[Math.min(pollAt.length, answers.length) - 1]();
    });
    let postedAt = 0;
    await startDeploy(async () => {
      postedAt = Date.now();
      return { deploy: { id: "deploy-1" } };
    });

    const reloads = mGetApps.mock.calls.length;
    // A running answer must not settle the card.
    for (let i = 0; i < 40 && pollAt.length < 3; i++) await nextTimer();
    expect(pollAt.length).toBe(3);
    expect(deployButton("Deploying...")).toBeInTheDocument();
    expect(deployButton("Deploy")).not.toBeInTheDocument();

    for (let i = 0; i < 40 && pollAt.length < 4; i++) await nextTimer();
    expect(pollAt.length).toBe(4);
    expect(pollAt.map((t) => t - postedAt)).toEqual([2000, 4000, 8000, 10000]);

    expect(deployButton("Deploy")).toBeInTheDocument();
    expect(deployButton("Deploying...")).not.toBeInTheDocument();
    expect(mGetApps.mock.calls.length).toBe(reloads + 1);
    // A settled deploy schedules no further poll.
    await tick(30000);
    expect(pollAt.length).toBe(4);
  });

  it("a poll error then a terminal failure settles the card with the failure, like today", async () => {
    mGetDeployStatus
      .mockRejectedValueOnce(new Error("502 Bad Gateway"))
      .mockResolvedValueOnce({ deploy: { id: "deploy-1", status: "failed", log: null } });
    await startDeploy();
    const reloads = mGetApps.mock.calls.length;

    await tick(2500);
    expect(pollCalls()).toBe(1);
    // The error was transient: the card is still deploying.
    expect(deployButton("Deploying...")).toBeInTheDocument();
    await tick(2000);
    expect(pollCalls()).toBe(2);

    expect(deployButton("Deploy")).toBeInTheDocument();
    expect(mGetApps.mock.calls.length).toBe(reloads + 1);
    expect(screen.getByText("Deploy Progress")).toBeInTheDocument();
    await tick(30000);
    expect(pollCalls()).toBe(2);
  });

  it("always-failing polls back off to the 15 s cap, stop at the 15 minute bound with a notice, and never poll after it", async () => {
    mGetDeployStatus.mockRejectedValue(new Error("502 Bad Gateway"));
    await startDeploy();
    const reloads = mGetApps.mock.calls.length;

    // Delays: 2, 2, 4, 8, then 15 s: poll 62 is at 886 s, poll 63, the first past
    // the 900 s bound, at 901 s. The notice is not yet auto-dismissed there.
    for (let i = 0; i < 500 && pollCalls() < 62; i++) await nextTimer();
    expect(pollCalls()).toBe(62);
    await nextTimer();
    expect(pollCalls()).toBe(63);

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Deploy status unknown");
    expect(alert).toHaveTextContent("Reload");
    // Optimistic state cleared: the button is live again and the running
    // deploy log body is gone (the open panel header stays, as today).
    expect(deployButton("Deploy")).toBeInTheDocument();
    expect(deployButton("Deploying...")).not.toBeInTheDocument();
    expect(screen.queryByText("Waiting for steps...")).not.toBeInTheDocument();
    expect(mGetApps.mock.calls.length).toBe(reloads + 1);

    await tick(30000);
    expect(pollCalls()).toBe(63);
  });

  it("makes no getDeployStatus call after the page unmounts (unmount during backoff)", async () => {
    mGetDeployStatus.mockRejectedValue(new Error("502 Bad Gateway"));
    const view = await startDeploy();

    // Unmount between the rejected first poll (2 s) and the retry (at 4 s).
    await tick(2500);
    expect(pollCalls()).toBe(1);

    view.unmount();
    for (let i = 0; i < 10; i++) await tick(2000);
    expect(pollCalls()).toBe(1);
  });

  it("a poll still in flight at unmount that resolves after it starts no next poll and toasts nothing", async () => {
    let resolvePoll!: (v: unknown) => void;
    mGetDeployStatus.mockImplementation(() => new Promise((r) => (resolvePoll = r)));
    const view = await startDeploy();

    // Unmount while the first poll (at 2 s) is in flight.
    await tick(2500);
    expect(pollCalls()).toBe(1);

    view.unmount();
    await act(async () => {
      resolvePoll({ deploy: { id: "deploy-1", status: "running", log: null } });
    });
    for (let i = 0; i < 10; i++) await tick(2000);

    // The answered poll must not reschedule itself, nor run the bound branch:
    // the flag is what stops it, so a mutant clearing it on unmount polls on.
    expect(pollCalls()).toBe(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("unmount while the deploy POST is in flight: resolving the POST starts no poll at all", async () => {
    let resolvePost!: (v: unknown) => void;
    const view = await startDeploy(() => new Promise((r) => (resolvePost = r)));
    expect(mDeployApp).toHaveBeenCalledTimes(1);

    view.unmount();
    await act(async () => {
      resolvePost({ deploy: { id: "deploy-1" } });
    });
    for (let i = 0; i < 10; i++) await tick(2000);

    // The flag is armed on mount, not by the POST continuation: an unmounted
    // page stays cancelled, so the resolved POST must not start the chain.
    expect(mGetDeployStatus).not.toHaveBeenCalled();
  });

  it("at the 15 minute bound the app badge stops claiming deploying even when the reload fails", async () => {
    mGetDeployStatus.mockRejectedValue(new Error("502 Bad Gateway"));
    await startDeploy();
    // The panel stays down: the load() at the bound rejects, so only the
    // bound's own setApps can take the optimistic "deploying" off the badge.
    mGetApps.mockRejectedValue(new Error("backend down"));

    // Same walk to the bound as the always-failing-polls test: the 62nd poll is
    // at 886 s, the 63rd (the first past the 900 s bound) at 901 s.
    for (let i = 0; i < 500 && pollCalls() < 62; i++) await nextTimer();
    expect(pollCalls()).toBe(62);
    await nextTimer();
    expect(pollCalls()).toBe(63);

    expect(screen.getByRole("alert")).toHaveTextContent("Deploy status unknown");
    const badge = screen.getByText("unknown", { selector: ".badge" });
    expect(badge).toHaveClass("badge-neutral");
    expect(screen.queryByText("deploying", { selector: ".badge" })).not.toBeInTheDocument();
  });
});

// Deploys are tracked per app: two apps can deploy at once, and one finishing,
// the panel switching or the panel closing must not touch the other's state.
describe("ServerDetailPage - concurrent deploys of different apps", () => {
  type Answer = { status: string; steps: Array<{ name: string; status: string; durationMs: number }> };
  const answers: Record<string, Answer> = {};
  const step = (name: string, status = "success") => ({ name, status, durationMs: 1 });

  async function setupTwo() {
    vi.useFakeTimers();
    answers["my-app"] = { status: "running", steps: [step("alpha-step", "running")] };
    answers["other-app"] = { status: "running", steps: [step("beta-step", "running")] };
    mGetServer.mockResolvedValue(SERVER);
    mGetApps.mockResolvedValue({ apps: [APPS.apps[0], { ...APPS.apps[0], id: "app-b", name: "other-app" }] });
    mSyncServer.mockResolvedValue({ synced: true, apps: 2, created: 0, updated: 0 });
    mDeployApp.mockImplementation(async (_s: string, name: string) => ({ deploy: { id: `deploy-${name}` } }));
    mGetDeployStatus.mockImplementation(async (_s: string, name: string) => ({
      deploy: { id: `deploy-${name}`, status: answers[name].status, log: JSON.stringify(answers[name].steps) },
    }));
    const view = render(
      <Providers>
        <ServerDetailPage />
      </Providers>,
    );
    await flush();
    expect(screen.getByText("other-app")).toBeInTheDocument();
    return view;
  }

  async function startTwo() {
    const view = await setupTwo();
    for (const index of [0, 1]) {
      await click(screen.getAllByRole("button", { name: "Deploy" })[0]);
      const dialog = screen.getByRole("dialog");
      await click(within(dialog).getByRole("button", { name: "Deploy" }));
      await flush();
      expect(screen.getAllByRole("button", { name: "Deploying..." })).toHaveLength(index + 1);
    }
    return view;
  }

  const polls = (name: string) => mGetDeployStatus.mock.calls.filter((c) => c[1] === name).length;

  it("both buttons show their own state; the panel shows the app opened last", async () => {
    await startTwo();
    expect(screen.getAllByRole("button", { name: "Deploying..." })).toHaveLength(2);
    await tick(2500);
    expect(polls("my-app")).toBe(1);
    expect(polls("other-app")).toBe(1);
    expect(screen.getByText("beta-step")).toBeInTheDocument();
    expect(screen.queryByText("alpha-step")).not.toBeInTheDocument();
  });

  it("the first app finishing leaves the second deploying with its log", async () => {
    await startTwo();
    answers["my-app"] = { status: "success", steps: [step("alpha-step")] };
    await tick(2500);
    expect(screen.getAllByRole("button", { name: "Deploying..." })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Deploy" })).toHaveLength(1);
    expect(screen.getByText("beta-step")).toBeInTheDocument();
    // The second chain keeps polling.
    const before = polls("other-app");
    await tick(2500);
    expect(polls("other-app")).toBeGreaterThan(before);
  });

  it("the second app finishing leaves the first deploying, and its log stays in the open panel", async () => {
    await startTwo();
    answers["other-app"] = { status: "success", steps: [step("beta-step")] };
    await tick(2500);
    expect(screen.getAllByRole("button", { name: "Deploying..." })).toHaveLength(1);
    // The panel still belongs to the second app and shows its final state.
    expect(screen.getByText("beta-step")).toBeInTheDocument();
    expect(screen.getByText("success", { selector: ".badge" })).toBeInTheDocument();
    const before = polls("my-app");
    await tick(2500);
    expect(polls("my-app")).toBeGreaterThan(before);
  });

  it("closing the panel keeps the other app's chain and its button state", async () => {
    await startTwo();
    await click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByText("Deploy Progress")).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Deploying..." })).toHaveLength(2);
    const a = polls("my-app");
    const b = polls("other-app");
    await tick(2500);
    expect(polls("my-app")).toBeGreaterThan(a);
    expect(polls("other-app")).toBeGreaterThan(b);
    // A chain that finishes while the panel is closed leaves the other running.
    answers["my-app"] = { status: "success", steps: [step("alpha-step")] };
    await tick(2500);
    expect(screen.getAllByRole("button", { name: "Deploying..." })).toHaveLength(1);
  });

  it("a running app's Deploy button stays disabled", async () => {
    await startTwo();
    for (const b of screen.getAllByRole("button", { name: "Deploying..." })) expect(b).toBeDisabled();
  });

  it("unmount stops both poll chains", async () => {
    const view = await startTwo();
    await tick(2500);
    const a = polls("my-app");
    const b = polls("other-app");
    view.unmount();
    for (let i = 0; i < 10; i++) await tick(2000);
    expect(polls("my-app")).toBe(a);
    expect(polls("other-app")).toBe(b);
  });

  it("View progress reopens the first app's own log after the panel moved to the second app", async () => {
    await startTwo();
    await tick(2500);
    // The panel belongs to the second app now.
    expect(screen.getByText("beta-step")).toBeInTheDocument();
    expect(screen.queryByText("alpha-step")).not.toBeInTheDocument();
    const buttons = screen.getAllByRole("button", { name: "View progress" });
    expect(buttons).toHaveLength(2);
    await click(buttons[0]);
    expect(screen.getByText("Deploy Progress")).toBeInTheDocument();
    expect(screen.getByText("alpha-step")).toBeInTheDocument();
    expect(screen.queryByText("beta-step")).not.toBeInTheDocument();
    // Reopening only points the panel; no deploy was started.
    expect(mDeployApp).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("View progress after Close shows the running log again", async () => {
    await startTwo();
    await tick(2500);
    // Reopen the first app's log and Close it: Close deletes the shown log.
    await click(screen.getAllByRole("button", { name: "View progress" })[0]);
    expect(screen.getByText("alpha-step")).toBeInTheDocument();
    await click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByText("Deploy Progress")).not.toBeInTheDocument();
    // Reopening before the deploy's next poll shows a placeholder at once,
    // and the app's own poll chain restores its real log on the next poll.
    await click(screen.getAllByRole("button", { name: "View progress" })[0]);
    expect(screen.getByText("Waiting for steps...")).toBeInTheDocument();
    await tick(2500);
    expect(screen.getByText("alpha-step")).toBeInTheDocument();
  });

  it("View progress on the app whose panel is already open keeps it open", async () => {
    await startTwo();
    await tick(2500);
    // The panel shows the second app; its own View progress must not close it.
    const second = screen.getAllByRole("button", { name: "View progress" })[1];
    for (let i = 0; i < 2; i++) {
      await click(second);
      expect(screen.getByText("Deploy Progress")).toBeInTheDocument();
      expect(screen.getByText("beta-step")).toBeInTheDocument();
    }
  });

  it("View progress never starts a deploy", async () => {
    await startTwo();
    await click(screen.getAllByRole("button", { name: "View progress" })[0]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mDeployApp).toHaveBeenCalledTimes(2);
    for (const b of screen.getAllByRole("button", { name: "Deploying..." })) expect(b).toBeDisabled();
  });

  it("View progress is absent for an app that is not deploying", async () => {
    await setupTwo();
    expect(screen.queryByRole("button", { name: "View progress" })).not.toBeInTheDocument();
    // Only my-app deploys, so only its row shows the button.
    await click(screen.getAllByRole("button", { name: "Deploy" })[0]);
    const dialog = screen.getByRole("dialog");
    await click(within(dialog).getByRole("button", { name: "Deploy" }));
    expect(screen.getAllByRole("button", { name: "Deploying..." })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "View progress" })).toHaveLength(1);
    // When that deploy finishes, its button disappears with the deploying flag.
    answers["my-app"] = { status: "success", steps: [step("alpha-step")] };
    await tick(2500);
    expect(screen.queryByRole("button", { name: "Deploying..." })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "View progress" })).not.toBeInTheDocument();
  });
});

describe("ServerDetailPage — no reload after leaving", () => {
  const reads = () => [mGetServer.mock.calls.length, mGetApps.mock.calls.length];

  async function start() {
    mGetServer.mockResolvedValue(SERVER);
    mGetApps.mockResolvedValue(APPS);
    mSyncServer.mockResolvedValue({ synced: true, apps: 1, created: 0, updated: 0 });
    const user = userEvent.setup();
    const view = render(
      <Providers>
        <ServerDetailPage />
      </Providers>,
    );
    await screen.findByText("my-app");
    return { user, view };
  }

  function deferred() {
    let resolve!: (v: unknown) => void;
    const pending = new Promise((r) => (resolve = r));
    return { pending, resolve };
  }

  async function expectNoReloadAfterLeaving(setup: (user: ReturnType<typeof userEvent.setup>) => Promise<void>, resolveWith: unknown, mock: ReturnType<typeof vi.fn>) {
    const { user, view } = await start();
    const d = deferred();
    mock.mockReturnValueOnce(d.pending);
    await setup(user);
    await act(async () => {});
    const before = reads();
    view.unmount();
    await act(async () => {
      d.resolve(resolveWith);
    });
    expect(reads()).toEqual(before);
  }

  it("rollback ending after leaving starts no reload", async () => {
    await expectNoReloadAfterLeaving(clickRollbackAndConfirm, { deploy: { id: "d-1", success: true } }, mRollbackApp);
  });

  it("rollback on a page that stays open reloads", async () => {
    const { user } = await start();
    mRollbackApp.mockResolvedValueOnce({ deploy: { id: "d-1", success: true } });
    const before = reads();
    await clickRollbackAndConfirm(user);
    await act(async () => {});
    expect(reads()[0]).toBe(before[0] + 1);
  });

  it.each([
    ["updated", { status: "online", previousRevision: "a".repeat(40), relayRevision: "b".repeat(40) }],
    ["pending", { status: "pending", message: "still running" }],
  ])("relay self-update (%s) ending after leaving starts no reload", async (_label, answer) => {
    await expectNoReloadAfterLeaving(
      async (user) => {
        await user.click(screen.getByRole("button", { name: "Update relay" }));
      },
      answer,
      mSelfUpdateServerRelay,
    );
  });

  it.each([
    ["updated", { status: "online", previousRevision: "a".repeat(40), relayRevision: "b".repeat(40) }],
    ["pending", { status: "pending", message: "still running" }],
  ])("relay self-update (%s) on a page that stays open reloads", async (_label, answer) => {
    const { user } = await start();
    mSelfUpdateServerRelay.mockResolvedValueOnce(answer);
    const before = reads();
    await user.click(screen.getByRole("button", { name: "Update relay" }));
    await act(async () => {});
    expect(reads()[0]).toBe(before[0] + 1);
  });

  it("live URL ending after leaving starts no reload", async () => {
    await expectNoReloadAfterLeaving(
      async (user) => {
        await user.click(screen.getByRole("button", { name: "Set live URL" }));
        const dialog = await screen.findByRole("dialog");
        await user.type(screen.getByPlaceholderText("https://example.com"), "https://example.com");
        await user.click(within(dialog).getByRole("button", { name: "Save" }));
      },
      {},
      mSetAppLiveUrl,
    );
  });

  it("live URL on a page that stays open reloads", async () => {
    const { user } = await start();
    mSetAppLiveUrl.mockResolvedValueOnce({});
    const before = reads();
    await user.click(screen.getByRole("button", { name: "Set live URL" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(screen.getByPlaceholderText("https://example.com"), "https://example.com");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await act(async () => {});
    expect(reads()[0]).toBe(before[0] + 1);
  });

  it("tag ending after leaving starts no reload", async () => {
    await expectNoReloadAfterLeaving(
      async () => {
        fireEvent.change(screen.getByRole("combobox", { name: "Deployment tag for my-app" }), {
          target: { value: "production" },
        });
        await act(async () => {});
      },
      {},
      mTagApp,
    );
  });

  it("tag on a page that stays open reloads", async () => {
    await start();
    mTagApp.mockResolvedValueOnce({});
    const before = reads();
    fireEvent.change(screen.getByRole("combobox", { name: "Deployment tag for my-app" }), {
      target: { value: "production" },
    });
    await act(async () => {});
    expect(reads()[0]).toBe(before[0] + 1);
  });

  it("hide ending after leaving starts no reload", async () => {
    await expectNoReloadAfterLeaving(
      async (user) => {
        await user.click(screen.getByRole("button", { name: "Hide" }));
        const dialog = await screen.findByRole("dialog");
        await user.click(within(dialog).getByRole("button", { name: "Hide" }));
      },
      {},
      mHideApp,
    );
  });

  it("hide on a page that stays open reloads", async () => {
    const { user } = await start();
    mHideApp.mockResolvedValueOnce({});
    const before = reads();
    await user.click(screen.getByRole("button", { name: "Hide" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Hide" }));
    await act(async () => {});
    expect(reads()[0]).toBe(before[0] + 1);
  });

  it("relay image dialog callback after leaving starts no reload, and reloads while open", async () => {
    mUpdateRelayImageStream.mockImplementation(async function* () {
      yield { event: "done", data: { serverId: "srv-a", name: "srv-a", host: "1.2.3.4", healthOk: true } };
    });
    const { user, view } = await start();
    await user.click(screen.getByRole("button", { name: "Update via SSH (fallback)" }));
    await screen.findByRole("dialog", { name: /Update relay image on srv-a/i });
    const before = reads();
    await user.type(screen.getByPlaceholderText("SSH password (discarded after update)"), "secret");
    await user.click(screen.getByRole("button", { name: "Pull & update" }));
    await screen.findByText("Update complete.");
    await user.click(within(screen.getByRole("dialog", { name: /Update relay image on srv-a/i })).getAllByRole("button", { name: "Close" })[1]);
    expect(reads()[0]).toBe(before[0] + 1);

    const props = (globalThis as any).__updateImageProps;
    view.unmount();
    const afterUnmount = reads();
    await act(async () => {
      props.onUpdated();
    });
    expect(reads()).toEqual(afterUnmount);
  });

  it("re-install dialog callback after leaving starts no reload, and reloads while open", async () => {
    mReinstallRelayStream.mockImplementation(async function* () {
      yield { event: "done", data: { serverId: "srv-a", name: "srv-a", host: "1.2.3.4", relayUrl: "https://relay.example.com", tokenRotated: false } };
    });
    const { user, view } = await start();
    await user.click(screen.getByRole("button", { name: "Re-install Relay" }));
    await screen.findByRole("dialog", { name: /Re-install relay on srv-a/i });
    const before = reads();
    await user.type(screen.getByPlaceholderText("SSH password (discarded after install)"), "secret");
    await user.click(screen.getByRole("button", { name: "Re-install" }));
    await screen.findByText("Re-install complete.");
    await user.click(within(screen.getByRole("dialog", { name: /Re-install relay on srv-a/i })).getAllByRole("button", { name: "Close" })[1]);
    expect(reads()[0]).toBe(before[0] + 1);

    const props = (globalThis as any).__reinstallProps;
    view.unmount();
    const afterUnmount = reads();
    await act(async () => {
      props.onReinstalled();
    });
    expect(reads()).toEqual(afterUnmount);
  });
});

function historyOf(cpu: (number | null)[], memory = cpu, disk = cpu, bucketSeconds = 300) {
  return {
    range: "24h",
    bucketSeconds,
    buckets: cpu.map((value, i) => ({
      // Local time, so the expected labels are the same in every time zone.
      start: new Date(2026, 0, 2, 12, i * 5).toISOString(),
      cpuPercent: value,
      memoryPercent: memory[i],
      memoryUsedMb: null,
      memoryTotalMb: null,
      diskPercent: disk[i],
    })),
  };
}

const runs = (metric: string) =>
  within(screen.getByTestId(`chart-${metric}`)).queryAllByTestId("chart-run").map((p) => p.getAttribute("d"));

describe("ServerDetailPage: resource history", () => {
  it("draws missing buckets as gaps, a real 0 at the bottom, and names the latest and highest value", async () => {
    // The second bucket has no reading at all, as when the relay did not answer.
    mGetServerMetrics.mockResolvedValue(
      historyOf([10, null, 90, 30, null], [0, null, null, null, 50], [null, null, null, null, null]),
    );
    await renderPage();

    const cpu = await screen.findByRole("img", { name: "CPU, last 24 hours: Latest 30% (2 Jan, 12:15), highest 90%" });
    // A lone reading is a wider dot; nothing spans the missing bucket.
    expect(runs("cpu")).toEqual(["M 0 87.6 h 0", "M 500 12.4 L 750 68.8"]);
    expect(within(cpu).getAllByTestId("chart-run").map((p) => p.getAttribute("stroke-width"))).toEqual(["4", "2"]);
    // The dot of a reading in the first or last bucket reaches past the edge.
    expect(cpu).toHaveStyle({ overflow: "visible" });
    expect(runs("ram")).toEqual(["M 0 97 h 0", "M 1000 50 h 0"]);
    expect(runs("disk")).toEqual([]);
    expect(screen.getByRole("img", { name: "Disk, last 24 hours: No readings" })).toBeInTheDocument();
    expect(screen.getByText("Each point is an average over 5 minutes. A gap means there was no reading.")).toBeInTheDocument();
  });

  it("asks for the chosen range and labels the charts with it", async () => {
    mGetServerMetrics.mockResolvedValue(historyOf([10, 20, 30]));
    const times = () =>
      Array.from(within(screen.getByTestId("chart-cpu")).getByTestId("chart-times").children, (c) => c.textContent);
    const user = await renderPage();
    await screen.findByRole("img", { name: /^CPU, last 24 hours/ });
    expect(mGetServerMetrics.mock.calls).toEqual([["srv-a", "24h"]]);
    // 24 hours starts and ends at the same clock time, so the ends carry the day.
    expect(times()).toEqual(["2 Jan, 12:00", "12:05", "2 Jan, 12:10"]);

    for (const [label, range, text] of [["7 days", "7d", "last 7 days"], ["30 days", "30d", "last 30 days"]]) {
      await user.click(screen.getByRole("button", { name: label }));
      await screen.findByRole("img", { name: new RegExp(`^CPU, ${text}`) });
      expect(mGetServerMetrics).toHaveBeenLastCalledWith("srv-a", range);
      expect(times()).toEqual(["2 Jan", "2 Jan", "2 Jan"]);
      expect(screen.getByRole("button", { name: label })).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByRole("button", { name: "24 hours" })).toHaveAttribute("aria-pressed", "false");
    }

    // The charts of the previous range go as soon as another one is chosen.
    mGetServerMetrics.mockImplementation(() => new Promise(() => {}));
    await user.click(screen.getByRole("button", { name: "24 hours" }));
    expect(screen.queryByRole("img", { name: /^CPU/ })).not.toBeInTheDocument();
    expect(screen.getByText("Loading resource history")).toBeInTheDocument();
  });

  it("keeps the selected range when the answer for an earlier one arrives late", async () => {
    let answerFirst!: (value: unknown) => void;
    mGetServerMetrics.mockImplementationOnce(() => new Promise((resolve) => { answerFirst = resolve; }));
    mGetServerMetrics.mockResolvedValue(historyOf([50, 60]));
    const user = await renderPage();
    await user.click(screen.getByRole("button", { name: "7 days" }));
    await screen.findByRole("img", { name: /^CPU, last 7 days: Latest 60%/ });
    await act(async () => answerFirst(historyOf([10, 20])));

    expect(screen.getByRole("img", { name: /^CPU, last 7 days: Latest 60%/ })).toBeInTheDocument();
  });

  it.each([
    ["loading", () => new Promise(() => {}), "Loading resource history"],
    ["no samples yet", () => Promise.resolve(historyOf([null, null])), "No samples in the last 24 hours yet."],
    ["request failed", () => Promise.reject(new Error("boom")), "The resource history could not be loaded. It is tried again every minute."],
  ])("%s: says so and leaves the rest of the page alone", async (_name, answer, text) => {
    mGetServerMetrics.mockImplementation(answer as () => Promise<unknown>);
    await renderPage();

    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByRole("img", { name: /^CPU/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rollback" })).toBeEnabled();
  });

  it("reloads the history once a minute, not with faster page polling", async () => {
    vi.useFakeTimers();
    mGetServer.mockResolvedValue(SERVER);
    mGetApps.mockResolvedValue(APPS);
    mSyncServer.mockResolvedValue({ synced: true, apps: 1, created: 0, updated: 0 });
    mGetServerMetrics.mockResolvedValue(historyOf([10, 20]));
    const view = render(
      <Providers>
        <ServerDetailPage />
      </Providers>,
    );
    await flush();

    await tick(59_999);
    expect(mGetServerMetrics).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(mGetServerMetrics).toHaveBeenCalledTimes(2);

    view.unmount();
    await tick(120_000);
    expect(mGetServerMetrics).toHaveBeenCalledTimes(2);
  });

  it("tries again after a failed request, and keeps the charts when a later refresh fails", async () => {
    vi.useFakeTimers();
    mGetServer.mockResolvedValue(SERVER);
    mGetApps.mockResolvedValue(APPS);
    mSyncServer.mockResolvedValue({ synced: true, apps: 1, created: 0, updated: 0 });
    mGetServerMetrics
      .mockRejectedValueOnce(new Error("boom"))
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(historyOf([10, 20]))
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue(historyOf([10, 40]));
    render(
      <Providers>
        <ServerDetailPage />
      </Providers>,
    );
    await flush();
    const failed = /could not be loaded/;
    const outdated = /The last refresh failed/;
    const latest = (value: number) => screen.queryByRole("img", { name: new RegExp(`^CPU, last 24 hours: Latest ${value}%`) });
    expect(screen.getByText(failed)).toBeInTheDocument();

    // A second failure without a success before it keeps no history to call outdated.
    await tick(60_000);
    expect(screen.getByText(failed)).toBeInTheDocument();
    expect(screen.queryByText(outdated)).not.toBeInTheDocument();

    await tick(60_000);
    expect(latest(20)).toBeInTheDocument();
    expect(screen.queryByText(failed)).not.toBeInTheDocument();
    expect(screen.queryByText(outdated)).not.toBeInTheDocument();

    await tick(60_000);
    expect(latest(20)).toBeInTheDocument();
    expect(screen.getByText(outdated)).toBeInTheDocument();
    expect(screen.queryByText(failed)).not.toBeInTheDocument();

    await tick(60_000);
    expect(latest(40)).toBeInTheDocument();
    expect(screen.queryByText(outdated)).not.toBeInTheDocument();

    // Another range never shows the kept history of this one.
    mGetServerMetrics.mockRejectedValue(new Error("boom"));
    await click(screen.getByRole("button", { name: "7 days" }));
    expect(screen.getByText(failed)).toBeInTheDocument();
    expect(screen.queryByRole("img", { name: /^CPU/ })).not.toBeInTheDocument();
  });
});

describe("ServerDetailPage: alert switch", () => {
  it("shows no switch when the server answer does not say whether alerts are on", async () => {
    await renderPage();
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  });

  // A reload carries the value the server had when it was asked.
  it.each([
    [true, "before", !true],
    [false, "before", !false],
    [true, "during", !true],
    [false, "during", !false],
    [true, "after", true],
    [false, "after", false],
  ])("stored %s, reload started %s the save: the switch then shows %s", async (stored, when, shown) => {
    let answerReload!: () => void;
    let finishSave!: () => void;
    mSetServerAlerts.mockImplementation(() => new Promise((resolve) => { finishSave = () => resolve({ server: {} }); }));
    const control = await renderWithAlerts(stored);
    const user = userEvent.setup();
    const reload = async () => {
      mGetServer.mockImplementationOnce(
        () => new Promise((resolve) => { answerReload = () => resolve({ server: { ...SERVER.server, alertsEnabled: stored } }); }),
      );
      await user.click(screen.getByRole("button", { name: "Sync from Relay" }));
    };

    if (when === "before") await reload();
    await user.click(control);
    if (when === "during") await reload();
    await act(async () => finishSave());
    // Asked after the save, so its value counts, here one changed elsewhere since.
    if (when === "after") await reload();
    await act(async () => answerReload());

    await screen.findByText("✓ Synced successfully");
    expect(control).toHaveProperty("checked", shown);
  });

  it.each([
    [true, "before"],
    [false, "before"],
    [true, "during"],
    [false, "during"],
  ])("stored %s, reload started %s the save and answered while it runs: a failed save returns to the stored value", async (stored, when) => {
    let answerReload!: () => void;
    let fail!: () => void;
    mSetServerAlerts.mockImplementation(() => new Promise((_resolve, reject) => { fail = () => reject(new Error("write failed")); }));
    const control = await renderWithAlerts(stored);
    const user = userEvent.setup();
    const reload = async () => {
      mGetServer.mockImplementationOnce(
        () => new Promise((resolve) => { answerReload = () => resolve({ server: { ...SERVER.server, alertsEnabled: !stored } }); }),
      );
      await user.click(screen.getByRole("button", { name: "Sync from Relay" }));
    };

    if (when === "before") await reload();
    await user.click(control);
    if (when === "during") await reload();
    await act(async () => answerReload());
    await screen.findByText("✓ Synced successfully");
    await act(async () => fail());

    expect(control).toHaveProperty("checked", stored);
  });

  async function renderWithAlerts(alertsEnabled: boolean) {
    mGetServer.mockResolvedValue({ server: { ...SERVER.server, alertsEnabled } });
    mGetApps.mockResolvedValue(APPS);
    mSyncServer.mockResolvedValue({ synced: true, apps: 1, created: 0, updated: 0 });
    render(
      <Providers>
        <ServerDetailPage />
      </Providers>,
    );
    return screen.findByRole("switch", { name: "Alerts for this server" });
  }

  it.each([
    [true, "Alerts turned off"],
    [false, "Alerts turned on"],
  ])("saves the change from stored %s and keeps it", async (stored, message) => {
    mSetServerAlerts.mockResolvedValue({ server: {} });
    const control = await renderWithAlerts(stored);
    expect(control).toHaveProperty("checked", stored);

    await userEvent.setup().click(control);

    expect(await screen.findByText(`✓ ${message}`)).toBeInTheDocument();
    expect(mSetServerAlerts.mock.calls).toEqual([["srv-a", !stored]]);
    expect(control).toHaveProperty("checked", !stored);
  });

  it.each([
    [true, "still on"],
    [false, "still off"],
  ])("returns to the stored value %s and says so when saving fails", async (stored, still) => {
    let fail!: (err: Error) => void;
    mSetServerAlerts.mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
    const control = await renderWithAlerts(stored);
    const user = userEvent.setup();

    await user.click(control);
    expect(control).toHaveProperty("checked", !stored);
    expect(control).toHaveAttribute("aria-busy", "true");
    // A second click while saving sends nothing.
    await user.click(control);
    expect(mSetServerAlerts).toHaveBeenCalledTimes(1);
    await act(async () => fail(new Error("write failed")));

    expect(await screen.findByRole("alert")).toHaveTextContent(`Alerts could not be changed, they are ${still}: write failed`);
    expect(control).toHaveProperty("checked", stored);
    expect(control).toHaveAttribute("aria-busy", "false");
  });
});

describe("ServerDetailPage: device", () => {
  const at = (hour: number) => new Date(2026, 0, 2, hour, 5).toISOString();
  const DEVICE = { ...SERVER.server, relayRole: "metrics", platform: "darwin", alertsEnabled: true, alertUnreachable: false };
  const reading = (start: string) => ({ bucketSeconds: 300, buckets: [{ start, cpuPercent: 1, memoryPercent: 1, diskPercent: 1 }] });

  function renderDevice(over: Record<string, unknown> = {}) {
    mGetServer.mockResolvedValue({ server: { ...DEVICE, ...over } });
    mGetServerRelayStatus.mockResolvedValue({ relayRevision: null, latestRevision: null, relayOutdated: null, state: "unknown" });
    render(
      <StrictMode>
        <Providers>
          <ServerDetailPage />
        </Providers>
      </StrictMode>,
    );
  }

  it("shows history, alerts and the last contact, no app action, and sends no app request", async () => {
    mGetServerMetrics.mockResolvedValue(reading(at(12)));
    renderDevice();

    expect(await screen.findByText("macOS · Metrics · 1.2.3.4 · Last contact 2 Jan, 12:05")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "Resource history" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Alerts for this device" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "Unreachable alert" })).not.toBeChecked();
    // The three range buttons are all there is to press.
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["24 hours", "7 days", "30 days"]);
    expect(screen.queryByText(/apps? registered|No apps found/)).not.toBeInTheDocument();
    for (const request of [mGetApps, mSyncServer, mGetAppsUpstream]) expect(request).not.toHaveBeenCalled();
  });

  it("sends no app request when the page is left before the server answered", async () => {
    let answer!: (value: unknown) => void;
    mGetServer.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const view = render(
      <Providers>
        <ServerDetailPage />
      </Providers>,
    );
    view.unmount();
    await act(async () => answer(SERVER));

    expect(mGetApps).not.toHaveBeenCalled();
  });

  it("a server has no unreachable switch and keeps its actions", async () => {
    mGetServer.mockResolvedValue({ server: { ...SERVER.server, relayRole: "full", alertsEnabled: true, alertUnreachable: true } });
    mGetApps.mockResolvedValue(APPS);
    mSyncServer.mockResolvedValue({ synced: true, apps: 1, created: 0, updated: 0 });
    render(
      <Providers>
        <ServerDetailPage />
      </Providers>,
    );
    await screen.findByText("my-app");

    expect(screen.queryByText(/Does not fire|cannot update this relay/)).not.toBeInTheDocument();
    expect(screen.getAllByRole("switch")).toHaveLength(1);
    expect(screen.getByRole("switch", { name: "Alerts for this server" })).toBeInTheDocument();
    for (const name of ["Update relay", "Update via SSH (fallback)", "Re-install Relay", "Deploy"]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
  });

  it.each([
    ["online, tested after the newest reading", "online", at(14), () => Promise.resolve(reading(at(12))), "Last contact 2 Jan, 14:05", "status-dot-online"],
    ["offline, the failed test is no contact", "offline", at(14), () => Promise.resolve(reading(at(12))), "Last seen 2 Jan, 12:05", "status-dot-unknown"],
    ["timed out, no reading", "unknown", at(14), () => Promise.resolve({ buckets: [] }), "Last seen: no reading in the last 30 days", "status-dot-unknown"],
    ["offline, history fails", "offline", at(14), () => Promise.reject(new Error("boom")), "Last seen: not known", "status-dot-unknown"],
  ])("%s", async (_name, status, lastSeenAt, history, text, dot) => {
    mGetServerMetrics.mockImplementation(history);
    renderDevice({ status, lastSeenAt });

    const subtitle = await screen.findByText(`macOS · Metrics · 1.2.3.4 · ${text}`);
    const header = subtitle.closest(".page-header")!;
    expect(header.querySelector(".status-dot")).toHaveClass(dot);
    expect(within(header as HTMLElement).getByText(status)).toHaveClass(status === "online" ? "badge-success" : "badge-neutral");
  });

  it("shows the stored status and last contact once the history answered, not waiting for a slow relay", async () => {
    mGetServerMetrics.mockResolvedValue(reading(at(12)));
    mGetServerSystem.mockReturnValue(new Promise(() => {}));
    renderDevice({ status: "offline" });

    expect(await screen.findByText("macOS · Metrics · 1.2.3.4 · Last seen 2 Jan, 12:05")).toBeInTheDocument();
    expect(screen.getByText("offline")).toHaveClass("badge-neutral");
  });

  it("follows the live reading every minute, whatever the stored status says", async () => {
    vi.useFakeTimers();
    mGetServerMetrics.mockResolvedValue(reading(at(12)));
    mGetServerSystem.mockResolvedValue({});
    // The failed test that stored "offline" also set lastSeenAt: it is no contact.
    renderDevice({ status: "offline", lastSeenAt: at(14) });
    await flush();
    expect(screen.getByText("macOS · Metrics · 1.2.3.4 · Last contact 2 Jan, 12:05")).toBeInTheDocument();
    expect(screen.getByText("online")).toHaveClass("badge-success");

    mGetServerSystem.mockRejectedValue(Object.assign(new Error("unreachable"), { status: 502 }));
    await tick(60_000);
    expect(screen.getByText("macOS · Metrics · 1.2.3.4 · Last seen 2 Jan, 12:05")).toBeInTheDocument();
    expect(screen.getByText("offline")).toHaveClass("badge-neutral");

    // The panel failing says nothing about the device: the stored status is back.
    mGetServerSystem.mockRejectedValue(new TypeError("Failed to fetch"));
    await tick(60_000);
    expect(screen.getByText("offline")).toBeInTheDocument();
    mGetServerSystem.mockResolvedValue({});
    await tick(60_000);
    expect(screen.getByText("online")).toBeInTheDocument();
  });

  it("shows a stored online again when a panel error follows an unreachable reading", async () => {
    vi.useFakeTimers();
    mGetServerMetrics.mockResolvedValue(reading(at(12)));
    mGetServerSystem.mockRejectedValue(Object.assign(new Error("unreachable"), { status: 502 }));
    renderDevice({ status: "online" });
    await flush();
    expect(screen.getByText("offline")).toBeInTheDocument();

    mGetServerSystem.mockRejectedValue(Object.assign(new Error("boom"), { status: 500 }));
    await tick(60_000);
    expect(screen.getByText("online")).toHaveClass("badge-success");
  });

  it.each([
    ["between two looks", true],
    ["while a reading is pending", false],
  ])("asks nothing more once the page is left %s", async (_name, answered) => {
    vi.useFakeTimers();
    let answer!: (value: unknown) => void;
    mGetServerMetrics.mockResolvedValue(reading(at(12)));
    mGetServerSystem.mockReturnValue(answered ? Promise.resolve({}) : new Promise((resolve) => { answer = resolve; }));
    mGetServer.mockResolvedValue({ server: DEVICE });
    mGetServerRelayStatus.mockResolvedValue({ relayRevision: null, latestRevision: null, relayOutdated: null, state: "unknown" });
    const view = render(
      <Providers>
        <ServerDetailPage />
      </Providers>,
    );
    await flush();
    const requests = () => [mGetServer, mGetServerSystem, mGetServerMetrics, mGetServerRelayStatus].map((m) => m.mock.calls.length);
    // The first look has gone out before the page is left.
    expect(mGetServerSystem).toHaveBeenCalled();
    const asked = requests();

    view.unmount();
    if (!answered) await act(async () => answer({}));
    await tick(300_000);

    expect(requests()).toEqual(asked);
  });

  it("says at the unreachable alert that it needs the alerts of the device", async () => {
    renderDevice();

    const control = await screen.findByRole("switch", { name: "Unreachable alert" });
    expect(control).toHaveAccessibleDescription("Does not fire while the alerts for this device are off.");
    expect(screen.getByRole("switch", { name: "Alerts for this device" })).not.toHaveAccessibleDescription();
  });

  it.each([
    [true, true],
    [false, false],
    [null, false],
  ])("relay outdated %s: says how the device's relay is updated: %s", async (relayOutdated, says) => {
    mGetServer.mockResolvedValue({ server: DEVICE });
    mGetServerRelayStatus.mockResolvedValue({ relayRevision: "a".repeat(40), latestRevision: "b".repeat(40), relayOutdated, state: "x" });
    render(
      <Providers>
        <ServerDetailPage />
      </Providers>,
    );
    await screen.findByRole("switch", { name: "Unreachable alert" });
    await act(async () => {});

    expect(screen.queryByText(/The panel cannot update this relay\./) !== null).toBe(says);
  });

  it("looks up the last contact again every minute and keeps it when that fails", async () => {
    vi.useFakeTimers();
    let answer = () => Promise.resolve(reading(at(12)));
    mGetServerMetrics.mockImplementation(() => answer());
    renderDevice({ status: "online" });
    await flush();

    answer = () => Promise.resolve(reading(at(13)));
    await tick(60_000);
    expect(screen.getByText(/Last contact 2 Jan, 13:05/)).toBeInTheDocument();
    answer = () => Promise.reject(new Error("boom"));
    await tick(60_000);
    expect(screen.getByText(/Last contact 2 Jan, 13:05/)).toBeInTheDocument();
  });

  it.each([
    [false, "Unreachable alerts turned on"],
    [true, "Unreachable alerts turned off"],
  ])("saves the unreachable alert from stored %s", async (stored, message) => {
    mSetServerUnreachableAlert.mockResolvedValue({ server: {} });
    renderDevice({ alertUnreachable: stored });
    const control = await screen.findByRole("switch", { name: "Unreachable alert" });

    await userEvent.setup().click(control);

    expect(await screen.findByText(`✓ ${message}`)).toBeInTheDocument();
    expect(mSetServerUnreachableAlert.mock.calls).toEqual([["srv-a", !stored]]);
    expect(mSetServerAlerts).not.toHaveBeenCalled();
    expect(control).toHaveProperty("checked", !stored);
  });
});
