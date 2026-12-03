/**
 * Runtime React brick loader (modular UI).
 *
 * A Melis module can ship its own React UI ("brick"). At runtime the shell asks
 * the backend which ACTIVE modules expose a brick (GET /melis/react-api/react-modules),
 * loads each brick's IIFE bundle from the module's public/ (served by MelisAssetManager),
 * and registers its page component + route. The brick therefore appears *if and only if*
 * its module is active.
 *
 * React / ReactRouter are shared singletons exposed by the host on `window`
 * (see `main.tsx`); brick bundles consume them as externals, so hooks, context and
 * the host Router all work across the boundary.
 */
import { lazy, useEffect, useReducer, type ComponentType, type LazyExoticComponent } from 'react'

import * as melisApi from '@/lib/melis-api'
import { routeForForward } from '@/lib/tool-routes'

export interface BrickDef {
  id: string
  /** Owning Melis module (e.g. "MelisCms") — used to attach a sidebar panel to its nav section. */
  module: string
  route: string
  label: string
  forwardKey: string | null
  melisKey: string | null
  /**
   * Opt-in to the host sub-tab pattern (native "User Management" look). When true, the host
   * TabBridge collapses /[section]/[tool]/:id to ONE tool top tab and the host SubTabBar renders
   * the opened records (the brick registers them via window.__melisOpenSubTab). When false (default)
   * the brick keeps a separate top tab per opened entity (e.g. the News brick).
   */
  subTabs: boolean
  /**
   * Opt-in to persistent mounting (manifest `persistent: true`). The Shell mounts the brick on its
   * first visit and NEVER unmounts it: navigating to another tool only CSS-hides it. Its state,
   * fetched data and in-tree legacy iframe therefore survive tab/sub-tab switches.
   *
   * The Shell scopes the brick's router context to its own route (see Shell.tsx `BrickHost`), so a
   * hidden brick can no longer read a foreign route's `:id` and hijack another tool's navigation.
   * It ALSO receives an `active` prop; a brick may still freeze its own route-reading on it
   * (see CmsStylePage) — belt and braces, and required for any brick that reads a global signal.
   * Off by default (mount only while active).
   */
  persistent: boolean
  /** Routed page rendered in the content area (optional). May be a React.lazy exotic. */
  Component?: ComponentType | LazyExoticComponent<ComponentType>
  /** Left-sidebar panel rendered under the module's nav section (optional). */
  Sidebar?: ComponentType
  /** Topbar widget (e.g. the messenger notification icon), rendered next to the language switcher (optional). */
  Header?: ComponentType
  /**
   * Global overlay rendered ONCE at the shell root, outside the routed content and above
   * everything else (optional) — for a module-owned floating UI that must be reachable from
   * any tool, e.g. the MelisAI assistant (FAB + chat panel). Route-independent: it stays
   * mounted across navigations, so its own state (an open chat session) survives.
   */
  Overlay?: ComponentType
  /**
   * A section rendered inside MelisCore's native Other Config page (System configuration ->
   * Other Config), appended after the built-in sections -- lets a module contribute admin
   * settings there without melis-core knowing about it by name.
   */
  OtherConfigSection?: ComponentType
}

/** `Module/Controller` → React route, fed to the menu so legacy entries link to bricks. */
export const BRICK_ROUTES: Record<string, string> = {}

let bricks: BrickDef[] = []
let status: 'idle' | 'loading' | 'done' = 'idle'
let version = 0
const listeners = new Set<() => void>()

function notify() {
  version += 1
  listeners.forEach((l) => l())
}

// ── Active-module detection ───────────────────────────────────────────────────
// The set of active Melis module names (those exposing a React brick). Kept
// SEPARATE from `bricks` (which the lazy loader mutates by splicing entries) and
// refreshable on its own — so module-gated UI (useModuleActive) can react to a
// module being enabled/disabled WITHOUT a full page reload (see refreshActiveModules).
let activeModules = new Set<string>()
const activeModuleListeners = new Set<() => void>()

