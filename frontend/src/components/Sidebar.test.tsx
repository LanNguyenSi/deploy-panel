import { act, render, screen, waitFor } from "@testing-library/react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { useState, type ReactNode } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import Sidebar from "./Sidebar";
import { ConfirmProvider, useConfirm } from "./ConfirmDialog";

let currentPath = "/";
// One shared spy: useRouter is called on every render, so a fresh vi.fn()
// per call would make the navigation unobservable from the test.
const pushMock = vi.fn();

vi.mock("next/navigation", () => ({
  usePathname: () => currentPath,
  useRouter: () => ({ push: pushMock }),
}));

// Real next/link needs router context and would ask jsdom to navigate;
// render a plain anchor that only swallows the default navigation.
type MockLinkProps = { href: string; className?: string; children?: ReactNode };
vi.mock("next/link", () => ({
  default: ({ href, className, children }: MockLinkProps) => (
    <a href={href} className={className} onClick={(e) => e.preventDefault()}>
      {children}
    </a>
  ),
}));

type Listener = (e: { matches: boolean }) => void;
let listeners: Listener[] = [];
let currentMatches = false;

function mockViewport(mobile: boolean) {
  listeners = [];
  currentMatches = mobile;
  window.matchMedia = ((query: string) => ({
    get matches() {
      return currentMatches;
    },
    media: query,
    addEventListener: (_: string, l: Listener) => listeners.push(l),
    removeEventListener: (_: string, l: Listener) => {
      listeners = listeners.filter((x) => x !== l);
    },
  })) as unknown as typeof window.matchMedia;
}

function fireChange(matches: boolean) {
  currentMatches = matches;
  act(() => listeners.forEach((l) => l({ matches })));
}

// Two animation frames: the drawer moves focus into itself after that long.
function frames() {
  return act(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      ),
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  pushMock.mockReset();
  currentPath = "/";
});

describe("Sidebar inert state", () => {
  it("is inert on mobile while the drawer is closed", () => {
    mockViewport(true);
    const { container } = render(<Sidebar />);
    expect(container.querySelector(".sidebar")).toHaveAttribute("inert");
  });

  it("is not inert once the drawer is opened", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = render(<Sidebar />);
    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    expect(container.querySelector(".sidebar")).not.toHaveAttribute("inert");
  });

  it("is never inert on desktop", () => {
    mockViewport(false);
    const { container } = render(<Sidebar />);
    expect(container.querySelector(".sidebar")).not.toHaveAttribute("inert");
  });

  it("follows viewport changes between mobile and desktop", () => {
    mockViewport(true);
    const { container } = render(<Sidebar />);
    const aside = container.querySelector(".sidebar");
    expect(aside).toHaveAttribute("inert");
    fireChange(false);
    expect(aside).not.toHaveAttribute("inert");
    fireChange(true);
    expect(aside).toHaveAttribute("inert");
  });

  it("subscribes once and removes its viewport listener on unmount", () => {
    mockViewport(true);
    const { rerender, unmount } = render(<Sidebar />);
    expect(listeners).toHaveLength(1);
    rerender(<Sidebar />);
    expect(listeners).toHaveLength(1);
    unmount();
    expect(listeners).toHaveLength(0);
  });

  it("becomes inert after hydrating server markup on a mobile viewport", async () => {
    mockViewport(false);
    const html = renderToString(<Sidebar />);
    expect(html).not.toMatch(/<div[^>]*\bsidebar[^>]*\binert/);
    mockViewport(true);
    const host = document.createElement("div");
    host.innerHTML = html;
    document.body.appendChild(host);
    await act(async () => {
      hydrateRoot(host, <Sidebar />);
    });
    expect(host.querySelector(".sidebar")).toHaveAttribute("inert");
    host.remove();
  });
});

// Renders Sidebar next to a stand-in for the .app-content element AppShell
// renders around the page, so the drawer-open inertness of the page content
// can be observed. rerender re-renders the same tree (used to simulate the
// pathname change a nav link click causes through the real router).
function contentTree() {
  return (
    <div className="app-layout">
      <Sidebar />
      <div className="app-content">
        <button>Page button</button>
      </div>
    </div>
  );
}

function renderWithContent() {
  const { container, rerender } = render(contentTree());
  return { container, rerender };
}

