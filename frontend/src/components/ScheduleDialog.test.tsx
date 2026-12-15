import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scheduleDeploy } from "@/lib/api";
import type { ScheduledDeployInfo } from "@/lib/api";
import { acquireInert, releaseInert } from "@/lib/inert";
import { ScheduleDialogProvider, useScheduleDialog } from "./ScheduleDialog";
import Sidebar from "./Sidebar";

// The dialog schedules a deploy for a future local time. These tests cover
// the a11y/keyboard contract (the findings these tests were written for):
// the date input has an accessible name and description, the title is an h2,
// and while the dialog is open the shell behind it is inert, focus starts in
// the date input, Tab/Shift+Tab stay inside, Escape closes, and focus goes
// back to the opener. The pattern mirrors ConfirmDialog.test.tsx.

vi.mock("@/lib/api", () => ({
  getScheduledDeploys: vi.fn(() => Promise.resolve({ scheduled: [] })),
  scheduleDeploy: vi.fn(() => Promise.resolve({ scheduled: {} as ScheduledDeployInfo })),
  cancelScheduledDeploy: vi.fn(() => Promise.resolve({ cancelled: true })),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/servers",
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("next/link", () => ({
  default: ({ href, className, children }: { href: string; className?: string; children?: React.ReactNode }) => (
    <a href={href} className={className}>
      {children}
    </a>
  ),
}));

function Opener({ onClose }: { onClose?: () => void }) {
  const scheduleDialog = useScheduleDialog();
  const [closedCount, setClosedCount] = useState(0);
  return (
    <div>
      <div data-testid="closed">{closedCount}</div>
      <button
        onClick={() => {
          void scheduleDialog("s1", "agent-tasks").then(() => {
            setClosedCount((c) => c + 1);
            onClose?.();
          });
        }}
      >
        open
      </button>
    </div>
  );
}

// Mirrors the real shell (AppShell.tsx): the skip link, the sidebar aside /
// mobile header and `.app-content` are direct children of `.app-layout`.
function Shell() {
  return (
    <ScheduleDialogProvider>
      <div className="app-layout">
        <a href="#" className="skip-link" data-testid="skip">
          Skip to main content
        </a>
        <aside data-testid="aside">side</aside>
        <header data-testid="header">head</header>
        <div className="app-content" data-testid="content">
          <Opener />
        </div>
      </div>
    </ScheduleDialogProvider>
  );
}

const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone ?? "Local time";

async function openDialog(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "open" }));
  const input = screen.getByLabelText("Deploy at");
  await waitFor(() => expect(input).toHaveFocus());
  return input;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("ScheduleDialog / ScheduleDialogProvider", () => {
  it("gives the datetime input the label, the timezone hint as description and the dialog a level-2 title", async () => {
    const user = userEvent.setup();
    render(<Shell />);
    await openDialog(user);

    const input = screen.getByLabelText("Deploy at");
    expect(input).toHaveAttribute("type", "datetime-local");
    expect(input).toHaveAccessibleDescription(new RegExp(TZ));

    expect(screen.getByRole("heading", { level: 2, name: "Schedule deploy" })).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toHaveAccessibleName("Schedule deploy");
  });

  it("gives the force checkbox a 24px target", async () => {
    const user = userEvent.setup();
    render(<Shell />);
    await openDialog(user);

    const box = screen.getByRole("checkbox");
    expect(box).toHaveStyle({ width: "24px", height: "24px", margin: "0px", flexShrink: "0" });
    expect(box.style.accentColor).toBe("var(--primary)");
  });

  it("announces submit errors via role=alert", async () => {
    const user = userEvent.setup();
    render(<Shell />);
    const input = await openDialog(user);

    fireEvent.change(input, { target: { value: "2020-01-01T10:00" } });
    await user.click(screen.getByRole("button", { name: "Schedule" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Cannot schedule in the past");
  });

  it("moves focus to the date input when it opens", async () => {
    const user = userEvent.setup();
    render(<Shell />);
    await user.click(screen.getByRole("button", { name: "open" }));

    await waitFor(() => expect(screen.getByLabelText("Deploy at")).toHaveFocus());
  });

  it("returns focus to the opener after Close, a backdrop click and Escape", async () => {
    const user = userEvent.setup();
    render(<Shell />);
    const opener = screen.getByRole("button", { name: "open" });

    for (const close of [
      async () => {
        await user.click(screen.getByRole("button", { name: "Close" }));
      },
      async () => {
        await user.click(screen.getByRole("dialog"));
      },
      async () => {
        fireEvent.keyDown(window, { key: "Escape" });
      },
    ]) {
      await user.click(opener);
      await waitFor(() => expect(screen.getByLabelText("Deploy at")).toHaveFocus());
      await close();
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      await waitFor(() => expect(opener).toHaveFocus());
    }
  });

  it("returns focus to the opener when Close follows a successful schedule", async () => {
    const user = userEvent.setup();
    render(<Shell />);
    const opener = screen.getByRole("button", { name: "open" });
    await openDialog(user);

    await user.click(screen.getByRole("button", { name: "Schedule" }));
    await waitFor(() => expect(scheduleDeploy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "Close" })).toBeEnabled());

    await user.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("inerts the shell while open and releases it after close", async () => {
    const user = userEvent.setup();
    render(<Shell />);
    const els = ["skip", "aside", "header", "content"].map((id) => screen.getByTestId(id));
    els.forEach((el) => expect(el).not.toHaveAttribute("inert"));

    await user.click(screen.getByRole("button", { name: "open" }));
    els.forEach((el) => expect(el).toHaveAttribute("inert"));

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    els.forEach((el) => expect(el).not.toHaveAttribute("inert"));
  });

  it("inerts the real Sidebar (its .sidebar element and mobile bar) while open and releases it after close", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <ScheduleDialogProvider>
        <div className="app-layout">
          <a href="#" className="skip-link">
            Skip to main content
          </a>
          <Sidebar />
          <div className="app-content">
            <Opener />
          </div>
        </div>
      </ScheduleDialogProvider>,
    );
    const sidebar = container.querySelector(".sidebar") as HTMLElement;
    const bar = container.querySelector(".mobile-bar") as HTMLElement;
    expect(sidebar).not.toHaveAttribute("inert");

    await user.click(screen.getByRole("button", { name: "open" }));
    expect(sidebar).toHaveAttribute("inert");
    expect(bar).toHaveAttribute("inert");

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(sidebar).not.toHaveAttribute("inert");
    expect(bar).not.toHaveAttribute("inert");
  });

  it("keeps a region inert that another feature acquired before the dialog opened", async () => {
    const user = userEvent.setup();
    render(<Shell />);
    const content = screen.getByTestId("content");
    acquireInert(content); // e.g. the mobile drawer's hold

    await user.click(screen.getByRole("button", { name: "open" }));
    expect(content).toHaveAttribute("inert");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    // The other holder's claim survives the dialog's release.
    expect(content).toHaveAttribute("inert");
    releaseInert(content);
    expect(content).not.toHaveAttribute("inert");
  });

  it("tabs input → checkbox → Close → Schedule, and Tab on the last wraps to the first preset", async () => {
    const user = userEvent.setup();
    render(<Shell />);
    const input = await openDialog(user);

    await user.tab();
    expect(screen.getByRole("checkbox")).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Schedule" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "In 1 hour" })).toHaveFocus();
    expect(input).not.toHaveFocus();
  });

  it("Shift+Tab from the first preset wraps to Schedule", async () => {
    const user = userEvent.setup();
    render(<Shell />);
    await openDialog(user);
    const first = screen.getByRole("button", { name: "In 1 hour" });
    first.focus();

    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "Schedule" })).toHaveFocus();
  });

  it("Tab with focus outside the panel goes to the first focusable, Shift+Tab to the last", async () => {
    const user = userEvent.setup();
    render(<Shell />);
    await openDialog(user);

    (document.activeElement as HTMLElement).blur();
    await user.tab();
    expect(screen.getByRole("button", { name: "In 1 hour" })).toHaveFocus();

    (document.activeElement as HTMLElement).blur();
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "Schedule" })).toHaveFocus();
  });

  it("recomputes the trap while submitting: with Close and Schedule disabled, the checkbox is last and Tab from it wraps to the first preset", async () => {
    const user = userEvent.setup();
    render(<Shell />);
    await openDialog(user);

    let resolveSchedule!: (v: { scheduled: ScheduledDeployInfo }) => void;
    vi.mocked(scheduleDeploy).mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveSchedule = res;
        }),
    );
    await user.click(screen.getByRole("button", { name: "Schedule" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Close" })).toBeDisabled());
    expect(screen.getByRole("button", { name: "Scheduling…" })).toBeDisabled();

    const checkbox = screen.getByRole("checkbox");
    checkbox.focus();
    await user.tab();
    expect(screen.getByRole("button", { name: "In 1 hour" })).toHaveFocus();

    resolveSchedule({ scheduled: {} as ScheduledDeployInfo });
    await waitFor(() => expect(screen.getByRole("button", { name: "Close" })).toBeEnabled());
  });

  it("Escape closes the dialog and resolves the pending scheduleDialog() once", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <ScheduleDialogProvider>
        <Opener onClose={onClose} />
      </ScheduleDialogProvider>,
    );

    await user.click(screen.getByRole("button", { name: "open" }));
    await waitFor(() => expect(screen.getByLabelText("Deploy at")).toHaveFocus());
    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("closed")).toHaveTextContent("1");
  });
});