function notifyActiveModules() {
  activeModuleListeners.forEach((l) => l())
}

/** Replace the active-module set; notify consumers only when it actually changed. */
function setActiveModules(names: string[]) {
  const next = new Set(names)
  const changed = next.size !== activeModules.size || [...next].some((n) => !activeModules.has(n))
  if (changed) {
    activeModules = next
    notifyActiveModules()
  }
}

/**
 * Re-fetch ONLY the active-modules list (cheap, no-store JSON — no bundle loading)
 * and update useModuleActive consumers. Called on navigation (see Shell) so toggling
 * a module in the Modules tool is reflected when the user reopens a gated tool,
 * instead of requiring a full page reload.
 */
export async function refreshActiveModules(): Promise<void> {
  try {
    const list = await melisApi.fetchReactModules()
    setActiveModules(list.map((m) => m.module))
  } catch {
    /* keep the previous set on error */
  }
}

/** Where brick bundles self-register their components, keyed by brick id. */
type RegisteredBrick = { Component?: ComponentType; Sidebar?: ComponentType; Header?: ComponentType; Overlay?: ComponentType; OtherConfigSection?: ComponentType }
function componentRegistry(): Record<string, RegisteredBrick> {
  const w = window as unknown as { __MELIS_BRICK_COMPONENTS__?: Record<string, RegisteredBrick> }
  return (w.__MELIS_BRICK_COMPONENTS__ ??= {})
}

// Dedup by URL — INCLUDING in-flight loads. A single bundle can be requested many times
// concurrently: a multi-brick module (e.g. melis-commerce ships 13 brick ids from ONE brick.js)
// produces one `load(m)` prefetch per id, plus the React.lazy factory on first route visit —
// all calling loadScript() with the same URL. Keying only on COMPLETED loads (a Set filled in
// onload) let every concurrent caller append its own <script> before the first resolved, so the
// same brick.js was fetched N times (visible with cache disabled). Caching the promise collapses
// all concurrent and later calls onto a single network request.
const scriptLoads = new Map<string, Promise<void>>()

function loadScript(url: string): Promise<void> {
  const existing = scriptLoads.get(url)
  if (existing) return existing
  const p = new Promise<void>((resolve, reject) => {
    const el = document.createElement('script')
    el.src = url
    el.async = true
    el.onload = () => resolve()
    el.onerror = () => reject(new Error(`Failed to load brick bundle: ${url}`))
    document.head.appendChild(el)
  }).catch((e) => {
    // Don't cache a rejection: drop the entry so a later call can retry the (failed) load.
    scriptLoads.delete(url)
    throw e
  })
  scriptLoads.set(url, p)
  return p
}

export function getBricks(): BrickDef[] {
  return bricks
}

/**
 * Effective route a brick is mounted at: the tree-derived /[section]/[tool] (from the menu, via
 * its forwardKey) when available, else the brick's own manifest route (e.g. the CMS page brick,
 * which has no menu forward and ships a fixed route).
 */
export function brickRoute(b: BrickDef): string {
  return (b.forwardKey ? routeForForward(b.forwardKey) : null) ?? b.route
}

/**
 * Other URLs known for a native tool (documentation, older registry entries) → its forwardKey.
 * Bricks don't need an entry: their manifest route is handled generically below.
 */
const ROUTE_ALIASES: Record<string, string> = {
  '/melis-core/other-config': 'MelisCore/MelisCoreOtherConfig',
  '/melis-core/otherconfig':  'MelisCore/MelisCoreOtherConfig',
  '/otherconfig':             'MelisCore/MelisCoreOtherConfig',
}