describe("Sidebar mobile top bar landmark", () => {
  it("renders the mobile bar as a header (banner landmark), not a bare div", () => {
    mockViewport(true);
    const { container } = render(<Sidebar />);
    expect(container.querySelector(".mobile-bar")?.tagName).toBe("HEADER");
    expect(screen.getByRole("banner")).toBeInTheDocument();
  });

  it("keeps the mobile bar inert only while the drawer is open", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = render(<Sidebar />);
    const bar = container.querySelector(".mobile-bar") as HTMLElement;
    expect(bar).not.toHaveAttribute("inert");
    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    expect(bar).toHaveAttribute("inert");
    await user.keyboard("{Escape}");
    expect(bar).not.toHaveAttribute("inert");
  });
});

describe("Sidebar mobile drawer focus management", () => {
  it("makes the page content inert and moves focus into the drawer on open", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = renderWithContent();
    const content = container.querySelector(".app-content") as HTMLElement;
    const drawer = container.querySelector(".sidebar") as HTMLElement;
    expect(content).not.toHaveAttribute("inert");

    await user.click(screen.getByRole("button", { name: "Toggle menu" }));

    expect(content).toHaveAttribute("inert");
    // The focus move waits one animation frame (the drawer only becomes
    // visible through the CSS visibility transition).
    await waitFor(() => expect(drawer.contains(document.activeElement)).toBe(true));
  });

  it("removes the inertness and returns focus to the menu button on Escape", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = renderWithContent();
    const content = container.querySelector(".app-content") as HTMLElement;

    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    expect(content).toHaveAttribute("inert");

    await user.keyboard("{Escape}");

    expect(content).not.toHaveAttribute("inert");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Toggle menu" }));
  });

  it("removes the inertness and returns focus to the menu button on overlay click", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = renderWithContent();
    const content = container.querySelector(".app-content") as HTMLElement;

    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    expect(content).toHaveAttribute("inert");

    await user.click(container.querySelector(".sidebar-overlay") as HTMLElement);

    expect(content).not.toHaveAttribute("inert");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Toggle menu" }));
  });

  it("closes the drawer, un-inerts the page and returns focus on a nav link click", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container, rerender } = renderWithContent();
    const content = container.querySelector(".app-content") as HTMLElement;

    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    expect(content).toHaveAttribute("inert");

    await user.click(screen.getByRole("link", { name: "Servers" }));
    // The mocked router never changes the path itself; a real nav link click
    // closes the drawer through the pathname change, so update the path the
    // way the real router would and re-render.
    currentPath = "/servers";
    rerender(contentTree());

    expect(content).not.toHaveAttribute("inert");
    expect(screen.getByRole("button", { name: "Toggle menu" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Toggle menu" }));
  });
});

describe("Sidebar drawer close on viewport resize", () => {
  it("clears every drawer attribute when the viewport grows past the breakpoint", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = renderWithContent();
    const content = container.querySelector(".app-content") as HTMLElement;
    const bar = container.querySelector(".mobile-bar") as HTMLElement;
    const drawer = container.querySelector(".sidebar") as HTMLElement;
    const menuBtn = screen.getByRole("button", { name: "Toggle menu" });

    await user.click(menuBtn);
    expect(content).toHaveAttribute("inert");
    expect(bar).toHaveAttribute("inert");
    await waitFor(() => expect(drawer.contains(document.activeElement)).toBe(true));

    // Resize past the breakpoint: the drawer closes and nothing may stay
    // inert on desktop.
    fireChange(false);
    expect(content).not.toHaveAttribute("inert");
    expect(bar).not.toHaveAttribute("inert");
    expect(menuBtn).toHaveAttribute("aria-expanded", "false");
    expect(drawer).not.toHaveClass("sidebar-open");
    // Focus must not jump to the now-hidden menu button.
    expect(document.activeElement).not.toBe(menuBtn);

    // Shrinking back to phone width must not silently reopen the drawer.
    fireChange(true);
    expect(menuBtn).toHaveAttribute("aria-expanded", "false");
    expect(drawer).not.toHaveClass("sidebar-open");
    expect(content).not.toHaveAttribute("inert");
    expect(bar).not.toHaveAttribute("inert");
  });
});

