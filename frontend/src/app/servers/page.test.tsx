import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Providers } from "@/components/Providers";
import ServersPage from "./page";

const mGetServers = vi.fn();
const mGetServerSystem = vi.fn();
const mGetServerRelayStatus = vi.fn();
const mSelfUpdateServerRelay = vi.fn();
const mCreateServer = vi.fn();

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    getServers: (...args: unknown[]) => mGetServers(...args),
    getServerSystem: (...args: unknown[]) => mGetServerSystem(...args),
    getServerRelayStatus: (...args: unknown[]) => mGetServerRelayStatus(...args),
    selfUpdateServerRelay: (...args: unknown[]) => mSelfUpdateServerRelay(...args),
    createServer: (...args: unknown[]) => mCreateServer(...args),
  };
});

const OLD_SHA = "89b3f8b920be3ae58617395fddb4d73fe5138f72";
const NEW_SHA = "6b2c7bb27d0db0f37b7abb9e3e8286cf44baa4a6";

const SERVERS = {
  servers: [
    {
      id: "srv-outdated",
      name: "Outdated VPS",
      host: "203.0.113.10",
      status: "online",
      lastSeenAt: null,
      createdAt: "2026-10-01T00:00:00Z",
      _count: { apps: 2 },
    },
    {
      id: "srv-current",
      name: "Current VPS",
      host: "203.0.113.11",
      status: "online",
      lastSeenAt: null,
      createdAt: "2026-10-01T00:00:00Z",
      _count: { apps: 1 },
    },
    {
      id: "srv-unknown",
      name: "Unknown VPS",
      host: "203.0.113.12",
      status: "offline",
      lastSeenAt: null,
      createdAt: "2026-10-01T00:00:00Z",
      _count: { apps: 0 },
    },
  ],
};

afterEach(() => {
  vi.clearAllMocks();
});

describe("ServersPage: relay outdated badge, one-click self-update, and SSH fallback", () => {
  it("shows '▲ Relay outdated (89b3f8b → 6b2c7bb)' only for outdated relays, never for current or unknown", async () => {
    mGetServers.mockResolvedValue(SERVERS);
    mGetServerSystem.mockRejectedValue(new Error("skip metrics"));
    mGetServerRelayStatus.mockImplementation(async (id: string) => {
      if (id === "srv-outdated") {
        return {
          relayRevision: OLD_SHA,
          latestRevision: NEW_SHA,
          relayOutdated: true,
          state: "outdated",
        };
      }
      if (id === "srv-current") {
        return {
          relayRevision: NEW_SHA,
          latestRevision: NEW_SHA,
          relayOutdated: false,
          state: "current",
        };
      }
      return {
        relayRevision: null,
        latestRevision: NEW_SHA,
        relayOutdated: null,
        state: "unknown",
      };
    });

    render(
      <Providers>
        <ServersPage />
      </Providers>,
    );

    const badge = await screen.findByTestId("relay-outdated-srv-outdated");
    expect(badge).toHaveTextContent("▲ Relay outdated (89b3f8b → 6b2c7bb)");
    expect(screen.queryByTestId("relay-outdated-srv-current")).not.toBeInTheDocument();
    expect(screen.queryByTestId("relay-outdated-srv-unknown")).not.toBeInTheDocument();
    expect(screen.getByTestId("relay-current-srv-current")).toHaveTextContent("Relay 6b2c7bb");
  });

  it("triggers selfUpdateServerRelay on clicking 'Update relay' and opens SSH dialog on 'Update via SSH (fallback)'", async () => {
    mGetServers.mockResolvedValue({ servers: [SERVERS.servers[0]] });
    mGetServerSystem.mockRejectedValue(new Error("skip metrics"));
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

    const user = userEvent.setup();
    render(
      <Providers>
        <ServersPage />
      </Providers>,
    );

    await screen.findByTestId("relay-outdated-srv-outdated");
    await user.click(screen.getByRole("button", { name: "Update relay" }));

    await waitFor(() => expect(mSelfUpdateServerRelay).toHaveBeenCalledWith("srv-outdated"));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("89b3f8b → 6b2c7bb");

    // The fallback sits next to a btn-primary and a btn-secondary; btn-ghost
    // (transparent border, transparent background) does not read as a button
    // beside them, so the fallback matches its neighbours as btn-secondary.
    const fallback = screen.getByRole("button", { name: "Update via SSH (fallback)" });
    expect(fallback).toHaveClass("btn", "btn-secondary", "btn-sm");
    expect(fallback).not.toHaveClass("btn-ghost");

    await user.click(fallback);
    expect(
      await screen.findByRole("dialog", { name: /Update relay image on Outdated VPS/i }),
    ).toBeInTheDocument();
  });
});

describe("ServersPage: relay probe status badges (auth, unknown)", () => {
  it("renders the auth badge label, warning class and visible token hint; unknown stays neutral without a hint", async () => {
    mGetServers.mockResolvedValue({
      servers: [
        {
          id: "srv-auth",
          name: "Edge VPS",
          host: "203.0.113.40",
          status: "auth",
          lastSeenAt: null,
          createdAt: "2026-10-01T00:00:00Z",
          _count: { apps: 1 },
        },
        {
          id: "srv-unk",
          name: "Lab VPS",
          host: "203.0.113.50",
          status: "unknown",
          lastSeenAt: null,
          createdAt: "2026-10-01T00:00:00Z",
          _count: { apps: 0 },
        },
      ],
    });
    mGetServerSystem.mockRejectedValue(new Error("skip metrics"));
    mGetServerRelayStatus.mockResolvedValue({
      relayRevision: null,
      latestRevision: null,
      relayOutdated: null,
      state: "unknown",
    });

    render(
      <Providers>
        <ServersPage />
      </Providers>,
    );

    const authBadge = await screen.findByText("auth failed");
    expect(authBadge).toHaveClass("badge", "badge-warning");
    expect(authBadge).toHaveAttribute(
      "title",
      "The relay rejected the stored token; check the relay token on this server",
    );
    expect(screen.getByTestId("status-hint-srv-auth")).toHaveTextContent("check relay token");

    const unknownBadge = screen.getByText("unknown");
    expect(unknownBadge).toHaveClass("badge", "badge-neutral");
    expect(unknownBadge).not.toHaveAttribute("title");
    expect(screen.queryByTestId("status-hint-srv-unk")).not.toBeInTheDocument();
  });
});

