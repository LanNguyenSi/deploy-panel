import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Providers } from "@/components/Providers";
import ServersPage from "./page";

const mGetServers = vi.fn();
const mGetServerSystem = vi.fn();
const mGetServerRelayStatus = vi.fn();
const mSelfUpdateServerRelay = vi.fn();
const mCreateServer = vi.fn();
const mTestServer = vi.fn();
const mTreatAsServer = vi.fn();
const mDeleteServer = vi.fn();
const mGetServerMetrics = vi.fn();

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    getServers: (...args: unknown[]) => mGetServers(...args),
    getServerSystem: (...args: unknown[]) => mGetServerSystem(...args),
    getServerRelayStatus: (...args: unknown[]) => mGetServerRelayStatus(...args),
    selfUpdateServerRelay: (...args: unknown[]) => mSelfUpdateServerRelay(...args),
    createServer: (...args: unknown[]) => mCreateServer(...args),
    testServer: (...args: unknown[]) => mTestServer(...args),
    treatAsServer: (...args: unknown[]) => mTreatAsServer(...args),
    deleteServer: (...args: unknown[]) => mDeleteServer(...args),
    getServerMetrics: (...args: unknown[]) => mGetServerMetrics(...args),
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
  vi.useRealTimers();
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

function entry(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    host: "192.0.2.1",
    status: "online",
    lastSeenAt: null,
    createdAt: "2026-10-01T00:00:00Z",
    relayRole: "full",
    _count: { apps: 0 },
    ...over,
  };
}
const device = (id: string, over: Record<string, unknown> = {}) => entry(id, { relayRole: "metrics", platform: "darwin", ...over });

// The panel's answers to a live reading: none of these but the first says anything about the relay.
const panelError = (status: number, text: string) => () => Promise.reject(Object.assign(new Error(text), { status }));
const LIVE = {
  answered: () => Promise.resolve({ cpu: { usage: 10 } }),
  unreachable: panelError(502, "unreachable"),
  "a relay error": panelError(502, "relay_error"),
  "a proxy error": panelError(502, "Request failed"),
  "a panel error": panelError(500, "unreachable"),
  "a network error": () => Promise.reject(new TypeError("Failed to fetch")),
};

function renderList(...servers: Record<string, unknown>[]) {
  return renderLive("answered", ...servers);
}

function renderLive(live: keyof typeof LIVE, ...servers: Record<string, unknown>[]) {
  mGetServers.mockResolvedValue({ servers });
  mGetServerSystem.mockImplementation(LIVE[live]);
  // Outdated, so a card that can update its relay shows the button.
  mGetServerRelayStatus.mockResolvedValue({ relayRevision: OLD_SHA, latestRevision: NEW_SHA, relayOutdated: true, state: "outdated" });
  render(
    <Providers>
      <ServersPage />
    </Providers>,
  );
  return userEvent.setup();
}

const card = (name: string) => screen.getByRole("link", { name }).closest<HTMLElement>(".card")!;
const buttons = (name: string) => within(card(name)).getAllByRole("button").map((b) => b.textContent);