// The drawer and the confirm dialog can hold `.app-content` inert at the same
// time (mobile: a dialog opened from the page while the drawer was toggled).
// Both go through the shared counter, so whichever releases first, the element
// stays inert until its last holder releases. The tree mirrors AppShell:
// Sidebar's header/aside are direct children of `.app-layout` (a fragment
// adds no DOM node), next to `.app-content`.
function ConfirmOpener() {
  const { confirm } = useConfirm();
  const [result, setResult] = useState("pending");
  return (
    <div>
      <div data-testid="confirm-result">{result}</div>
      <button
        onClick={async () => {
          const ok = await confirm({ title: "Deploy", message: "Deploy it?" });
          setResult(ok ? "confirmed" : "cancelled");
        }}
      >
        open confirm
      </button>
    </div>
  );
}

function shellTree() {
  return (
    <ConfirmProvider>
      <div className="app-layout">
        <a className="skip-link" href="#main-content">Skip to main content</a>
        <Sidebar />
        <div className="app-content">
          <ConfirmOpener />
        </div>
      </div>
    </ConfirmProvider>
  );
}

describe("drawer and confirm dialog share the inert hold on .app-content", () => {
  it("a drawer opened and closed while a dialog is open leaves the content inert until the dialog closes", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = render(shellTree());
    const content = container.querySelector(".app-content") as HTMLElement;

    await user.click(screen.getByRole("button", { name: "open confirm" }));
    expect(content).toHaveAttribute("inert");
    expect(screen.getByRole("dialog", { name: "Deploy" })).toBeInTheDocument();

    // Toggle the drawer open and closed while the dialog stays open.
    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    expect(screen.getByRole("button", { name: "Toggle menu" })).toHaveAttribute("aria-expanded", "true");
    await user.click(screen.getByRole("button", { name: "Close menu" }));

    // The drawer released its hold; the dialog still holds the content inert.
    expect(content).toHaveAttribute("inert");
    expect(screen.getByRole("dialog", { name: "Deploy" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Deploy" })).not.toBeInTheDocument());
    // Last holder gone: the content is no longer inert.
    expect(content).not.toHaveAttribute("inert");
  });

  it("a dialog opened and closed while the drawer is open leaves the content inert for the drawer", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = render(shellTree());
    const content = container.querySelector(".app-content") as HTMLElement;

    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    expect(content).toHaveAttribute("inert");

    await user.click(screen.getByRole("button", { name: "open confirm" }));
    expect(screen.getByRole("dialog", { name: "Deploy" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Deploy" })).not.toBeInTheDocument());

    // The dialog released its hold; the drawer still holds the content inert.
    expect(content).toHaveAttribute("inert");
    expect(screen.getByRole("button", { name: "Toggle menu" })).toHaveAttribute("aria-expanded", "true");

    // Closing the drawer releases the last holder.
    await user.keyboard("{Escape}");
    expect(content).not.toHaveAttribute("inert");
    expect(screen.getByTestId("confirm-result")).toHaveTextContent("cancelled");
  });
});

// The skip link and the mobile bar are direct children of the shell like
// `.app-content`: each is held inert exactly while at least one of the drawer
// and the confirm dialog is open, whatever the open and close order.
describe("skip link and mobile bar inertness across drawer and dialog", () => {
  function parts(container: HTMLElement) {
    return {
      skip: container.querySelector(".skip-link") as HTMLElement,
      bar: container.querySelector(".mobile-bar") as HTMLElement,
      content: container.querySelector(".app-content") as HTMLElement,
    };
  }

  async function closeDialog(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Deploy" })).not.toBeInTheDocument());
  }

  it("holds the skip link inert only while the drawer is open on mobile", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = render(shellTree());
    const { skip } = parts(container);
    expect(skip).not.toHaveAttribute("inert");
    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    expect(skip).toHaveAttribute("inert");
    await user.keyboard("{Escape}");
    expect(skip).not.toHaveAttribute("inert");
  });

  it("never makes the skip link inert on desktop", () => {
    mockViewport(false);
    const { container } = render(shellTree());
    expect(parts(container).skip).not.toHaveAttribute("inert");
  });

  it("releases the skip link when the viewport grows past the breakpoint with the drawer open", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = render(shellTree());
    const { skip } = parts(container);
    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    expect(skip).toHaveAttribute("inert");
    fireChange(false);
    expect(skip).not.toHaveAttribute("inert");
  });

  it("drawer then dialog: closing the dialog first keeps skip link and bar inert for the drawer", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = render(shellTree());
    const { skip, bar } = parts(container);
    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    await user.click(screen.getByRole("button", { name: "open confirm" }));
    expect(skip).toHaveAttribute("inert");
    await closeDialog(user);
    expect(skip).toHaveAttribute("inert");
    expect(bar).toHaveAttribute("inert");
    await user.keyboard("{Escape}");
    expect(skip).not.toHaveAttribute("inert");
    expect(bar).not.toHaveAttribute("inert");
  });

  it("drawer then dialog: closing the drawer first keeps skip link and bar inert for the dialog", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = render(shellTree());
    const { skip, bar } = parts(container);
    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    await user.click(screen.getByRole("button", { name: "open confirm" }));
    await user.click(screen.getByRole("button", { name: "Close menu" }));
    expect(skip).toHaveAttribute("inert");
    expect(bar).toHaveAttribute("inert");
    await closeDialog(user);
    expect(skip).not.toHaveAttribute("inert");
    expect(bar).not.toHaveAttribute("inert");
  });

  it("dialog then drawer: closing the drawer first keeps skip link and bar inert for the dialog", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = render(shellTree());
    const { skip, bar } = parts(container);
    await user.click(screen.getByRole("button", { name: "open confirm" }));
    expect(skip).toHaveAttribute("inert");
    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    await user.click(screen.getByRole("button", { name: "Close menu" }));
    expect(skip).toHaveAttribute("inert");
    expect(bar).toHaveAttribute("inert");
    await closeDialog(user);
    expect(skip).not.toHaveAttribute("inert");
    expect(bar).not.toHaveAttribute("inert");
  });

  it("dialog then drawer: closing the dialog first keeps skip link and bar inert for the drawer", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = render(shellTree());
    const { skip, bar } = parts(container);
    await user.click(screen.getByRole("button", { name: "open confirm" }));
    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    await closeDialog(user);
    expect(skip).toHaveAttribute("inert");
    expect(bar).toHaveAttribute("inert");
    await user.keyboard("{Escape}");
    expect(skip).not.toHaveAttribute("inert");
    expect(bar).not.toHaveAttribute("inert");
  });

  it("a dialog alone makes the skip link inert and releases it on close (desktop)", async () => {
    mockViewport(false);
    const user = userEvent.setup();
    const { container } = render(shellTree());
    const { skip } = parts(container);
    await user.click(screen.getByRole("button", { name: "open confirm" }));
    expect(skip).toHaveAttribute("inert");
    await closeDialog(user);
    expect(skip).not.toHaveAttribute("inert");
  });
});

