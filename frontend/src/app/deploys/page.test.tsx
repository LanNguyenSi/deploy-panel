import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Providers } from "@/components/Providers";
import DeploysPage from "./page";

// PR #128 persists a step's output (a relay 4xx rejection or an SSE error)
// on stored deploys too, and the API's DeployDetail.steps type advertises
// it, but DeployDetailPanel never rendered it. These tests pin that the
// stored-history panel now shows the same step output the live panel does,
// via the shared DeployStepList/DeployStepRow component.

vi.mock("next/navigation", () => ({
  useParams: () => ({}),
}));

const mGetDeploys = vi.fn();
const mGetDeployDetail = vi.fn();

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    getDeploys: (...args: unknown[]) => mGetDeploys(...args),
    getDeployDetail: (...args: unknown[]) => mGetDeployDetail(...args),
  };
});

const DEPLOYS_LIST = {
  deploys: [
    {
      id: "deploy-1",
      serverId: "srv-a",
      appId: "app-a",
      commitBefore: "aaa",
      commitAfter: "bbb",
      status: "failed",
      duration: 4200,
      blocked: false,
      triggeredBy: "manual",
      createdAt: "2026-08-24T00:00:00.000Z",
      app: { name: "my-app" },
      server: { name: "srv-a", host: "1.2.3.4" },
    },
  ],
  total: 1,
};