describe("ServersPage: Add Server panel keeps heading order under the page h1", () => {
  it("renders the choice-step heading as level 2 and never a level 3 after opening the panel", async () => {
    mGetServers.mockResolvedValue({ servers: [] });
    mGetServerSystem.mockRejectedValue(new Error("skip metrics"));
    mGetServerRelayStatus.mockRejectedValue(new Error("skip relay status"));

    const user = userEvent.setup();
    render(
      <Providers>
        <ServersPage />
      </Providers>,
    );

    await user.click(screen.getByRole("button", { name: "+ Add Server" }));

    expect(screen.getByRole("heading", { level: 1, name: "Servers" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "Add Server" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 3 })).not.toBeInTheDocument();
  });

  it("renders the manual form heading as level 2 and never a level 3 after choosing an existing relay", async () => {
    mGetServers.mockResolvedValue({ servers: [] });
    mGetServerSystem.mockRejectedValue(new Error("skip metrics"));
    mGetServerRelayStatus.mockRejectedValue(new Error("skip relay status"));

    const user = userEvent.setup();
    render(
      <Providers>
        <ServersPage />
      </Providers>,
    );

    await user.click(screen.getByRole("button", { name: "+ Add Server" }));
    await user.click(screen.getByRole("button", { name: /I already have a relay/ }));

    expect(screen.getByRole("heading", { level: 2, name: "Add Server" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 3 })).not.toBeInTheDocument();
  });
});

describe("ServersPage: add-server form failure is announced", () => {
  it("shows the createServer failure as an alert and points every form input at it via aria-describedby", async () => {
    const user = userEvent.setup();
    mGetServers.mockResolvedValue({ servers: [] });
    mCreateServer.mockRejectedValue(new Error("relay unreachable"));

    render(
      <Providers>
        <ServersPage />
      </Providers>,
    );

    await user.click(await screen.findByRole("button", { name: "+ Add Server" }));
    await user.click(await screen.findByRole("button", { name: /I already have a relay/ }));

    await user.type(await screen.findByLabelText("Server name"), "Edge VPS");
    await user.type(screen.getByLabelText("Host"), "203.0.113.77");
    await user.type(screen.getByLabelText(/Relay URL/), "https://relay.example.test");
    await user.type(screen.getByLabelText(/Relay token/), "tok-1");
    for (const id of ["srv-name", "srv-host", "srv-relay-url", "srv-relay-token"]) {
      expect(document.getElementById(id)).not.toHaveAttribute("aria-describedby");
    }
    await user.click(screen.getByRole("button", { name: "Add Server" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("relay unreachable");
    for (const id of ["srv-name", "srv-host", "srv-relay-url", "srv-relay-token"]) {
      expect(document.getElementById(id)).toHaveAttribute("aria-describedby", alert.getAttribute("id") as string);
    }
  });
});

describe("ServersPage: CPU, RAM and disk on a server card", () => {
  const FULL = { cpu: { usage: 37.4 }, memory: { usedMb: 5400, totalMb: 8192 }, disk: { percent: "76%" } };
  const DASH = "–no value";

  it.each([
    ["every value", FULL, ["37%", "5400/8192 MB", "76%"]],
    ["real zeros", { cpu: { usage: 0 }, memory: { usedMb: 0, totalMb: 8192 }, disk: { percent: "0%" } }, ["0%", "0/8192 MB", "0%"]],
    ["null values", { cpu: { usage: null }, memory: { usedMb: null, totalMb: 8192 }, disk: { percent: null } }, [DASH, DASH, DASH]],
    ["missing values", { memory: { usedMb: 5400 } }, [DASH, DASH, DASH]],
    ["unreadable values", { cpu: { usage: "NaN" }, memory: { usedMb: 0, totalMb: 0 }, disk: { percent: "?" } }, [DASH, DASH, DASH]],
    ["a null answer", null, [DASH, DASH, DASH]],
    ["a failed request", new Error("unreachable"), [DASH, DASH, DASH]],
  ])("%s", async (_name, answer, texts) => {
    mGetServers.mockResolvedValue({ servers: [SERVERS.servers[0]] });
    mGetServerRelayStatus.mockRejectedValue(new Error("skip relay status"));
    if (answer instanceof Error) mGetServerSystem.mockRejectedValue(answer);
    else mGetServerSystem.mockResolvedValue(answer);

    render(
      <Providers>
        <ServersPage />
      </Providers>,
    );

    const bars = await Promise.all(["cpu", "ram", "disk"].map((m) => screen.findByTestId(`metric-${m}`)));
    bars.forEach((bar, i) => {
      expect(bar.textContent?.replace(/^(CPU|RAM|Disk)/, "")).toBe(texts[i]);
      const fill = within(bar).getByTestId("metric-fill");
      if (texts[i] === DASH || texts[i].startsWith("0")) expect(fill.style.width).toBe("0%");
      else expect(fill.style.width).not.toBe("0%");
    });
  });
});