describe("Sidebar mobile drawer dialog semantics", () => {
  it.each([
    { name: "mobile, drawer closed", mobile: true },
    { name: "desktop", mobile: false },
  ])("stays the unnamed complementary landmark, not a modal dialog, $name", ({ mobile }) => {
    mockViewport(mobile);
    const { container } = render(<Sidebar />);
    const sidebar = container.querySelector(".sidebar") as HTMLElement;
    expect(sidebar).toHaveAttribute("role", "complementary");
    expect(sidebar).not.toHaveAttribute("aria-modal");
    expect(sidebar).not.toHaveAttribute("aria-label");
    expect(screen.queryByRole("dialog", { hidden: true })).not.toBeInTheDocument();
    // Desktop exposes the landmark (mobile closed is inert, hence hidden).
    if (!mobile) expect(screen.getByRole("complementary")).toBe(sidebar);
  });

  it("keeps the same element when the drawer opens and closes", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = render(<Sidebar />);
    const before = container.querySelector(".sidebar");
    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    expect(container.querySelector(".sidebar")).toBe(before);
    await user.keyboard("{Escape}");
    expect(container.querySelector(".sidebar")).toBe(before);
    expect(before).toHaveAttribute("role", "complementary");
  });

  it("is a named modal dialog around the navigation landmark while open, and the menu button announces a dialog", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = render(<Sidebar />);
    const menuBtn = screen.getByRole("button", { name: "Toggle menu" });
    expect(menuBtn).toHaveAttribute("aria-haspopup", "dialog");
    await user.click(menuBtn);
    const dialog = screen.getByRole("dialog", { name: "Main menu" });
    expect(dialog).toBe(container.querySelector(".sidebar"));
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog.querySelector("nav")).toBeInTheDocument();
    expect(screen.getByRole("navigation")).toBeInTheDocument();
    expect(menuBtn).toHaveAttribute("aria-expanded", "true");

    await user.keyboard("{Escape}");
    expect(container.querySelector(".sidebar")).toHaveAttribute("role", "complementary");
    expect(container.querySelector(".sidebar")).not.toHaveAttribute("aria-modal");
  });
});