async function renderPage() {
  mGetDeploys.mockResolvedValue(DEPLOYS_LIST);
  const user = userEvent.setup();
  render(
    <Providers>
      <DeploysPage />
    </Providers>,
  );
  await screen.findByText("my-app");
  return user;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("DeploysPage - stored deploy step output", () => {
  it("shows a failed step's stored output text in the detail panel", async () => {
    const user = await renderPage();
    mGetDeployDetail.mockResolvedValueOnce({
      deploy: {
        id: "deploy-1",
        serverId: "srv-a",
        appId: "app-a",
        commitBefore: "aaa",
        commitAfter: "bbb",
        status: "failed",
        duration: 4200,
        log: null,
        triggeredBy: "manual",
        createdAt: "2026-08-24T00:00:00.000Z",
        app: { name: "my-app", repoUrl: null, branch: "main" },
        server: { name: "srv-a", host: "1.2.3.4" },
        compareUrl: null,
        steps: [
          {
            name: "docker-compose-up",
            status: "failure",
            durationMs: 1200,
            output: "relay rejected: 403 forbidden",
          },
        ],
      },
    });

    await user.click(screen.getByText("my-app"));

    await waitFor(() =>
      expect(screen.getByText("relay rejected: 403 forbidden")).toBeInTheDocument(),
    );
  });

  it("renders an old-format stored preflight report (object steps) as its failed checks instead of crashing", async () => {
    const user = await renderPage();
    mGetDeployDetail.mockResolvedValueOnce({
      deploy: {
        id: "deploy-1",
        serverId: "srv-a",
        appId: "app-a",
        commitBefore: null,
        commitAfter: null,
        status: "failed",
        duration: null,
        log: null,
        triggeredBy: "manual",
        createdAt: "2026-08-24T00:00:00.000Z",
        app: { name: "my-app", repoUrl: null, branch: "main" },
        server: { name: "srv-a", host: "1.2.3.4" },
        compareUrl: null,
        steps: { passed: false, checks: [{ name: "disk", passed: false, message: "disk almost full", critical: true }] },
      },
    });

    await user.click(screen.getByText("my-app"));

    await waitFor(() => expect(screen.getByText("disk almost full")).toBeInTheDocument());
    expect(screen.queryByText("No step data available.")).not.toBeInTheDocument();
  });

  it("renders a step without output as before (no output block)", async () => {
    const user = await renderPage();
    mGetDeployDetail.mockResolvedValueOnce({
      deploy: {
        id: "deploy-1",
        serverId: "srv-a",
        appId: "app-a",
        commitBefore: "aaa",
        commitAfter: "bbb",
        status: "success",
        duration: 4200,
        log: null,
        triggeredBy: "manual",
        createdAt: "2026-08-24T00:00:00.000Z",
        app: { name: "my-app", repoUrl: null, branch: "main" },
        server: { name: "srv-a", host: "1.2.3.4" },
        compareUrl: null,
        steps: [{ name: "docker-compose-up", status: "success", durationMs: 800 }],
      },
    });

    await user.click(screen.getByText("my-app"));

    await waitFor(() => expect(screen.getAllByText("docker-compose-up").length).toBeGreaterThan(0));
    expect(screen.queryByText("Output")).not.toBeInTheDocument();
  });
});

describe("DeploysPage - keyboard access", () => {
  const detail = {
    deploy: {
      ...DEPLOYS_LIST.deploys[0],
      app: { name: "my-app", repoUrl: null, branch: "main" },
      compareUrl: null,
      steps: [{ name: "docker-compose-up", status: "success", durationMs: 800 }],
    },
  };

  it("each row has a keyboard toggle button that expands and collapses it", async () => {
    const user = await renderPage();
    mGetDeployDetail.mockResolvedValue(detail);
    const toggle = screen.getByRole("button", { name: "my-app" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    toggle.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(toggle).toHaveAttribute("aria-expanded", "true"));

    await user.keyboard(" ");
    await waitFor(() => expect(toggle).toHaveAttribute("aria-expanded", "false"));
  });

  it("renders the panel headings as h3 and the row's muted cells in secondary text only while expanded", async () => {
    const user = await renderPage();
    mGetDeployDetail.mockResolvedValue(detail);
    const row = screen.getByRole("button", { name: "my-app" }).closest("tr")!;
    const duration = row.children[4] as HTMLElement;
    const when = row.children[5] as HTMLElement;
    expect(duration.style.color).toBe("var(--muted)");
    expect(when.style.color).toBe("var(--muted)");

    await user.click(screen.getByRole("button", { name: "my-app" }));
    expect(await screen.findByRole("heading", { level: 3, name: "Commit Range" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 3, name: "Deploy Steps" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 4 })).not.toBeInTheDocument();
    expect(duration.style.color).toBe("var(--text-secondary)");
    expect(when.style.color).toBe("var(--text-secondary)");

    await user.click(screen.getByRole("button", { name: "my-app" }));
    await waitFor(() => expect(duration.style.color).toBe("var(--muted)"));
    expect(when.style.color).toBe("var(--muted)");
  });

  it("uses h2 for the trend section so heading levels do not skip", async () => {
    mGetDeploys.mockResolvedValue({
      deploys: [
        { ...DEPLOYS_LIST.deploys[0], id: "d1", duration: 1000 },
        { ...DEPLOYS_LIST.deploys[0], id: "d2", duration: 2000 },
        { ...DEPLOYS_LIST.deploys[0], id: "d3", duration: 3000 },
      ],
      total: 3,
    });
    render(
      <Providers>
        <DeploysPage />
      </Providers>,
    );
    await screen.findAllByText("my-app");
    expect(screen.getByRole("heading", { level: 2, name: "Deploy Duration Trend" })).toBeInTheDocument();
  });
});

describe("DeploysPage - status labels and filter", () => {
  function listWith(rows: Array<{ id: string; status: string; blocked: boolean }>) {
    return {
      total: rows.length,
      deploys: rows.map((r) => ({
        ...DEPLOYS_LIST.deploys[0],
        ...r,
        app: { name: `app-${r.id}` },
      })),
    };
  }

  it("labels a blocked failed deploy 'Blocked (preflight)' and a plain failure 'Failed'", async () => {
    mGetDeploys.mockResolvedValue(
      listWith([
        { id: "b", status: "failed", blocked: true },
        { id: "f", status: "failed", blocked: false },
        { id: "i", status: "interrupted", blocked: false },
        { id: "s", status: "success", blocked: false },
      ]),
    );
    render(
      <Providers>
        <DeploysPage />
      </Providers>,
    );
    await screen.findByText("app-b");
    const rowOf = (name: string) => screen.getByText(name).closest("tr")!;
    expect(rowOf("app-b").textContent).toContain("Blocked (preflight)");
    expect(rowOf("app-f").textContent).toContain("Failed");
    expect(rowOf("app-f").textContent).not.toContain("Blocked");
    expect(rowOf("app-i").textContent).toContain("Interrupted");
    expect(rowOf("app-s").textContent).toContain("Success");
  });

  it("labels a failed deploy by its rollback outcome: healthy rollback is 'Failed, rolled back (healthy)', an outage stays 'Failed'", async () => {
    mGetDeploys.mockResolvedValue(
      listWith([
        { id: "h", status: "failed", blocked: false, outcome: "rolled_back_healthy" },
        { id: "o", status: "failed", blocked: false, outcome: "outage" },
        { id: "n", status: "failed", blocked: false },
      ]),
    );
    render(
      <Providers>
        <DeploysPage />
      </Providers>,
    );
    await screen.findByText("app-h");
    const rowOf = (name: string) => screen.getByText(name).closest("tr")!;
    expect(rowOf("app-h").textContent).toContain("Failed, rolled back (healthy)");
    expect(rowOf("app-o").textContent).toContain("Failed");
    expect(rowOf("app-o").textContent).not.toContain("Rolled back");
    expect(rowOf("app-n").textContent).toContain("Failed");
  });

  it("the detail panel explains a healthy rollback and calls out an unhealthy one", async () => {
    const user = await renderPage();
    const detail = (outcome: string, healthStatus: string) => ({
      deploy: {
        id: "deploy-1", serverId: "srv-a", appId: "app-a", commitBefore: "aaa", commitAfter: "bbb", status: "failed",
        duration: 4200, log: null, triggeredBy: "manual", createdAt: "2026-08-24T00:00:00.000Z",
        app: { name: "my-app", repoUrl: null, branch: "main" }, server: { name: "srv-a", host: "1.2.3.4" },
        outcome,
        steps: [
          { name: "health check", status: "failure", durationMs: 1 },
          { name: "rollback: health check", status: healthStatus, durationMs: 1 },
        ],
        compareUrl: null,
      },
    });
    mGetDeployDetail.mockResolvedValueOnce(detail("rolled_back_healthy", "success"));
    await user.click(screen.getByText("my-app"));
    expect(await screen.findByTestId("deploy-outcome-note")).toHaveClass("alert-warning");
    await user.click(screen.getByText("my-app"));
    mGetDeployDetail.mockResolvedValueOnce(detail("outage", "failure"));
    await user.click(screen.getByText("my-app"));
    await waitFor(() => expect(screen.getByTestId("deploy-outcome-note")).toHaveClass("alert-danger"));
  });

  it("offers an Interrupted status filter that queries status=interrupted", async () => {
    mGetDeploys.mockResolvedValue(listWith([{ id: "i", status: "interrupted", blocked: false }]));
    const user = userEvent.setup();
    render(
      <Providers>
        <DeploysPage />
      </Providers>,
    );
    await screen.findByText("app-i");
    await user.click(screen.getByRole("button", { name: "Interrupted" }));
    await waitFor(() =>
      expect(mGetDeploys).toHaveBeenCalledWith(expect.objectContaining({ status: "interrupted" })),
    );
    // The history page lists every row, the deploys refused as busy too.
    expect(mGetDeploys.mock.calls.filter(([params]) => params.excludeBusy)).toEqual([]);
  });
});

// Mobile hiding moved from a global positional rule to a per-column class.
// This page's secondary columns are Commit and Duration (what the positional
// rule hid), and the expanded detail row spans every column, so it stays.
describe("DeploysPage - mobile column marking", () => {
  it("marks only Commit and Duration with col-hide-mobile", async () => {
    const user = await renderPage();

    const heads = [...document.querySelectorAll("thead th")];
    expect(heads.map((h) => h.textContent)).toEqual(["Status", "App", "Server", "Commit", "Duration", "When"]);
    for (const i of [3, 4]) expect(heads[i]).toHaveClass("col-hide-mobile");
    for (const i of [0, 1, 2, 5]) expect(heads[i]).not.toHaveClass("col-hide-mobile");

    const cells = [...screen.getByText("my-app").closest("tr")!.children];
    expect(cells).toHaveLength(6);
    for (const i of [3, 4]) expect(cells[i]).toHaveClass("col-hide-mobile");
    for (const i of [0, 1, 2, 5]) expect(cells[i]).not.toHaveClass("col-hide-mobile");

    mGetDeployDetail.mockResolvedValueOnce({
      deploy: {
        id: "deploy-1", serverId: "srv-a", appId: "app-a", commitBefore: "aaa", commitAfter: "bbb",
        status: "failed", duration: 4200, log: null, triggeredBy: "manual",
        createdAt: "2026-08-24T00:00:00.000Z",
        app: { name: "my-app", repoUrl: null, branch: "main" },
        server: { name: "srv-a", host: "1.2.3.4" },
        steps: [], compareUrl: null,
      },
    });
    await user.click(screen.getByText("my-app"));
    const detailRow = await waitFor(() => {
      const rows = [...document.querySelectorAll("tbody tr")];
      expect(rows).toHaveLength(2);
      return rows[1];
    });
    const detailCell = detailRow.children[0];
    expect(detailCell.getAttribute("colspan")).toBe("6");
    expect(detailCell).not.toHaveClass("col-hide-mobile");
  });
});

describe("DeploysPage - stored history warning", () => {
  const warning = "history entry for my-app was not saved (ENOSPC)";
  const steps = [{ name: "compose up", status: "success", durationMs: 1 }];

  // A rollback row keeps the raw relay answer as its log, which holds no steps.
  it.each<[string, unknown, string | undefined]>([
    ["a deploy with a warning", steps, warning],
    ["a rollback with a warning and no step list", { success: true }, warning],
    ["a deploy without one", steps, undefined],
  ])("%s", async (_label, stored, historyWarning) => {
    const user = await renderPage();
    mGetDeployDetail.mockResolvedValueOnce({
      deploy: {
        ...DEPLOYS_LIST.deploys[0],
        status: "success",
        log: null,
        app: { name: "my-app", repoUrl: null, branch: "main" },
        compareUrl: null,
        steps: stored,
        historyWarning,
      },
    });

    await user.click(screen.getByText("my-app"));

    await screen.findByText("Deploy Steps");
    const note = screen.queryByTestId("history-warning-note");
    if (historyWarning) {
      expect(note).toHaveTextContent(historyWarning);
      // A long token without a break point must wrap inside the note.
      expect(note?.style.overflowWrap).toBe("anywhere");
    } else expect(note).not.toBeInTheDocument();
  });
});
