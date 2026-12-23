import { render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Providers } from "@/components/Providers";
import ScheduledPage from "./page";

// A global nth-child rule would hide columns 4 and 5 of every .table at
// 768px and below, which for this page would mean Force and Created
// (intended). Hiding is a per-column class, and the Actions cell carries
// the class that stacks its buttons so they fit a 390px screen.

const mGetScheduledDeploys = vi.fn();
const mCancelScheduledDeploy = vi.fn();

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    getScheduledDeploys: (...args: unknown[]) => mGetScheduledDeploys(...args),
    cancelScheduledDeploy: (...args: unknown[]) => mCancelScheduledDeploy(...args),
  };
});

const SCHEDULED = {
  scheduled: [
    {
      id: "sc-1",
      serverId: "srv-a",
      appName: "telerithm",
      scheduledFor: new Date(Date.now() + 3 * 3_600_000).toISOString(),
      force: true,
      status: "pending",
      deployId: null,
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      server: { name: "vps-01" },
    },
  ],
};

async function renderPage() {
  mGetScheduledDeploys.mockResolvedValue(SCHEDULED);
  render(
    <Providers>
      <ScheduledPage />
    </Providers>,
  );
  await screen.findByText("telerithm");
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("ScheduledPage - mobile column marking", () => {
  it("marks Force and Created as secondary and the Actions cell as stackable", async () => {
    await renderPage();

    const heads = [...document.querySelectorAll("thead th")];
    expect(heads.map((h) => h.textContent)).toEqual([
      "When",
      "Server",
      "App",
      "Force",
      "Created",
      "Actions",
    ]);
    for (const i of [3, 4]) expect(heads[i]).toHaveClass("col-hide-mobile");
    for (const i of [0, 1, 2, 5]) expect(heads[i]).not.toHaveClass("col-hide-mobile");

    const cells = [...screen.getByText("telerithm").closest("tr")!.children];
    expect(cells).toHaveLength(6);
    for (const i of [3, 4]) expect(cells[i]).toHaveClass("col-hide-mobile");
    // When, Server, App stay; the Actions cell stays visible and stacks.
    for (const i of [0, 1, 2, 5]) expect(cells[i]).not.toHaveClass("col-hide-mobile");
    expect(cells[5]).toHaveClass("col-actions-mobile");
    // The gap between the buttons comes from the stylesheet: an inline side
    // margin would also shift the stacked buttons apart on a phone.
    for (const button of within(cells[5] as HTMLElement).getAllByRole("button")) {
      expect(button.style.margin).toBe("");
      expect(button.style.marginRight).toBe("");
    }
  });

  // The mono When date, a long server name and a long app name are each one
  // unbreakable chunk that pushed the table past a 390px screen, so those
  // cells carry the wrap class. It is opt-in: the header and every other
  // cell must stay without it.
  it("marks only the When, Server and App cells as wrap-able", async () => {
    await renderPage();

    // The stylesheet narrows this table's side padding on a phone.
    expect(screen.getByRole("table")).toHaveClass("table-compact-mobile");

    const heads = [...document.querySelectorAll("thead th")];
    expect(heads[0]).not.toHaveClass("col-wrap-mobile");

    const cells = [...screen.getByText("telerithm").closest("tr")!.children];
    for (const i of [0, 1, 2]) expect(cells[i]).toHaveClass("col-wrap-mobile");
    for (const i of [3, 4, 5]) expect(cells[i]).not.toHaveClass("col-wrap-mobile");
  });

  it("gives the Force only filter checkbox a 24px target", async () => {
    await renderPage();
    const box = screen.getByRole("checkbox", { name: "Force only" });
    expect(box).toHaveStyle({ width: "24px", height: "24px", margin: "0px", flexShrink: "0" });
    expect(box.style.accentColor).toBe("var(--primary)");
  });

  // A single mono string broke inside the date or time token at 390px, so
  // the date and the time sit on their own lines and neither may wrap.
  it.each([
    ["de-DE", "29.11.2026", "14:04"],
    ["en-US", "11/29/2026", "02:04 PM"],
  ])("renders the When date and time as two separate nowrap lines (%s)", async (_locale, d, t) => {
    vi.spyOn(Date.prototype, "toLocaleDateString").mockReturnValue(d);
    const timeSpy = vi.spyOn(Date.prototype, "toLocaleTimeString").mockReturnValue(t);
    await renderPage();
    const date = screen.getByTestId("when-date");
    const time = screen.getByTestId("when-time");
    expect(date).not.toBe(time);
    expect(date.textContent).toBe(d);
    expect(time.textContent).toBe(t);
    expect(date).toHaveStyle({ whiteSpace: "nowrap" });
    expect(time).toHaveStyle({ whiteSpace: "nowrap" });
    expect(timeSpy).toHaveBeenCalledWith([], { hour: "2-digit", minute: "2-digit" });
  });
});
