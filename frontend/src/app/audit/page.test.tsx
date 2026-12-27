import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AUDIT_ACTIONS } from "@/lib/audit-actions";
import AuditPage from "./page";

// The audit page renders one event twice: the filter select's option shows
// the label map's label, the ActionBadge renders the same label. These tests
// pin both to the single AUDIT_ACTIONS label map, and pin the map to the
// action strings the backend actually writes (verified with
// `rg -n "audit\(" backend/src`).

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    getAuditLog: (...args: unknown[]) => mGetAuditLog(...args),
  };
});

const mGetAuditLog = vi.fn();

const REAL_ACTIONS: Array<[value: string, label: string]> = [
  ["deploy", "Deploy"],
  ["rollback", "Rollback"],
  ["bulk-deploy", "Bulk deploy"],
  ["server.create", "Server created"],
  ["server.update", "Server updated"],
  ["server.delete", "Server deleted"],
  ["server.probe-vps.success", "Probe VPS success"],
  ["server.probe-vps.failed", "Probe VPS failed"],
  ["server.install-relay.success", "Relay install success"],
  ["server.install-relay.failed", "Relay install failed"],
  ["server.reinstall-relay.success", "Relay reinstall success"],
  ["server.reinstall-relay.failed", "Relay reinstall failed"],
  ["server.update-relay-image.success", "Relay image update success"],
  ["server.update-relay-image.failed", "Relay image update failed"],
  ["server.relay-self-update.success", "Relay self-update success"],
  ["server.relay-self-update.pending", "Relay self-update pending"],
  ["server.relay-self-update.failed", "Relay self-update failed"],
  ["api_key.create", "API key created"],
  ["api_key.revoke", "API key revoked"],
  ["app.env.updated", "Env updated"],
  ["app.required_env_keys.updated", "Required env keys updated"],
  ["app.secret.set", "Secret set"],
  ["app.secret.delete", "Secret deleted"],
  ["app.live_url", "Live URL updated"],
  ["schedule.create", "Schedule created"],
  ["schedule.cancel", "Schedule cancelled"],
  ["user.login", "User login"],
];

function entry(id: string, action: string, target: string) {
  return {
    id,
    action,
    target,
    detail: null,
    actor: "panel",
    createdAt: new Date(Date.now() - 60_000).toISOString(),
  };
}

const AUDIT_LIST = {
  entries: [
    entry("au-1", "server.create", "vps-01"),
    entry("au-2", "app.env.updated", "agent-tasks"),
    entry("au-3", "legacy.thing", "old-row"),
  ],
  total: 3,
};

async function renderPage() {
  mGetAuditLog.mockResolvedValue(AUDIT_LIST);
  const user = userEvent.setup();
  render(<AuditPage />);
  await screen.findByText("vps-01");
  return user;
}

function filterSelect(): HTMLSelectElement {
  return screen.getByRole("combobox", { name: "Filter by action" });
}

function optionOf(label: string): HTMLOptionElement {
  // The labels also appear as badges in the table, so read the option
  // inside the select, not by text alone.
  return within(filterSelect()).getByRole("option", { name: label });
}

function rowOf(target: string): HTMLTableRowElement {
  const cell = screen.getByText(target);
  const row = cell.closest("tr");
  if (!row) throw new Error(`no row for target ${target}`);
  return row;
}

function badgeOf(target: string): HTMLElement {
  const badge = rowOf(target).querySelector(".badge");
  if (!badge) throw new Error(`no badge in row for target ${target}`);
  return badge as HTMLElement;
}

afterEach(() => {
  vi.resetAllMocks();
});