describe("confirm dialog and the sidebar element", () => {
  it("a confirm dialog makes the real sidebar inert on desktop and releases it on close", async () => {
    mockViewport(false);
    const user = userEvent.setup();
    const { container } = render(shellTree());
    const sidebar = container.querySelector(".sidebar") as HTMLElement;
    expect(sidebar).not.toHaveAttribute("inert");
    await user.click(screen.getByRole("button", { name: "open confirm" }));
    expect(sidebar).toHaveAttribute("inert");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(sidebar).not.toHaveAttribute("inert"));
  });
});

describe("Sidebar mobile drawer Tab wrap", () => {
  async function openDrawer() {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = renderWithContent();
    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    const drawer = container.querySelector(".sidebar") as HTMLElement;
    await waitFor(() => expect(drawer.contains(document.activeElement)).toBe(true));
    const focusable = Array.from(drawer.querySelectorAll<HTMLElement>("a[href], button"));
    return { user, focusable };
  }

  it("Tab on the last focusable element wraps to the first", async () => {
    const { user, focusable } = await openDrawer();
    focusable[focusable.length - 1].focus();
    await user.tab();
    expect(document.activeElement).toBe(focusable[0]);
  });

  it("Shift+Tab on the first focusable element wraps to the last", async () => {
    const { user, focusable } = await openDrawer();
    focusable[0].focus();
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(focusable[focusable.length - 1]);
  });

  it("leaves Tab alone while a confirm dialog open at the same time holds focus", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = render(shellTree());
    await user.click(screen.getByRole("button", { name: "open confirm" }));
    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    const drawer = container.querySelector(".sidebar") as HTMLElement;
    const cancel = screen.getByRole("button", { name: "Cancel" });
    await frames();
    cancel.focus();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Confirm" }));
    await user.tab();
    expect(document.activeElement).toBe(cancel);
    expect(drawer.contains(document.activeElement)).toBe(false);
  });

  it.each([
    { name: "Tab", shift: false, expected: (items: HTMLElement[]) => items[0] },
    { name: "Shift+Tab", shift: true, expected: (items: HTMLElement[]) => items[items.length - 1] },
  ])("$name with focus on the body brings focus into the open drawer", async ({ shift, expected }) => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = render(shellTree());
    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    const drawer = container.querySelector(".sidebar") as HTMLElement;
    await waitFor(() => expect(drawer.contains(document.activeElement)).toBe(true));
    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);
    await user.tab({ shift });
    const items = Array.from(drawer.querySelectorAll<HTMLElement>("a[href], button"));
    expect(document.activeElement).toBe(expected(items));
  });

  it("Tab in a focused element outside the drawer that is not the body is left alone", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = render(
      <div className="app-layout">
        <Sidebar />
        <div className="app-content">
          <input aria-label="outside input" />
          <button>after input</button>
        </div>
      </div>,
    );
    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    const drawer = container.querySelector(".sidebar") as HTMLElement;
    await waitFor(() => expect(drawer.contains(document.activeElement)).toBe(true));
    const input = screen.getByLabelText("outside input");
    input.focus();
    await user.tab();
    expect(drawer.contains(document.activeElement)).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "after input" }));
  });

  it("Tab with focus on the body goes to the confirm dialog, not the drawer, while both are open", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    render(shellTree());
    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    await user.click(screen.getByRole("button", { name: "open confirm" }));
    await frames();
    (document.activeElement as HTMLElement).blur();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
  });
});