/**
 * The menu URL to use for `path` when `path` is ANOTHER known URL of a tool — a brick's manifest
 * route (e.g. /melis-core/sql while the menu mounts the tool at /melis-core/melissql) or an alias
 * above — keeping any sub-path. null when `path` is already the menu URL, unknown, or the tool is
 * not in the user's menu (no route registered: the usual "Access denied" then applies).
 * Mantis #0011560 / #0011541.
 */
export function canonicalToolPath(path: string): string | null {
  const swap = (from: string, to: string | null) =>
    to && to !== from && (path === from || path.startsWith(from + '/')) ? to + path.slice(from.length) : null
  for (const b of bricks) {
    if (!b.forwardKey || !b.route) continue
    const hit = swap(b.route, routeForForward(b.forwardKey))
    if (hit) return hit
  }
  for (const [alias, forwardKey] of Object.entries(ROUTE_ALIASES)) {
    const hit = swap(alias, routeForForward(forwardKey))
    if (hit) return hit
  }
  return null
}

/** First loaded brick with a Sidebar panel whose module is among `modules` (a nav section's modules). */
export function sidebarBrickForModules(modules: Set<string>): BrickDef | undefined {
  return bricks.find((b) => b.Sidebar && b.module && modules.has(b.module))
}

/** All loaded bricks that ship a topbar widget (rendered next to the language switcher). */
export function headerBricks(): BrickDef[] {
  return bricks.filter((b) => b.Header)
}

/** All loaded bricks that ship a global overlay (rendered once at the shell root). */
export function overlayBricks(): BrickDef[] {
  return bricks.filter((b) => b.Overlay)
}

/** All loaded bricks that contribute an Other Config section. */
export function otherConfigSectionBricks(): BrickDef[] {
  return bricks.filter((b) => b.OtherConfigSection)
}

/**
 * Is a given Melis module active? Detected via the presence of its React brick
 * in the /react-modules list (a module is listed *only* when it is active).
 *
 * Lets a NATIVE page conditionally render UI contributed by an optional module —
 * e.g. the « Rôle » filter/column of the Users tool, which is brought by
 * MelisSmallBusiness and must not appear when that module is off.
 *
 * Reads the dedicated `activeModules` set (refreshed on navigation via
 * {@link refreshActiveModules}), not `bricks` — so it stays correct even after a
 * module is toggled mid-session, without a full reload.
 *
 * ⚠️ Reliable only for modules that ship a brick (`brick.manifest.json`). For a
 * module without a brick, a different backend signal would be needed.
 */
export function isModuleActive(moduleName: string): boolean {
  return activeModules.has(moduleName)
}

/**
 * Reactive variant of {@link isModuleActive}: re-renders the caller whenever the
 * active-modules set changes (initial load, or a refresh after a module toggle).
 */
export function useModuleActive(moduleName: string): boolean {
  const [, force] = useReducer((x: number) => x + 1, 0)
  useEffect(() => {
    activeModuleListeners.add(force)
    return () => {
      activeModuleListeners.delete(force)
    }
  }, [])
  return activeModules.has(moduleName)
}

/**
 * Fetches the manifest of active bricks, registers their routes, and pulls their code in ONE
 * request — the server-concatenated `/melis/react-api/bricks-bundle.js?v=<signature>`, which glues
 * together every active module's brick.js. Routes still render through React.lazy + Suspense, but
 * the factory now awaits that shared load instead of a per-brick script.
 *
 * Why one request: a brick lives in its module's public/ folder, outside the document root, so it
 * is served by MelisAssetManager — a full Melis bootstrap per file (~0.3s vs ~2ms for a static
 * one). At ~50 bricks that was ~10s of cumulative PHP on a cold load. The bundle URL carries a
 * signature over every brick's mtime+size and is cached `immutable` for a year, so a rebuild
 * invalidates it and an unchanged install refetches nothing.
 *
 * Degrades gracefully: if the backend exposes no bundle URL (older melis-react-api) or the bundle
 * fails to load, each brick falls back to its own script, widget-only bricks first (see below).
 *
 * Idempotent: a second call while loading/loaded is a no-op (use `resetBricks` to force a
 * re-fetch, e.g. after logout/login).
 */