describe("AuditPage - one label map for badges and filter options", () => {
  it("shows a known action's badge as its label, never the raw value", async () => {
    await renderPage();
    expect(badgeOf("agent-tasks")).toHaveTextContent("Env updated");
    expect(screen.queryByText("app.env.updated")).not.toBeInTheDocument();
  });

  it("the badge and the filter option of the same action carry the same label", async () => {
    await renderPage();
    const option = optionOf("Server created");
    expect(badgeOf("vps-01")).toHaveTextContent("Server created");
    expect(badgeOf("vps-01").textContent).toBe(option.textContent);
  });

  it("an unknown action keeps rendering its raw value with badge-neutral", async () => {
    await renderPage();
    expect(badgeOf("old-row")).toHaveTextContent("legacy.thing");
    expect(badgeOf("old-row")).toHaveClass("badge-neutral");
  });

  it("the label map covers exactly the actions the backend emits", () => {
    expect(AUDIT_ACTIONS.map((a) => a.value).slice().sort()).toEqual(
      REAL_ACTIONS.map(([value]) => value).slice().sort(),
    );
  });

  it("the filter offers All actions first and every real action with the map's label, in order", async () => {
    await renderPage();
    const options = within(filterSelect()).getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([
      "All actions",
      ...AUDIT_ACTIONS.map((a) => a.label),
    ]);
    expect(options[0]).toHaveTextContent("All actions");
    expect(filterSelect()).toHaveValue("");
  });

  it("choosing an action queries it from the first page, also from a later page; All actions clears the filter", async () => {
    const bigPage = {
      entries: Array.from({ length: 50 }, (_, i) => entry(`au-b${i}`, "deploy", `deploys-${i}`)),
      total: 60,
    };
    mGetAuditLog.mockResolvedValue(bigPage);
    const user = userEvent.setup();
    render(<AuditPage />);
    await screen.findByText("deploys-0");

    await user.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() =>
      expect(mGetAuditLog).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 50 })),
    );

    await user.selectOptions(filterSelect(), "app.env.updated");
    await waitFor(() =>
      expect(mGetAuditLog).toHaveBeenLastCalledWith(
        expect.objectContaining({ action: "app.env.updated", offset: 0 }),
      ),
    );
    expect(filterSelect()).toHaveValue("app.env.updated");

    await user.selectOptions(filterSelect(), optionOf("All actions"));
    await waitFor(() =>
      expect(mGetAuditLog).toHaveBeenLastCalledWith(
        expect.objectContaining({ action: undefined, offset: 0 }),
      ),
    );
    expect(filterSelect()).toHaveValue("");
  });

  it("the select shows the active choice while loading and in the empty state", async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    mGetAuditLog.mockImplementation(() => new Promise((resolve) => resolvers.push(resolve)));
    const user = userEvent.setup();
    render(<AuditPage />);
    await waitFor(() => expect(resolvers).toHaveLength(1));
    await act(async () => resolvers[0](AUDIT_LIST));
    await screen.findByText("vps-01");

    await user.selectOptions(filterSelect(), "app.secret.set");
    await waitFor(() => expect(resolvers).toHaveLength(2));
    expect(filterSelect()).toHaveValue("app.secret.set");
    expect(document.querySelector(".skeleton")).toBeInTheDocument();

    await act(async () => resolvers[1]({ entries: [], total: 0 }));
    await screen.findByText("No audit entries");
    expect(filterSelect()).toHaveValue("app.secret.set");
  });

  it("re-renders the rows a filter's fetch returns through the same label map", async () => {
    mGetAuditLog
      .mockResolvedValueOnce(AUDIT_LIST)
      .mockResolvedValue({ entries: [entry("au-4", "app.secret.set", "telerithm")], total: 1 });
    const user = userEvent.setup();
    render(<AuditPage />);
    await screen.findByText("vps-01");

    await user.selectOptions(filterSelect(), "app.secret.set");
    await screen.findByText("telerithm");
    expect(badgeOf("telerithm")).toHaveTextContent("Secret set");
    expect(screen.queryByText("app.secret.set")).not.toBeInTheDocument();
  });

  it("a late answer for a superseded filter choice does not reach the list", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    mGetAuditLog.mockImplementation((params: { action?: string }) =>
      new Promise((resolve, reject) => pending.set(params.action ?? "", { resolve, reject })),
    );
    const user = userEvent.setup();
    render(<AuditPage />);
    await waitFor(() => expect(pending.has("")).toBe(true));
    await user.selectOptions(filterSelect(), "app.env.updated");
    await waitFor(() => expect(pending.has("app.env.updated")).toBe(true));

    // The first request answers (with an error) while the new choice is
    // still loading: superseded, so nothing is logged and the list stays
    // in its loading state instead of showing an old choice's answer.
    await act(async () => {
      pending.get("")!.reject(new Error("stale answer"));
      await Promise.resolve();
    });
    expect(errors).not.toHaveBeenCalled();
    expect(document.querySelector(".skeleton")).toBeInTheDocument();
    expect(screen.queryByText("vps-01")).not.toBeInTheDocument();

    await act(async () =>
      pending.get("app.env.updated")!.resolve({
        entries: [entry("au-9", "app.env.updated", "fresh-row")],
        total: 1,
      }),
    );
    await screen.findByText("fresh-row");

    // Arrow-keying two steps starts one request per step; the superseded
    // answer, landing after the current one, must not replace its list.
    await user.selectOptions(filterSelect(), "user.login");
    await waitFor(() => expect(pending.has("user.login")).toBe(true));
    await user.selectOptions(filterSelect(), "rollback");
    await waitFor(() => expect(pending.has("rollback")).toBe(true));
    await act(async () =>
      pending.get("rollback")!.resolve({ entries: [entry("au-10", "rollback", "rb-row")], total: 1 }),
    );
    await screen.findByText("rb-row");
    await act(async () =>
      pending.get("user.login")!.resolve({ entries: [entry("au-11", "user.login", "login-row")], total: 1 }),
    );
    expect(screen.queryByText("login-row")).not.toBeInTheDocument();
    expect(screen.getByText("rb-row")).toBeInTheDocument();
    errors.mockRestore();
  });
});