describe("ServersPage: servers and devices", () => {
  it.each([
    ["servers only", [entry("a"), entry("b", { relayRole: null })], [], "2 servers configured"],
    ["mixed", [device("d"), entry("a")], ["Servers: a", "Devices: d"], "1 server and 1 device configured"],
    ["devices only", [device("d"), device("e")], ["Devices: d,e"], "0 servers and 2 devices configured"],
  ])("%s", async (_name, servers, groups, subtitle) => {
    renderList(...servers);
    await screen.findByRole("link", { name: servers[0].name as string });

    const shown = screen.queryAllByRole("region", { name: /^(Servers|Devices)$/ }).map(
      (region) => `${within(region).getByRole("heading", { level: 2 }).textContent}: ${within(region).getAllByRole("link").map((l) => l.textContent)}`,
    );
    expect(shown).toEqual(groups);
    expect(screen.queryAllByRole("heading", { level: 2 })).toHaveLength(groups.length);
    expect(screen.getByText((_, el) => el?.tagName === "P" && el.textContent === subtitle)).toBeInTheDocument();
  });

  it.each([
    ["darwin", "macOS"],
    ["win32", "Windows"],
    ["linux", "Linux"],
    ["freebsd", "Unknown system"],
    [null, "Unknown system"],
  ])("a device on platform %s shows %s, the bars, and offers Test and Remove only", async (platform, system) => {
    renderList(device("d", { platform }), entry("a"));

    await waitFor(() => expect(within(card("a")).getByRole("button", { name: "Update relay" })).toBeInTheDocument());
    await screen.findByTestId("relay-outdated-d");
    expect(card("d")).toHaveTextContent(`192.0.2.1 · ${system} · Metrics`);
    expect(card("d")).not.toHaveTextContent(/\d+ apps?\b/);
    expect(buttons("d")).toEqual(["Test", "Remove"]);
    for (const id of ["cpu", "ram", "disk"]) expect(within(card("d")).getByTestId(`metric-${id}`)).toBeInTheDocument();
    expect(card("a")).toHaveTextContent("192.0.2.1 · 0 apps");
    expect(buttons("a")).toEqual(["Update relay", "Update via SSH (fallback)", "Test", "Delete"]);
    // Both relays are outdated; only the device has no button and says how.
    expect(card("d")).toHaveTextContent("The panel cannot update this relay.");
    expect(card("a")).not.toHaveTextContent("The panel cannot update this relay.");
  });

  it.each([[false], [null]])("a device whose relay is not known to be outdated (%s) says nothing about updating", async (relayOutdated) => {
    mGetServers.mockResolvedValue({ servers: [device("d")] });
    mGetServerSystem.mockImplementation(LIVE.answered);
    mGetServerRelayStatus.mockResolvedValue({ relayRevision: NEW_SHA, latestRevision: NEW_SHA, relayOutdated, state: "current" });
    render(
      <Providers>
        <ServersPage />
      </Providers>,
    );
    await screen.findByRole("link", { name: "d" });
    await act(async () => {});

    expect(card("d")).not.toHaveTextContent("cannot update this relay");
  });

  const at = (day: number, hour: number) => new Date(2026, 0, day, hour, 5).toISOString();
  const buckets = (...starts: (string | null)[]) => ({
    buckets: [
      ...starts.map((start) => ({ start, cpuPercent: 1, memoryPercent: null, diskPercent: null })),
      // Later buckets without a reading are not a contact.
      { start: at(9, 9), cpuPercent: null, memoryPercent: null, diskPercent: null },
    ],
  });

  const only = (start: string, key: "memoryPercent" | "diskPercent") => ({
    buckets: [{ start, cpuPercent: null, memoryPercent: null, diskPercent: null, [key]: 1 }],
  });

  // `lastSeenAt` is set by the failed test itself, so it must not be what is shown.
  it.each([
    ["offline, read today", "offline", [buckets(at(2, 11), at(2, 12))], "Last seen 2 Jan, 12:05"],
    ["unknown, read days ago", "unknown", [buckets(), buckets(at(1, 8))], "Last seen 1 Jan, 08:05"],
    ["offline, never read", "offline", [buckets(), buckets()], "Last seen: no reading in the last 30 days"],
    ["offline, history fails", "offline", [new Error("boom")], "Last seen: not known"],
    ["offline, RAM but no CPU", "offline", [only(at(2, 10), "memoryPercent")], "Last seen 2 Jan, 10:05"],
    ["offline, disk but no CPU", "offline", [only(at(2, 9), "diskPercent")], "Last seen 2 Jan, 09:05"],
  ])("an unreachable device is grey, %s", async (_name, status, answers, text) => {
    for (const answer of answers) {
      if (answer instanceof Error) mGetServerMetrics.mockRejectedValueOnce(answer);
      else mGetServerMetrics.mockResolvedValueOnce(answer);
    }
    renderLive("a network error", device("d", { status, lastSeenAt: at(5, 5) }));

    await waitFor(() => expect(card("d")).toHaveTextContent(text));
    expect(card("d").querySelector(".status-dot")).toHaveClass("status-dot-unknown");
    expect(within(card("d")).getByText(status)).toHaveClass("badge-neutral");
  });

  it.each([
    ["server offline", entry("a", { status: "offline" }), "badge-danger", "status-dot-offline"],
    ["server offline, relay answering", entry("a", { status: "offline" }), "badge-danger", "status-dot-offline", "answered"],
    ["server online, relay gone", entry("a"), "badge-success", "status-dot-online", "unreachable"],
    ["device with a refused token", device("a", { status: "auth" }), "badge-warning", "status-dot-auth", "unreachable"],
    ["device online", device("a"), "badge-success", "status-dot-online"],
  ])("%s looks as its status says", async (_name, server, badge, dot, live = "answered") => {
    renderLive(live as keyof typeof LIVE, server);
    await screen.findByRole("link", { name: "a" });

    expect(card("a").querySelector(".status-dot")).toHaveClass(dot);
    expect(card("a").querySelector(`.badge.${badge}`)).toBeInTheDocument();
    expect(card("a")).not.toHaveTextContent("Last seen");
    expect(mGetServerMetrics).not.toHaveBeenCalled();
  });

  it.each([
    ["online", "unreachable", "offline", "Last seen 2 Jan, 12:05"],
    ["online", "a relay error", "online", null],
    ["online", "a proxy error", "online", null],
    ["online", "a panel error", "online", null],
    ["online", "a network error", "online", null],
    ["offline", "answered", "online", null],
    ["offline", "a relay error", "offline", "Last seen 2 Jan, 12:05"],
    ["unknown", "answered", "online", null],
    ["auth", "answered", "online", null],
    ["auth", "unreachable", "auth failed", null],
    ["no-relay", "unreachable", "no-relay", null],
    ["no-relay", "answered", "online", null],
  ] as const)("a device stored %s, live reading %s, shows %s", async (stored, live, label, contact) => {
    mGetServerMetrics.mockResolvedValue(buckets(at(2, 12)));
    renderLive(live, device("d", { status: stored }));
    await screen.findByTestId("relay-outdated-d");

    expect(within(card("d")).getByText(label)).toHaveClass("badge");
    if (contact) expect(card("d")).toHaveTextContent(contact);
    else expect(card("d")).not.toHaveTextContent("Last seen");
  });

  const FULL_NOW = "The relay now reports that it can deploy. This entry is still stored as a device.";
  const METRICS_NOW = "The relay reports that it only gives metrics. This entry is still stored as a server.";

  it.each([
    ["device, relay reports full", device("a"), { stored: "metrics", reported: "full" }, FULL_NOW, ["Test", "Remove", "Treat as server"]],
    ["server, relay reports metrics", entry("a"), { stored: "full", reported: "metrics" }, METRICS_NOW, ["Update relay", "Update via SSH (fallback)", "Test", "Delete"]],
  ])("%s: the card says so until a reachable test finds no difference", async (_name, server, roleMismatch, text, offered) => {
    mTestServer.mockResolvedValueOnce({ status: "online", roleMismatch });
    mTestServer.mockResolvedValueOnce({ status: "offline" });
    mTestServer.mockResolvedValueOnce({ status: "online" });
    const user = renderList(server);
    await screen.findByTestId("relay-outdated-a");
    const test = () => user.click(screen.getByRole("button", { name: "Test" }));

    await test();
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect([...buttons("a")].sort()).toEqual([...offered].sort());
    await test();
    expect(screen.getByText(text)).toBeInTheDocument();
    await test();
    await waitFor(() => expect(screen.queryByText(text)).not.toBeInTheDocument());
  });

  it("'Treat as server' asks first, says that deploys become possible, and moves the entry", async () => {
    mTestServer.mockResolvedValue({ status: "online", roleMismatch: { stored: "metrics", reported: "full" } });
    mTreatAsServer.mockResolvedValue({ server: {} });
    const user = renderList(device("a"));
    await screen.findByRole("link", { name: "a" });
    await user.click(screen.getByRole("button", { name: "Test" }));
    const offer = await screen.findByRole("button", { name: "Treat as server" });

    await user.click(offer);
    const dialog = await screen.findByRole("dialog", { name: "Treat as server" });
    expect(dialog).toHaveTextContent("Deploys become possible");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(mTreatAsServer).not.toHaveBeenCalled();

    mGetServers.mockResolvedValue({ servers: [entry("a")] });
    await user.click(offer);
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Treat as server" }));

    expect(mTreatAsServer.mock.calls).toEqual([["a"]]);
    await waitFor(() => expect(buttons("a")).toContain("Delete"));
    // The card is mounted anew in its new group and takes the focus back.
    expect(screen.getByRole("link", { name: "a" })).toHaveFocus();
    expect(screen.queryByRole("heading", { name: "Devices" })).not.toBeInTheDocument();
    expect(screen.queryByText(FULL_NOW)).not.toBeInTheDocument();

    // A later load finds it a device again: the notice of the old test stays gone.
    mGetServers.mockResolvedValue({ servers: [device("a")] });
    mSelfUpdateServerRelay.mockResolvedValue({});
    await user.click(await screen.findByRole("button", { name: "Update relay" }));
    await screen.findByRole("heading", { name: "Devices" });
    expect(screen.queryByText(FULL_NOW)).not.toBeInTheDocument();
  });

  it("keeps the offer and says why when the change is refused", async () => {
    mTestServer.mockResolvedValue({ status: "online", roleMismatch: { stored: "metrics", reported: "full" } });
    mTreatAsServer.mockRejectedValue(new Error("panel login needed"));
    const user = renderList(device("a"));
    await screen.findByRole("link", { name: "a" });
    await user.click(screen.getByRole("button", { name: "Test" }));
    await user.click(await screen.findByRole("button", { name: "Treat as server" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Treat as server" }));

    expect(await screen.findByText(/Change failed: panel login needed/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Treat as server" })).toBeInTheDocument();
  });

  // A sleeping device is not a failure of the panel; a sleeping server is one.
  it.each([
    ["device offline", device("a"), "offline", false],
    ["device with a refused token", device("a"), "auth", true],
    ["server offline", entry("a"), "offline", true],
  ])("%s: says whether the test result is an error", async (_name, server, status, isError) => {
    mTestServer.mockResolvedValue({ status });
    const user = renderList(server);
    await screen.findByRole("link", { name: "a" });

    await user.click(screen.getByRole("button", { name: "Test" }));

    const toast = await screen.findByText(new RegExp(`(Device|Server) ${status}`));
    // The toast marks an error with a cross.
    expect(toast.textContent!.startsWith("✗")).toBe(isError);
  });

  it("drops the notice when the entry has meanwhile taken the reported role", async () => {
    mTestServer.mockResolvedValue({ status: "online", roleMismatch: { stored: "metrics", reported: "full" } });
    const user = renderList(device("a"));
    await screen.findByRole("link", { name: "a" });

    // Changed elsewhere between the test and the reload that follows it.
    mGetServers.mockResolvedValue({ servers: [entry("a")] });
    await user.click(screen.getByRole("button", { name: "Test" }));

    await waitFor(() => expect(buttons("a")).toContain("Delete"));
    expect(screen.queryByText(FULL_NOW)).not.toBeInTheDocument();
  });

  it("a new relay entry moves to Devices with the first test", async () => {
    mTestServer.mockResolvedValue({ status: "online" });
    const user = renderList(entry("a", { relayRole: null, status: "unknown" }));
    await screen.findByRole("link", { name: "a" });
    expect(screen.queryByRole("heading", { name: "Devices" })).not.toBeInTheDocument();

    mGetServers.mockResolvedValue({ servers: [device("a")] });
    await user.click(screen.getByRole("button", { name: "Test" }));

    expect(await screen.findByRole("heading", { name: "Devices" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "a" })).toHaveFocus();
  });

  it("leaves the focus where the user has moved it while the card changes its group", async () => {
    let answer!: () => void;
    mTestServer.mockImplementation(() => new Promise((resolve) => { answer = () => resolve({ status: "online" }); }));
    const user = renderList(entry("a", { relayRole: null }));
    await screen.findByRole("link", { name: "a" });
    await user.click(screen.getByRole("button", { name: "Test" }));
    const add = screen.getByRole("button", { name: "+ Add Server" });
    add.focus();

    mGetServers.mockResolvedValue({ servers: [device("a")] });
    await act(async () => answer());

    await screen.findByRole("heading", { name: "Devices" });
    expect(add).toHaveFocus();
  });

  it("moves the focus to the card treated as server, not to the one tested after it", async () => {
    mTestServer.mockImplementation(async (id: string) => ({
      status: "online",
      ...(id === "a" ? { roleMismatch: { stored: "metrics", reported: "full" } } : {}),
    }));
    mTreatAsServer.mockResolvedValue({});
    const user = renderList(device("a"), device("b"));
    await screen.findByRole("link", { name: "a" });
    const [testA, testB] = screen.getAllByRole("button", { name: "Test" });
    await user.click(testA!);
    await user.click(testB!);

    mGetServers.mockResolvedValue({ servers: [entry("a"), device("b")] });
    await user.click(screen.getByRole("button", { name: "Treat as server" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Treat as server" }));

    await waitFor(() => expect(buttons("a")).toContain("Delete"));
    expect(screen.getByRole("link", { name: "a" })).toHaveFocus();
  });

  it("does not move the focus when the tested card stays in its group", async () => {
    let answer!: () => void;
    mTestServer.mockImplementation(() => new Promise((resolve) => { answer = () => resolve({ status: "online" }); }));
    const user = renderList(device("a"));
    await screen.findByRole("link", { name: "a" });
    await user.click(screen.getByRole("button", { name: "Test" }));
    // The button is disabled while testing; leave the focus on nothing, as a click elsewhere does.
    const add = screen.getByRole("button", { name: "+ Add Server" });
    add.focus();
    add.blur();

    mGetServers.mockResolvedValue({ servers: [device("a")] });
    await act(async () => answer());

    await screen.findByText(/Device online/);
    expect(mGetServers).toHaveBeenCalledTimes(2);
    expect(document.body).toHaveFocus();
  });

  it.each([
    ["leaves the card in its group", () => Promise.resolve({ status: "online" })],
    ["fails", () => Promise.reject(new Error("no answer"))],
  ])("keeps the focus when the refresh changes the role after a test that %s", async (_name, result) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mTestServer.mockImplementation(result);
    renderList(device("a"));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await screen.findByRole("link", { name: "a" });
    await user.click(screen.getByRole("button", { name: "Test" }));
    await screen.findByText(/Device online|Test failed/);
    // As in a browser, where the button loses the focus while it is disabled.
    (document.activeElement as HTMLElement).blur();

    mGetServers.mockResolvedValue({ servers: [entry("a")] });
    await act(async () => vi.advanceTimersByTimeAsync(30_000));

    await waitFor(() => expect(buttons("a")).toContain("Delete"));
    expect(document.body).toHaveFocus();
  });

  // The test stores the role before it answers, so a refresh meanwhile may or may not see it.
  it.each([
    ["the new role already", device("a")],
    ["still the old role", entry("a", { relayRole: null })],
  ])("moves the focus although a refresh during the test shows %s", async (_name, meanwhile) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let answer!: () => void;
    mTestServer.mockImplementation(() => new Promise((resolve) => { answer = () => resolve({ status: "online" }); }));
    renderList(entry("a", { relayRole: null }));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await screen.findByRole("link", { name: "a" });
    await user.click(screen.getByRole("button", { name: "Test" }));
    (document.activeElement as HTMLElement).blur();

    mGetServers.mockResolvedValue({ servers: [meanwhile] });
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    mGetServers.mockResolvedValue({ servers: [device("a")] });
    await act(async () => answer());
    await screen.findByRole("heading", { name: "Devices" });

    expect(screen.getByRole("link", { name: "a" })).toHaveFocus();
  });

  it("Remove on a device names the history it takes along", async () => {
    mDeleteServer.mockResolvedValue({});
    const user = renderList(device("a"));
    await screen.findByRole("link", { name: "a" });

    await user.click(screen.getByRole("button", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove Device" });
    expect(dialog).toHaveTextContent('Remove "a"? This also removes its metric history.');
    await user.click(within(dialog).getByRole("button", { name: "Remove" }));

    expect(mDeleteServer.mock.calls).toEqual([["a"]]);
    expect(await screen.findByText(/Device "a" removed/)).toBeInTheDocument();
  });
});

describe("ServersPage: cards appear with the list", () => {
  const OUTDATED = { relayRevision: OLD_SHA, latestRevision: NEW_SHA, relayOutdated: true, state: "outdated" };
  const CURRENT = { relayRevision: NEW_SHA, latestRevision: NEW_SHA, relayOutdated: false, state: "current" };
  const never = () => new Promise<never>(() => {});
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((ok, no) => { resolve = ok; reject = no; });
    return { promise, resolve, reject };
  }
  const notReached = () => Object.assign(new Error("unreachable"), { status: 502 });
  const cpu = (usage: number) => ({ cpu: { usage } });
  const shown = (name: string) => within(card(name)).getByTestId("metric-cpu").textContent;
  const DASH = "CPU–no value";
  const LOADING = "CPUloading";

  function start() {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(
      <Providers>
        <ServersPage />
      </Providers>,
    );
  }
  const refresh = () => act(async () => vi.advanceTimersByTimeAsync(30_000));
  const settle = (fn: () => void) => act(async () => fn());

  it("shows every card with the list and fills each one as its own answers come", async () => {
    const slowSystem = deferred<unknown>();
    const slowRelay = deferred<unknown>();
    mGetServers.mockResolvedValue({ servers: [device("slow"), entry("fast")] });
    mGetServerSystem.mockImplementation((id: string) => (id === "slow" ? slowSystem.promise : Promise.resolve(cpu(20))));
    mGetServerRelayStatus.mockImplementation((id: string) => (id === "slow" ? slowRelay.promise : Promise.resolve(OUTDATED)));
    start();

    await waitFor(() => expect(shown("fast")).toBe("CPU20%"));
    expect(screen.getByTestId("relay-outdated-fast")).toBeInTheDocument();
    expect(shown("slow")).toBe(LOADING);
    expect(screen.queryByTestId("relay-outdated-slow")).not.toBeInTheDocument();

    await settle(() => slowSystem.resolve(cpu(70)));
    expect(shown("slow")).toBe("CPU70%");
    await settle(() => slowRelay.resolve(OUTDATED));
    expect(screen.getByTestId("relay-outdated-slow")).toBeInTheDocument();
  });

  it("keeps what a card last knew until the new answer settles, and drops what failed", async () => {
    const system = deferred<unknown>();
    const relay = deferred<unknown>();
    mGetServers.mockResolvedValue({ servers: [device("d")] });
    mGetServerSystem.mockResolvedValue(cpu(20));
    mGetServerRelayStatus.mockResolvedValue(OUTDATED);
    start();
    await screen.findByTestId("relay-outdated-d");

    mGetServerSystem.mockReturnValue(system.promise);
    mGetServerRelayStatus.mockReturnValue(relay.promise);
    await refresh();
    expect(shown("d")).toBe("CPU20%");
    expect(screen.getByTestId("relay-outdated-d")).toBeInTheDocument();

    await settle(() => { system.reject(new Error("boom")); relay.reject(new Error("boom")); });
    expect(shown("d")).toBe(DASH);
    expect(screen.queryByTestId("relay-outdated-d")).not.toBeInTheDocument();
  });

  it("goes back to the stored status when the reading fails at the panel, and drops the last contact", async () => {
    mGetServers.mockResolvedValue({ servers: [device("d")] });
    mGetServerSystem.mockResolvedValue(cpu(20));
    mGetServerRelayStatus.mockResolvedValue(CURRENT);
    mGetServerMetrics.mockResolvedValue({ buckets: [{ start: new Date(2026, 0, 2, 12, 5).toISOString(), cpuPercent: 1 }] });
    start();
    await screen.findByText("online");

    mGetServerSystem.mockRejectedValue(notReached());
    await refresh();
    expect(await screen.findByText("offline")).toBeInTheDocument();
    await waitFor(() => expect(card("d")).toHaveTextContent("Last seen 2 Jan, 12:05"));

    mGetServerSystem.mockRejectedValue(Object.assign(new Error("boom"), { status: 500 }));
    await refresh();
    expect(await screen.findByText("online")).toBeInTheDocument();
    expect(card("d")).not.toHaveTextContent("Last seen");

    // The contact from before it answered does not come back while the history is read anew.
    mGetServerSystem.mockResolvedValue(cpu(20));
    await refresh();
    mGetServerSystem.mockRejectedValue(notReached());
    mGetServerMetrics.mockReturnValue(never());
    await refresh();
    expect(await screen.findByText("offline")).toBeInTheDocument();
    expect(card("d")).not.toHaveTextContent("Last seen");
  });

  it("does not let an older load overwrite what a newer one showed", async () => {
    const list = deferred<unknown>();
    const system = deferred<unknown>();
    const relay = deferred<unknown>();
    mGetServers.mockResolvedValue({ servers: [device("d", { name: "first" })] });
    mGetServerSystem.mockReturnValue(system.promise);
    mGetServerRelayStatus.mockReturnValue(relay.promise);
    start();
    await screen.findByRole("link", { name: "first" });

    // The second load waits for its list; the third answers first.
    mGetServers.mockReturnValueOnce(list.promise).mockResolvedValue({ servers: [device("d", { name: "third" })] });
    await refresh();
    mGetServerSystem.mockResolvedValue(cpu(30));
    mGetServerRelayStatus.mockResolvedValue(CURRENT);
    await refresh();
    await screen.findByTestId("relay-current-d");

    await settle(() => {
      list.resolve({ servers: [device("d", { name: "second" })] });
      system.resolve(cpu(90));
      relay.resolve(OUTDATED);
    });
    expect(screen.getByRole("link").textContent).toBe("third");
    expect(shown("third")).toBe("CPU30%");
    expect(screen.queryByTestId("relay-outdated-d")).not.toBeInTheDocument();
  });

  it("does not let an older history lookup bring back a last contact", async () => {
    const history = deferred<unknown>();
    mGetServers.mockResolvedValue({ servers: [device("d", { status: "offline" })] });
    mGetServerSystem.mockRejectedValue(notReached());
    mGetServerRelayStatus.mockResolvedValue(CURRENT);
    mGetServerMetrics.mockReturnValue(history.promise);
    start();
    await screen.findByText("offline");

    mGetServerSystem.mockResolvedValue(cpu(30));
    await refresh();
    await screen.findByText("online");
    mGetServerSystem.mockRejectedValue(notReached());
    mGetServerMetrics.mockReturnValue(never());
    await settle(() => history.resolve({ buckets: [{ start: new Date(2026, 0, 1, 8, 5).toISOString(), cpuPercent: 1 }] }));
    await refresh();

    await screen.findByText("offline");
    expect(card("d")).not.toHaveTextContent("Last seen");
  });

  // Loads that overlap must still fill in a card whose reading takes longer than the refresh.
  it("shows a slow reading although the next refresh has already started", async () => {
    const first = deferred<unknown>();
    mGetServers.mockResolvedValue({ servers: [device("d")] });
    mGetServerSystem.mockReturnValueOnce(first.promise).mockReturnValue(never());
    mGetServerRelayStatus.mockResolvedValue(CURRENT);
    start();
    await screen.findByRole("link", { name: "d" });
    await refresh();

    await settle(() => first.resolve(cpu(40)));
    expect(shown("d")).toBe("CPU40%");
  });

  it("frees the tested card's button without waiting for another card", async () => {
    mGetServers.mockResolvedValue({ servers: [device("slow"), device("fast")] });
    mGetServerSystem.mockImplementation((id: string) => (id === "slow" ? never() : Promise.resolve(cpu(20))));
    mGetServerRelayStatus.mockResolvedValue(CURRENT);
    mTestServer.mockResolvedValue({ status: "online" });
    const user = userEvent.setup();
    render(
      <Providers>
        <ServersPage />
      </Providers>,
    );
    await screen.findByRole("link", { name: "fast" });

    await user.click(within(card("fast")).getByRole("button", { name: "Test" }));

    await screen.findByText(/Device online/);
    await waitFor(() => expect(within(card("fast")).getByRole("button", { name: "Test" })).toBeEnabled());
  });
});