export async function loadBricks(): Promise<void> {
  if (status !== 'idle') return
  status = 'loading'
  try {
    const { bricks: list, bundleUrl } = await melisApi.fetchReactModulesFull()
    setActiveModules(list.map((m) => m.module))
    const next: BrickDef[] = []

    // ⚡ ONE request for every brick. Each per-brick URL is served by MelisAssetManager, i.e. costs
    // a FULL Melis bootstrap (~0.3s measured against ~2ms for a genuinely static file), because a
    // module's public/ folder is not under the document root. With ~50 bricks that was ~10s of
    // cumulative PHP per cold load, throttled further by the php-fpm worker pool — the reason this
    // loader used to stage its prefetch in two waves (widgets first) to get the Messenger bell in
    // early. The backend now concatenates all active bricks into a single immutable-cached script
    // (GET /melis/react-api/bricks-bundle.js?v=<signature>), so one round-trip brings everything
    // and the staging is unnecessary: widgets register as soon as it lands.
    //
    // Started immediately (not awaited): the shell must render now, and Sidebar/Header/Overlay
    // components only exist once brick code has executed.
    const bundleLoad = bundleUrl ? loadScript(bundleUrl).then(() => true, () => false) : null

    /**
     * Ensures the code of one brick has executed. Prefers the concatenated bundle; if the backend
     * doesn't offer one (older API) or it failed to load, falls back to that brick's own script —
     * so a bundle problem degrades to the previous behaviour instead of an empty back-office.
     */
    const ensureCode = async (ownUrl: string): Promise<void> => {
      if (bundleLoad && (await bundleLoad)) return
      await loadScript(ownUrl).catch(() => {})
    }

    for (const m of list) {
      if (!m.bundleUrl) continue

      // Register the menu→route mapping immediately so useNavMenu can resolve legacy menu
      // entries to React routes even before the brick bundle is downloaded.
      if (m.forwardKey && m.route) BRICK_ROUTES[m.forwardKey] = m.route

      const bundleUrl = m.bundleUrl
      const brickId   = m.id

      // React.lazy: the IIFE is fetched only on the first render of this route.
      // The Suspense boundary already in App.tsx shows PageLoader while it loads.
      // On error we return a no-op component rather than letting the promise reject
      // (which would propagate to the nearest error boundary and crash the shell).
      const LazyComponent = lazy(async (): Promise<{ default: ComponentType }> => {
        await ensureCode(bundleUrl)
        const reg = componentRegistry()[brickId]
        const C   = reg?.Component

        if (!C) {
          // Bundle loaded but registered no Component (build error, Sidebar/Header-only, or
          // failed script). Remove this brick from the route table so the catch-all ZonePage
          // can handle the URL via its melisKey — same behaviour as the old eager loader which
          // excluded non-registering bricks from bricks[] entirely.
          const idx = bricks.findIndex((b) => b.id === brickId)
          if (idx >= 0) {
            bricks.splice(idx, 1)
            if (m.forwardKey) delete BRICK_ROUTES[m.forwardKey]
            // Sidebar/Header/Overlay still valid without a Component page (e.g. Messenger bell,
            // MelisAI assistant).
            if (reg?.Sidebar || reg?.Header || reg?.Overlay || reg?.OtherConfigSection) {
              bricks.push({
                id: m.id, module: m.module, route: '', label: m.label,
                forwardKey: m.forwardKey, melisKey: m.melisKey, subTabs: m.subTabs ?? false,
                persistent: m.persistent ?? false,
                Component: undefined, Sidebar: reg.Sidebar, Header: reg.Header, Overlay: reg.Overlay,
                OtherConfigSection: reg.OtherConfigSection,
              })
            }
            notify()
          }
          return { default: (() => null) as unknown as ComponentType }
        }

        // Bundle may also export Sidebar / Header / Overlay — patch the BrickDef in-place so
        // sidebarBrickForModules() / headerBricks() / overlayBricks() see them next render.
        const def = bricks.find((b) => b.id === brickId)
        if (def && reg) {
          def.Sidebar = reg.Sidebar
          def.Header  = reg.Header
          def.Overlay = reg.Overlay
          def.OtherConfigSection = reg.OtherConfigSection
          notify()
        }
        return { default: C }
      })

      next.push({
        id:         m.id,
        module:     m.module,
        route:      m.route ?? '',
        label:      m.label,
        forwardKey: m.forwardKey,
        melisKey:   m.melisKey,
        subTabs:    m.subTabs ?? false,
        persistent: m.persistent ?? false,
        Component:  LazyComponent,
        // Sidebar, Header and Overlay are unknown until the bundle executes — set lazily above.
        Sidebar:    undefined,
        Header:     undefined,
        Overlay:    undefined,
        OtherConfigSection: undefined,
      })
    }
    bricks = next

    // Prefetch: with the concatenated bundle a single script carries every brick, so there is
    // nothing to stage — `bundleLoad` above is already in flight. Once it lands, patch each def
    // with whatever its brick registered (Sidebar / Header / Overlay / OtherConfigSection are only
    // knowable after the code runs) and notify ONCE.
    //
    // Fallback path (no bundle URL, or the bundle failed): fetch each brick's own script, exactly
    // as before — widget-only bricks (no route AND no forwardKey: their sole purpose is a widget
    // visible from boot, e.g. the Messenger bell) go FIRST, because those requests are serialised
    // by PHP and a page bundle the user may never open must not delay the bell.
    const patchFromRegistry = (brickId: string): boolean => {
      const reg = componentRegistry()[brickId]
      const def = bricks.find((b) => b.id === brickId)
      if (!def || !reg) return false
      def.Sidebar = reg.Sidebar
      def.Header  = reg.Header
      def.Overlay = reg.Overlay
      def.OtherConfigSection = reg.OtherConfigSection
      return !!(reg.Sidebar || reg.Header || reg.Overlay || reg.OtherConfigSection)
    }

    const loadOwn = (m: (typeof list)[number]) => {
      if (!m.bundleUrl) return Promise.resolve()
      return loadScript(m.bundleUrl)
        .then(() => {
          if (patchFromRegistry(m.id)) notify()
        })
        .catch(() => {})
    }

    const prefetchOwnBundles = () => {
      const isWidgetOnly = (m: (typeof list)[number]) => !m.route && !m.forwardKey
      const widgetOnly   = list.filter((m) => m.bundleUrl && isWidgetOnly(m))
      const pages        = list.filter((m) => m.bundleUrl && !isWidgetOnly(m))
      // Wait for the widgets to be in (and their own data fetches to have left) before flooding
      // PHP with page bundles: they share the session lock, and a red unread badge arriving
      // seconds after its icon looks broken.
      const startPages = () => pages.forEach((m) => void loadOwn(m))
      void Promise.all(widgetOnly.map(loadOwn)).then(() => {
        const ric = (window as unknown as {
          requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void
        }).requestIdleCallback
        if (typeof ric === 'function') ric(startPages, { timeout: 2000 })
        else window.setTimeout(startPages, 1200)
      })
    }

    if (bundleLoad) {
      void bundleLoad.then((ok) => {
        if (!ok) return prefetchOwnBundles()
        let changed = false
        for (const m of list) changed = patchFromRegistry(m.id) || changed
        if (changed) notify()
      })
    } else {
      prefetchOwnBundles()
    }
  } catch {
    /* leave bricks empty on error */
  } finally {
    status = 'done'
    notify()
  }
}