// A global nth-child rule would hide columns 4 and 5 of every .table on
// mobile, which for this page would mean Actor and When: the two columns
// that say who did what. Hiding is per-column, so only Detail is marked
// secondary here.
describe("AuditPage - mobile column marking", () => {
  it("marks only the Detail column with col-hide-mobile", async () => {
    await renderPage();

    const heads = [...document.querySelectorAll("thead th")];
    expect(heads.map((h) => h.textContent)).toEqual(["Action", "Target", "Detail", "Actor", "When"]);
    expect(heads[2]).toHaveClass("col-hide-mobile");
    for (const i of [0, 1, 3, 4]) expect(heads[i]).not.toHaveClass("col-hide-mobile");

    for (const target of ["vps-01", "agent-tasks", "old-row"]) {
      const cells = [...rowOf(target).children];
      expect(cells[2]).toHaveClass("col-hide-mobile");
      // Actor (3) and When (4) stay visible at 768px and below.
      expect(cells[3]).not.toHaveClass("col-hide-mobile");
      expect(cells[4]).not.toHaveClass("col-hide-mobile");
    }
  });
});

// Target and Actor can hold one long unbreakable value (an id like
// agent:claude_reviewer_xhigh), which would hold the table open past a
// 390px screen and push the When column out of the card. Those cells carry
// the opt-in wrap class; Action (a short label) and When ("Nm ago") do not.
describe("AuditPage - mobile wrapping of unbreakable values", () => {
  it("marks the Target and Actor cells with col-wrap-mobile, not Action or When", async () => {
    await renderPage();

    for (const target of ["vps-01", "agent-tasks", "old-row"]) {
      const cells = [...rowOf(target).children];
      expect(cells[1]).toHaveClass("col-wrap-mobile");
      expect(cells[3]).toHaveClass("col-wrap-mobile");
      expect(cells[0]).not.toHaveClass("col-wrap-mobile");
      expect(cells[4]).not.toHaveClass("col-wrap-mobile");
    }
  });
});
