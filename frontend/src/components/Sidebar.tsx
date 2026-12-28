"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { acquireInert, releaseInert } from "@/lib/inert";
import { wrapTabFocus } from "@/lib/focus-wrap";
import { closeLayer, isTopLayer, LAYER_DRAWER, onLayerClosed, openLayer, type Layer } from "@/lib/layers";
import { API_BASE as BASE } from "@/lib/base-url";

const MOBILE_QUERY = "(max-width: 768px)";

// Focusable-element query used to move focus into the drawer when it opens
// and to find the ends of its Tab wrap.
const FOCUSABLE =
  'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])';

function getIsMobile(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(MOBILE_QUERY).matches
    : false;
}

function subscribeMobile(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const mq = window.matchMedia(MOBILE_QUERY);
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

export default function Sidebar() {
  const pathname = usePathname();
  const router = useRouter();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [logoutFailed, setLogoutFailed] = useState(false);
  // Mirrors the 768px breakpoint in globals.css: below it the sidebar is an
  // off-canvas drawer and must leave the tab order while closed. Read through
  // useSyncExternalStore so a client render sees the real viewport at once and
  // hydration of server markup (server snapshot: desktop, which carries no
  // inert attribute) re-renders with it, and the layout effect below then
  // holds the closed drawer inert.
  const isMobile = useSyncExternalStore(subscribeMobile, getIsMobile, () => false);

  const drawerRef = useRef<HTMLDivElement>(null);
  const menuBtnRef = useRef<HTMLButtonElement>(null);
  const barRef = useRef<HTMLElement>(null);
  const logoutBtnRef = useRef<HTMLButtonElement>(null);
  const wasOpenRef = useRef(false);
  // The drawer's entry in the keyboard layer stack while it is open.
  const layerRef = useRef<Layer | null>(null);

  const closeMobile = useCallback(() => setMobileOpen(false), []);

  // The drawer only exists on mobile, so every drawer-driven attribute below
  // is derived from this conjunction: a mobileOpen left behind by a viewport
  // change can then never apply its inertness or open state on desktop. The
  // reset effect below still clears mobileOpen itself so the state is not
  // merely masked.
  const drawerOpen = mobileOpen && isMobile;

  // A viewport that grows past the breakpoint closes the drawer; without this
  // the drawer would only be masked while desktop-wide and reopen on its own
  // when the viewport shrinks back.
  useEffect(() => {
    if (!isMobile) setMobileOpen(false);
  }, [isMobile]);

  // Only the topmost layer reacts to Escape and Tab: a confirm dialog open at
  // the same time (it ranks above the drawer) takes both keys, so one Escape
  // closes the dialog and the next one the drawer.
  useEffect(() => {
    if (!mobileOpen) return;
    function onKey(e: KeyboardEvent) {
      const layer = layerRef.current;
      if (!layer || !isTopLayer(layer)) return;
      if (e.key === "Escape") {
        closeMobile();
        return;
      }
      // Wrap Tab inside the drawer. wrapTabFocus also pulls focus in when it
      // sits outside, but only from the body (after a click on the overlay):
      // another element holding focus, such as the input of a prompt dialog
      // that is not on the layer stack, keeps its Tab.
      const drawer = drawerRef.current;
      if (e.key !== "Tab" || !drawer) return;
      const active = document.activeElement;
      if (active && active !== document.body && !drawer.contains(active)) return;
      wrapTabFocus(e, drawer, Array.from(drawer.querySelectorAll<HTMLElement>(FOCUSABLE)));
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [mobileOpen, closeMobile]);

  // A closed drawer on mobile leaves the tab order and the accessibility tree.
  // Held through the shared inert counter, like every other `inert` in the
  // shell, so a confirm dialog open at the same time and this hold release
  // independently (a plain attribute would be removed by whichever lets go
  // first, or skipped by acquireInert as "owned elsewhere"). A layout effect:
  // the hold is in place before the first client paint.
  useLayoutEffect(() => {
    const drawer = drawerRef.current;
    if (!drawer || !isMobile || drawerOpen) return;
    acquireInert(drawer);
    return () => releaseInert(drawer);
  }, [isMobile, drawerOpen]);

  // While the drawer is open on mobile, everything outside it must leave the
  // tab order and the accessibility tree: the page content (`.app-content`),
  // the skip link (a direct child of the shell that AppShell renders, ahead of
  // this component) and the mobile bar (the header rendered below). AppShell
  // does not manage their `inert` attribute, so the drawer's owner (this
  // component, which owns every close path: Escape, overlay, link click, menu
  // button, viewport change) holds them through the shared inert counter: a
  // confirm dialog open at the same time keeps each element inert after this
  // hold is released (and the other way round). Declared before the focus
  // effect so the attributes are gone before focus is returned to the menu
  // button. Keyed on drawerOpen so a desktop render also runs the release even
  // though mobileOpen may not have changed yet.
  useEffect(() => {
    if (!drawerOpen) return;
    // The skip link and the page column are direct children of the shell this
    // sidebar sits in; scoping to it leaves a same-named element elsewhere
    // alone and yields nothing outside a shell.
    const shell = drawerRef.current?.closest(".app-layout");
    const held = [
      ...(shell ? Array.from(shell.querySelectorAll(":scope > .app-content, :scope > .skip-link")) : []),
      barRef.current,
    ].filter((el): el is Element => el !== null);
    held.forEach((el) => acquireInert(el));
    const layer = openLayer(LAYER_DRAWER);
    layerRef.current = layer;
    // A layer above this one closed: when focus did not come back into the
    // drawer (the opener behind the drawer is inert), put it there.
    const stopListening = onLayerClosed(() => {
      const drawer = drawerRef.current;
      if (!drawer || !isTopLayer(layer) || drawer.contains(document.activeElement)) return;
      drawer.querySelector<HTMLElement>(FOCUSABLE)?.focus();
    });
    return () => {
      stopListening();
      layerRef.current = null;
      closeLayer(layer);
      held.forEach((el) => releaseInert(el));
    };
  }, [drawerOpen]);

  // Open: move focus into the drawer (the header, the page content and the
  // skip link are inert while open; Tab wraps inside the drawer through the
  // key handler above). Close (Escape, overlay click,
  // link click, menu button, all funneling through mobileOpen): return focus
  // to the menu button, but only while still on mobile: when the drawer
  // closes because the viewport grew past the breakpoint, the menu button is
  // hidden and must not steal focus. Skips the initial mount, when nothing
  // was focused yet.
  // The open-side focus waits two frames: the drawer becomes visible only
  // once the CSS visibility transition has started, and focus() on a
  // still-computed-hidden subtree is ignored by browsers (a single frame is
  // not enough for the transition to be live).
  useEffect(() => {
    if (drawerOpen === wasOpenRef.current) return;
    wasOpenRef.current = drawerOpen;
    if (drawerOpen) {
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          // A confirm dialog open on top keeps the focus it has.
          const layer = layerRef.current;
          if (!wasOpenRef.current || !layer || !isTopLayer(layer)) return;
          drawerRef.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
        }),
      );
    } else if (isMobile) {
      menuBtnRef.current?.focus();
    }
  }, [drawerOpen, isMobile]);

  // The logout alert renders above the button and pushes it down: on a short
  // screen the sidebar scrolls so the button stays in view for the next try.
  useEffect(() => {
    if (logoutFailed) logoutBtnRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [logoutFailed]);

  // Close mobile sidebar on route change
  useEffect(() => { closeMobile(); }, [pathname, closeMobile]);

  if (pathname === "/login") return null;

  async function handleLogout() {
    // A new attempt removes the alert of the last one, so a second failure
    // shows it again instead of leaving the old one standing unchanged.
    setLogoutFailed(false);
    try {
      const res = await fetch(`${BASE}/api/auth/logout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
      });
      if (!res.ok) {
        setLogoutFailed(true);
        return;
      }
      router.push("/login");
    } catch {
      setLogoutFailed(true);
    }
  }

  function navClass(path: string) {
    const active = path === "/" ? pathname === "/" : pathname.startsWith(path);
    return `sidebar-link${active ? " sidebar-link-active" : ""}`;
  }

  return (
    <>
      {/* Mobile top bar: fixed positioning, outside flex flow. A <header> so
          it is the banner landmark (axe: region rule); held inert through the
          shared counter while the drawer is open (see the effect above) so Tab
          cannot escape the drawer through the menu button. */}
      <header ref={barRef} className="mobile-bar">
        <button
          ref={menuBtnRef}
          className="mobile-menu-btn"
          onClick={() => setMobileOpen(!mobileOpen)}
          aria-label="Toggle menu"
          aria-expanded={drawerOpen}
          aria-haspopup="dialog"
        >
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
            <path d="M3 5h14M3 10h14M3 15h14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </button>
        <span className="mobile-bar-title">Deploy Panel</span>
      </header>

      {/* Overlay for mobile */}
      {drawerOpen && <div className="sidebar-overlay" role="presentation" onClick={closeMobile} />}

      {/* Sidebar. A div with an explicit role that is never absent: an aside
          may not carry role=dialog (ARIA in HTML), and the element must stay
          the same node when the drawer opens. Closed and on desktop it is the
          complementary landmark an aside would be. */}
      <div
        ref={drawerRef}
        className={`sidebar${drawerOpen ? " sidebar-open" : ""}`}
        role={drawerOpen ? "dialog" : "complementary"}
        aria-modal={drawerOpen ? true : undefined}
        aria-label={drawerOpen ? "Main menu" : undefined}
      >
        <div className="sidebar-top">
          <div className="sidebar-brand-row">
            <Link href="/" className="sidebar-brand">
              {/*
                Brand mark — package/box glyph (the original deploy-panel mark),
                stroke=currentColor so it picks up the white glyph colour from
                .sidebar-logo (white on a cyan tile). Same mark as the favicon.
                aria-hidden because the adjacent text provides the accessible label.
              */}
              <div className="sidebar-logo">
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  viewBox="0 0 24 24"
                  width="18"
                  height="18"
                  aria-hidden="true"
                >
                  <path d="M6 9.5l6-3 6 3v5l-6 3-6-3z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
                  <path d="M12 14.5v-5M6 9.5l6 2.5 6-2.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
                </svg>
              </div>
              <span className="sidebar-brand-text">Deploy Panel</span>
            </Link>
            <button className="mobile-close-btn" onClick={closeMobile} aria-label="Close menu">
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
                <path d="M4 4l10 10M14 4L4 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            </button>
          </div>

          <nav className="sidebar-nav">
            {/* Dashboard — 4-quadrant grid */}
            <Link href="/" className={navClass("/")}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <rect x="1" y="1" width="6" height="6" rx="1" stroke="currentColor" strokeWidth="1.5" />
                <rect x="9" y="1" width="6" height="6" rx="1" stroke="currentColor" strokeWidth="1.5" />
                <rect x="1" y="9" width="6" height="6" rx="1" stroke="currentColor" strokeWidth="1.5" />
                <rect x="9" y="9" width="6" height="6" rx="1" stroke="currentColor" strokeWidth="1.5" />
              </svg>
              Dashboard
            </Link>
            {/* Servers — two rack slabs with status dot */}
            <Link href="/servers" className={navClass("/servers")}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <rect x="2" y="2" width="12" height="4" rx="1" stroke="currentColor" strokeWidth="1.5" />
                <rect x="2" y="10" width="12" height="4" rx="1" stroke="currentColor" strokeWidth="1.5" />
                <circle cx="5" cy="4" r="0.75" fill="currentColor" />
                <circle cx="5" cy="12" r="0.75" fill="currentColor" />
              </svg>
              Servers
            </Link>
            {/* Deploys — upward arrow (push/deploy to server) with base bar */}
            <Link href="/deploys" className={navClass("/deploys")}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M8 13V5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                <path d="M5 8l3-3 3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                <path d="M3 13h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
              Deploys
            </Link>
            {/* Scheduled — calendar */}
            <Link href="/scheduled" className={navClass("/scheduled")}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <rect x="2" y="3" width="12" height="11" rx="1" stroke="currentColor" strokeWidth="1.5" />
                <path d="M2 6h12M6 2v2M10 2v2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
              Scheduled
            </Link>
            {/* Audit Log — document with text lines */}
            <Link href="/audit" className={navClass("/audit")}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M4 2h8a1 1 0 011 1v10a1 1 0 01-1 1H4a1 1 0 01-1-1V3a1 1 0 011-1z" stroke="currentColor" strokeWidth="1.5" />
                <path d="M6 5h4M6 8h4M6 11h2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
              Audit Log
            </Link>
          </nav>
        </div>

        <div className="sidebar-bottom">
          {/* Settings — gear */}
          <Link href="/settings" className={navClass("/settings")}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <circle cx="8" cy="8" r="2.5" stroke="currentColor" strokeWidth="1.5" />
              <path d="M8 1v2M8 13v2M1 8h2M13 8h2M3.05 3.05l1.41 1.41M11.54 11.54l1.41 1.41M3.05 12.95l1.41-1.41M11.54 4.46l1.41-1.41" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
            Settings
          </Link>
          {logoutFailed && (
            <p role="alert" className="form-error" style={{ marginBottom: "var(--space-2)" }}>
              Logout failed. Your session is still active.
            </p>
          )}
          {/* Logout — arrow exiting a box */}
          <button ref={logoutBtnRef} onClick={handleLogout} className="sidebar-link sidebar-logout">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M6 14H3a1 1 0 01-1-1V3a1 1 0 011-1h3M11 11l3-3-3-3M14 8H6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            Logout
          </button>
        </div>
      </div>
    </>
  );
}