let refreshing: Promise<void> | null = null

/**
 * Brings the brick list up to date without reloading the page (used by `refreshMenu`, see
 * hooks/useNavMenu.ts): a brick listed since the load (e.g. a dynamic tool just published) gets its
 * route, a brick no longer listed (a deleted tool) loses it. The code of a new brick must be
 * registered already (window.__melisRegisterBrick) or comes from its own script on its first
 * render. The concatenated bundle is not loaded again: it would run every brick a second time.
 */
export function refreshBricks(): Promise<void> {
  if (status !== 'done') return Promise.resolve()
  return (refreshing ??= (async () => {
    try {
      const list = await melisApi.fetchReactModules()
      setActiveModules(list.map((m) => m.module))
      const listed = new Set(list.map((m) => m.id))
      const kept = bricks.filter((b) => listed.has(b.id))
      for (const gone of bricks.filter((b) => !listed.has(b.id))) {
        if (gone.forwardKey && BRICK_ROUTES[gone.forwardKey] === gone.route) delete BRICK_ROUTES[gone.forwardKey]
      }
      const added: BrickDef[] = []
      for (const m of list) {
        if (!m.bundleUrl || kept.some((b) => b.id === m.id)) continue
        if (m.forwardKey && m.route) BRICK_ROUTES[m.forwardKey] = m.route
        const ownUrl = m.bundleUrl
        const reg = componentRegistry()[m.id]
        added.push({
          id: m.id, module: m.module, route: m.route ?? '', label: m.label, forwardKey: m.forwardKey, melisKey: m.melisKey,
          subTabs: m.subTabs ?? false, persistent: m.persistent ?? false,
          Component: reg?.Component ?? lazy(async (): Promise<{ default: ComponentType }> => {
            await loadScript(ownUrl).catch(() => {})
            return { default: componentRegistry()[m.id]?.Component ?? ((() => null) as unknown as ComponentType) }
          }),
          Sidebar: reg?.Sidebar, Header: reg?.Header, Overlay: reg?.Overlay, OtherConfigSection: reg?.OtherConfigSection,
        })
      }
      if (added.length || kept.length !== bricks.length) {
        bricks = [...kept, ...added]   // a new array: memos that depend on the list see the change
        notify()
      }
    } catch {
      /* keep the current bricks on error */
    } finally {
      refreshing = null
    }
  })())
}