// With both layers open only the topmost one reacts to Escape: the confirm
// dialog ranks above the drawer whichever of the two opened first.
describe("Escape with the drawer and a confirm dialog open together", () => {
  const orders = [
    {
      name: "dialog over the open drawer",
      open: async (user: ReturnType<typeof userEvent.setup>) => {
        await user.click(screen.getByRole("button", { name: "Toggle menu" }));
        await user.click(screen.getByRole("button", { name: "open confirm" }));
      },
    },
    {
      name: "drawer opened while the dialog is open",
      open: async (user: ReturnType<typeof userEvent.setup>) => {
        await user.click(screen.getByRole("button", { name: "open confirm" }));
        await user.click(screen.getByRole("button", { name: "Toggle menu" }));
      },
    },
  ];

  it.each(orders)("$name: one Escape closes only the dialog, the next closes the drawer", async ({ open }) => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = render(shellTree());
    const drawer = container.querySelector(".sidebar") as HTMLElement;
    const menuBtn = screen.getByRole("button", { name: "Toggle menu" });
    await open(user);
    await frames();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Deploy" })).not.toBeInTheDocument());
    expect(screen.getByTestId("confirm-result")).toHaveTextContent("cancelled");
    expect(menuBtn).toHaveAttribute("aria-expanded", "true");
    expect(drawer).toHaveClass("sidebar-open");
    // Focus is back inside the open drawer, which is no longer inert.
    await waitFor(() => expect(drawer.contains(document.activeElement)).toBe(true));
    expect(drawer).not.toHaveAttribute("inert");

    await user.keyboard("{Escape}");
    expect(menuBtn).toHaveAttribute("aria-expanded", "false");
    expect(drawer).not.toHaveClass("sidebar-open");
  });

  it("after the dialog closes, focus is back on the drawer item that had it, not the first one", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = render(shellTree());
    const drawer = container.querySelector(".sidebar") as HTMLElement;
    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    await waitFor(() => expect(drawer.contains(document.activeElement)).toBe(true));
    const item = screen.getByRole("link", { name: "Deploys" });
    item.focus();
    // The dialog is opened with a plain click(), which leaves focus where it is
    // (the opener is the drawer item).
    act(() => screen.getByRole("button", { name: "open confirm" }).click());
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Deploy" })).toBeInTheDocument());
    await frames();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Deploy" })).not.toBeInTheDocument());
    expect(document.activeElement).toBe(item);
  });

  it("the drawer does not take focus out of the dialog when it opens", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = render(shellTree());
    await user.click(screen.getByRole("button", { name: "open confirm" }));
    // A plain click() does not move focus (a pointer click would focus the
    // button, which is inert behind the dialog in a real browser).
    act(() => screen.getByRole("button", { name: "Toggle menu" }).click());
    await frames();
    const drawer = container.querySelector(".sidebar") as HTMLElement;
    expect(drawer).toHaveClass("sidebar-open");
    expect(drawer.contains(document.activeElement)).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
  });
});

// The sidebar's own inert state (closed drawer on mobile) goes through the
// same counter as the dialog's hold, so neither overrides the other when the
// viewport crosses the breakpoint while a dialog is open.
describe("sidebar inert state with a confirm dialog open across the breakpoint", () => {
  it.each([
    { name: "mobile to desktop", from: true, afterResize: false, inertAfterClose: false },
    { name: "desktop to mobile", from: false, afterResize: true, inertAfterClose: true },
  ])("$name: the dialog keeps the sidebar inert, and on close it is inert only on mobile", async ({ from, afterResize, inertAfterClose }) => {
    mockViewport(from);
    const user = userEvent.setup();
    const { container } = render(shellTree());
    const sidebar = container.querySelector(".sidebar") as HTMLElement;
    await user.click(screen.getByRole("button", { name: "open confirm" }));
    expect(sidebar).toHaveAttribute("inert");

    fireChange(afterResize);
    expect(sidebar).toHaveAttribute("inert");

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Deploy" })).not.toBeInTheDocument());
    if (inertAfterClose) expect(sidebar).toHaveAttribute("inert");
    else expect(sidebar).not.toHaveAttribute("inert");
  });

  it("a drawer opened over a dialog and closed again leaves the sidebar inert until the dialog closes", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    const { container } = render(shellTree());
    const sidebar = container.querySelector(".sidebar") as HTMLElement;
    await user.click(screen.getByRole("button", { name: "open confirm" }));
    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    expect(sidebar).toHaveAttribute("inert");
    await user.click(screen.getByRole("button", { name: "Close menu" }));
    expect(sidebar).toHaveAttribute("inert");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Deploy" })).not.toBeInTheDocument());
    // Mobile, drawer closed: inert for its own reason.
    expect(sidebar).toHaveAttribute("inert");
  });
});