/** Resets the loader so the next `loadBricks()` re-fetches (e.g. after logout/login). */
export function resetBricks(): void {
  bricks = []
  for (const k of Object.keys(BRICK_ROUTES)) delete BRICK_ROUTES[k]
  status = 'idle'
  setActiveModules([])
  notify()
}

/** Subscribe to brick-list changes; returns the current bricks and re-renders on update. */
export function useBricks(): BrickDef[] {
  const [, force] = useReducer((x: number) => x + 1, 0)
  useEffect(() => {
    listeners.add(force)
    return () => {
      listeners.delete(force)
    }
  }, [])
  return bricks
}

/**
 * Has the brick list been fetched? False during the cold load — a moment where a deep-linked
 * tool URL (/[section]/[tool]/:id) cannot yet be recognised as belonging to a `subTabs` brick.
 * Callers must WAIT for this (see TabBridge) instead of treating the URL as an unknown route:
 * the menu (/menu) and the brick list (/react-modules) are two independent fetches, and when the
 * menu won the race a refreshed sub-tab spawned a stray top tab labelled with the raw id ("4").
 */
export function bricksReady(): boolean {
  return status === 'done'
}

/**
 * Version counter of the brick registry — bumped on every change (load, lazy component
 * registration, reset). Unlike {@link useBricks}, it changes even when the list ends up EMPTY
 * (error / no brick), so an effect depending on it still re-runs once loading is over.
 */
export function useBricksVersion(): number {
  const [, force] = useReducer((x: number) => x + 1, 0)
  useEffect(() => {
    listeners.add(force)
    return () => {
      listeners.delete(force)
    }
  }, [])
  return version
}