describe("Sidebar unmount and shell scoping of the drawer's inert holds", () => {
  it("leaves nothing inert after the sidebar unmounts with the drawer open", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    function Page({ withSidebar }: { withSidebar: boolean }) {
      return (
        <div className="app-layout">
          <a className="skip-link" href="#main-content">Skip</a>
          {withSidebar && <Sidebar />}
          <div className="app-content">content</div>
        </div>
      );
    }
    const { container, rerender } = render(<Page withSidebar />);
    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    const skip = container.querySelector(".skip-link") as HTMLElement;
    const content = container.querySelector(".app-content") as HTMLElement;
    expect(content).toHaveAttribute("inert");
    expect(skip).toHaveAttribute("inert");
    rerender(<Page withSidebar={false} />);
    expect(container.querySelectorAll("[inert]")).toHaveLength(0);
  });

  it("holds only the skip link and page column of its own shell, not same-named elements elsewhere", async () => {
    mockViewport(true);
    const user = userEvent.setup();
    render(
      <div>
        <div className="app-content" data-testid="foreign-content">elsewhere</div>
        <a className="skip-link" href="#x" data-testid="foreign-skip">elsewhere</a>
        {shellTree()}
      </div>,
    );
    await user.click(screen.getByRole("button", { name: "Toggle menu" }));
    expect(screen.getByTestId("foreign-content")).not.toHaveAttribute("inert");
    expect(screen.getByTestId("foreign-skip")).not.toHaveAttribute("inert");
  });
});

describe("Sidebar logout", () => {
  const ALERT = "Logout failed. Your session is still active.";

  function stubFetch() {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it.each([
    { name: "answered 200: goes to /login, no alert", answer: () => Promise.resolve({ ok: true, status: 200 }), toLogin: true },
    { name: "answered 403: stays and shows the alert", answer: () => Promise.resolve({ ok: false, status: 403 }), toLogin: false },
    { name: "answered 500: stays and shows the alert", answer: () => Promise.resolve({ ok: false, status: 500 }), toLogin: false },
    { name: "network error: stays and shows the alert", answer: () => Promise.reject(new TypeError("Failed to fetch")), toLogin: false },
  ])("$name", async ({ answer, toLogin }) => {
    mockViewport(false);
    const fetchMock = stubFetch();
    fetchMock.mockImplementationOnce(answer);
    const user = userEvent.setup();
    render(<Sidebar />);

    await user.click(screen.getByRole("button", { name: "Logout" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/\/api\/auth\/logout$/), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
    });
    if (toLogin) {
      await waitFor(() => expect(pushMock).toHaveBeenCalledWith("/login"));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    } else {
      expect(await screen.findByRole("alert")).toHaveTextContent(ALERT);
      expect(pushMock).not.toHaveBeenCalled();
    }
  });

  it("the alert stays until the next attempt, which removes it while it runs and decides anew; each failure scrolls the button into view", async () => {
    mockViewport(false);
    // jsdom has no scrollIntoView: record what was scrolled, and whether the
    // alert (which moves the button) was already there.
    const scrolls: { target: Element; options: unknown; alertShown: boolean }[] = [];
    Element.prototype.scrollIntoView = function (this: Element, options?: unknown) {
      scrolls.push({ target: this, options, alertShown: screen.queryByRole("alert") !== null });
    };
    onTestFinished(() => {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    });
    const fetchMock = stubFetch();
    let answerSecond: (response: { ok: boolean; status: number }) => void = () => {};
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 403 })
      .mockImplementationOnce(() => new Promise((resolve) => { answerSecond = resolve; }))
      .mockResolvedValueOnce({ ok: true, status: 200 });
    const user = userEvent.setup();
    const { rerender } = render(<Sidebar />);
    const logout = screen.getByRole("button", { name: "Logout" });
    const scroll = { target: logout, options: { block: "nearest" }, alertShown: true };
    expect(scrolls).toEqual([]);

    await user.click(logout);
    expect(await screen.findByRole("alert")).toHaveTextContent(ALERT);
    await waitFor(() => expect(scrolls).toEqual([scroll]));
    // Another render while the alert stands does not scroll again.
    rerender(<Sidebar />);
    expect(scrolls).toEqual([scroll]);

    // Second attempt, not answered yet: the alert of the first one is gone.
    await user.click(logout);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // It fails too: the alert is back and nothing navigated.
    answerSecond({ ok: false, status: 403 });
    expect(await screen.findByRole("alert")).toHaveTextContent(ALERT);
    await waitFor(() => expect(scrolls).toEqual([scroll, scroll]));
    expect(pushMock).not.toHaveBeenCalled();

    // Third attempt succeeds: no alert, and the panel goes to /login.
    await user.click(logout);
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith("/login"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(scrolls).toHaveLength(2);
  });
});
