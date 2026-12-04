/**
 * Tree-driven tool routes.
 *
 * URL scheme: /[section]/[tool][/...]  where
 *   - [section] = kebab of the TOP-LEVEL menu section the tool appears under
 *     (e.g. a tool shown under "MelisCMS" → /melis-cms/…), regardless of which code
 *     module actually owns the tool.
 *   - [tool]    = a stable slug derived from the tool's app.interface key (node.key).
 *
 * The mapping (route ↔ melisKey / forwardKey) is built from the live menu in useNavMenu
 * and kept here so any component can resolve a pretty route back to the melisKey it must
 * render (the iframe pool keys by melisKey). Persisted to sessionStorage so a deep-link
 * reload resolves instantly, before the menu round-trip finishes.
 */

import { useEffect, useReducer } from 'react'

const STORAGE_KEY = 'melis-tool-routes'

interface ToolRouteEntry {
  route: string
  melisKey: string | null
  forwardKey: string | null
  /** melisKey du NŒUD DE MENU de l'outil, enregistré même quand l'outil a une page React
   *  (`melisKey` est alors null pour que le pool d'iframes ne le recouvre pas). Sert au sens
   *  inverse — melisKey → route — pour les appelants qui ne connaissent que la clé Melis
   *  (icône « clé à molette » `open_tool` des formulaires de plugin, cf. routeForMelisKey). */
  navMelisKey?: string | null
  /** Nom de l'outil TEL QUE TRADUIT par le menu (`/react-api/menu` → node.name). Les libellés
   *  statiques des manifestes de briques ne le sont pas : c'est cette entrée qui donne le bon
   *  titre d'onglet dans la langue de la session. */
  label?: string
}

function kebab(s: string): string {
  return s
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2') // camelCase → camel-Case
    .replace(/[\s_]+/g, '-') // spaces/underscores → dash
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '') // drop anything else
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}

/** Section slug from the top-level section name (e.g. "MelisCMS" → "melis-cms"). */
export function sectionSlug(name: string): string {
  return kebab(name) || 'tool'
}

/**
 * Fixed section slugs, by section KEY. A section label can be translated ("Custom / Projects" /
 * "Personnalisé / Projets"), so building the URL from it gave one URL per back-office language and
 * the other language's URL showed "Access denied" (ticket 0011735). The values are the URLs used so
 * far by the English back-office, so no existing link changes.
 */
export const SECTION_SLUGS: Record<string, string> = {
  meliscore_toolstree_section:        'melis-core',
  meliscms_toolstree_section:         'melis-cms',
  melismarketing_toolstree_section:   'melis-marketing',
  meliscommerce_toolstree_section:    'melis-commerce',
  melisai_toolstree_section:          'melis-ai',
  melisothers_toolstree_section:      'others',
  meliscustom_toolstree_section:      'custom-projects',
  melismarketplace_toolstree_section: 'marketplace',
}

/**
 * Former section slugs built from a translated label → fixed slug. Old links and bookmarks
 * (e.g. /personnalise-projets/dyntool-35) are redirected with `canonicalToolPath`. Both spellings
 * of "personnalisé" exist: one build dropped the accented letter, another removed only the accent.
 */
const SECTION_ALIASES: Record<string, string> = {
  'personnalise-projets': 'custom-projects',
  'personnalis-projets':  'custom-projects',
  'autres':               'others',
}

/** Accent-free form of a label ("Personnalisé" → "Personnalise"), before `kebab`. */
function stripAccents(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '')
}

/**
 * Section slug from the section KEY, never from its (translated) label. A section missing from
 * SECTION_SLUGS (added by a module later) gets a slug derived from its key
 * (e.g. "melisshop_toolstree_section" → "melis-shop"), the same in every language.
 * When `name` (the label shown in this language) gives another slug, it is kept as an alias so a
 * URL built from that label still opens the tool.
 */
export function sectionSlugForKey(key: string, name = ''): string {
  const slug = SECTION_SLUGS[key]
    ?? (kebab(key.replace(/_toolstree_section$|_section$/, '').replace(/^melis(?=[a-z])/, 'melis-')) || sectionSlug(name))
  if (name) {
    for (const old of new Set([sectionSlug(name), sectionSlug(stripAccents(name))])) {
      if (old !== slug && old !== 'tool' && !SECTION_SLUGS_SET.has(old)) SECTION_ALIASES[old] = slug
    }
  }
  return slug
}

const SECTION_SLUGS_SET = new Set(Object.values(SECTION_SLUGS))

/**
 * Same path with a former (translated) section slug replaced by the fixed one, deeper segments
 * kept (/personnalise-projets/dyntool-35/12 → /custom-projects/dyntool-35/12). null = nothing to change.
 */
export function canonicalToolPath(pathname: string): string | null {
  const m = pathname.match(/^\/([^/]+)(\/.*)?$/)
  if (!m) return null
  const to = SECTION_ALIASES[m[1]]
  return to ? `/${to}${m[2] ?? ''}` : null
}

/**
 * Tool slug from the app.interface node key, best-effort and table-free:
 *  1. kebab the key,
 *  2. strip trailing noise (-tool / -section / -leftmenu / -menu),
 *  3. strip the leading section prefix (dashed or de-dashed form),
 *  4. strip a remaining leading "tool-".
 * e.g. "melis_cms_slider_tool" (section melis-cms) → "slider";
 *      "meliscore_tool_user"  (section melis-core) → "user".
 */
/**
 * Slugs d'outils EXPLICITES (clé = forward « Module/Controller ») — prioritaires sur `toolSlug()`.
 *
 * Garantissent des URLs propres et stables `/[section]/[slug]` là où la dérivation heuristique
 * produit un slug moche : nœud de menu PARENT/wrapper porteur du forward (ex. Page Analytics →
 * `meliscms-site-tools-parent`), ou clé de nœud = melisKey brut (ex. Roles → `melis-sb-tool-userrole`).
 * Modèle de référence : l'outil Utilisateurs (`/melis-core/user`). Une entrée ici = une URL propre.
 */
export const TOOL_SLUG_OVERRIDES: Record<string, string> = {
  // ── Modules à subgit (cœur du périmètre) ──
  'MelisCore/Modules':                              'modules',
  'MelisCore/EmailsManagement':                     'emails',
  'MelisSmallBusiness/ToolUserRole':                'roles',
  'MelisCmsPageAnalytics/MelisCmsPageAnalyticsTool':'site-analytics',
  'MelisCmsProspects/ToolProspects':                'prospects',
  'MelisCalendar/Calendar':                         'calendar',
  'MelisMarketPlace/MelisMarketPlace':              'marketplace',
  'MelisCms/MiniTemplateManager':                   'mini-templates',
  'MelisCms/MiniTemplateMenuManager':               'menu-manager',
  'MelisCmsCategory2/MelisCmsCategoryList':         'category',
  // NB : périmètre volontairement limité aux modules à SUBGIT. Des outils hors-subgit ont aussi
  // des slugs moches (Tipimail dérive « meliscms », Newsletter, Sql, Cache, DocumentUpload, Cron) ;
  // ne PAS les ajouter ici sans validation — ce serait modifier le comportement d'outils hors périmètre.
}

/** Slug d'outil pour un forward, en préférant l'override explicite puis la dérivation heuristique. */
export function toolSlugForForward(forwardKey: string, nodeKey: string, section: string): string {
  return TOOL_SLUG_OVERRIDES[forwardKey] ?? toolSlug(nodeKey, section)
}

export function toolSlug(nodeKey: string, section: string): string {
  let s = kebab(nodeKey)
  // Strip trailing menu/layout noise repeatedly (e.g. "...-left-menu" → "...", "...-tool-config"
  // → "..."). `config` is the wrapper suffix on tool-config nodes (e.g. the category v2 /
  // page-analytics menu leaves are "..._tool_config").
  const NOISE = /-(tool|tools|section|leftmenu|menu|left|right|config)$/
  while (NOISE.test(s)) s = s.replace(NOISE, '')
  const dashed = section
  const flat = section.replace(/-/g, '')
  if (s.startsWith(dashed + '-')) s = s.slice(dashed.length + 1)
  else if (s.startsWith(flat + '-')) s = s.slice(flat.length + 1)
  else if (s.startsWith(flat) && s.length > flat.length) s = s.slice(flat.length).replace(/^-/, '')
  s = s.replace(/^tool-/, '')
  return s || kebab(nodeKey) || 'tool'
}

// ─── Registry ────────────────────────────────────────────────────────────────

let routeToMelisKey: Record<string, string> = {}
let melisKeyToRoute: Record<string, string> = {}
let forwardToRoute: Record<string, string> = {}
let routeToLabel: Record<string, string> = {}
const listeners = new Set<() => void>()

function load() {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (raw) {
      const d = JSON.parse(raw) as { routeToMelisKey?: Record<string, string>; melisKeyToRoute?: Record<string, string>; forwardToRoute?: Record<string, string>; routeToLabel?: Record<string, string> }
      routeToMelisKey = d.routeToMelisKey ?? {}
      melisKeyToRoute = d.melisKeyToRoute ?? {}
      forwardToRoute = d.forwardToRoute ?? {}
      routeToLabel = d.routeToLabel ?? {}
    }
  } catch { /* ignore */ }
}
load()

function persist() {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ routeToMelisKey, melisKeyToRoute, forwardToRoute, routeToLabel }))
  } catch { /* ignore */ }
}

/** Routes registered by the current menu rebuild (null = no rebuild running). */
let rebuildSeen: Set<string> | null = null
/** Routes registered OUTSIDE a menu rebuild (e.g. "My account" by the Topbar) — kept by rebuilds. */
const extraRoutes = new Set<string>()

/**
 * Rebuild the menu's part of the registry from scratch. `build` registers the tools of the
 * menu the user has NOW; afterwards every route it did not register is dropped — tools removed
 * from the user's rights since, or left in sessionStorage by a previous user of this browser
 * tab. Without this the registry only ever grew, so a stale route kept mounting a native page
 * or brick the user can no longer open (its API then answered 403 on an empty screen) instead
 * of falling through to ZonePage's "Access denied". Listeners are notified ONCE at the end, so
 * the open page is never unmounted mid-rebuild.
 */
export function rebuildMenuTools<T>(build: () => T): T {
  const before = JSON.stringify({ routeToMelisKey, melisKeyToRoute, forwardToRoute, routeToLabel })
  rebuildSeen = new Set<string>()
  let result: T
  try {
    result = build()
  } finally {
    const keep = rebuildSeen
    rebuildSeen = null
    const kept = (route: string) => keep.has(route) || extraRoutes.has(route)
    for (const r of Object.keys(routeToMelisKey)) if (!kept(r)) delete routeToMelisKey[r]
    for (const r of Object.keys(routeToLabel)) if (!kept(r)) delete routeToLabel[r]
    for (const [k, r] of Object.entries(forwardToRoute)) if (!kept(r)) delete forwardToRoute[k]
    for (const [k, r] of Object.entries(melisKeyToRoute)) if (!kept(r)) delete melisKeyToRoute[k]
    if (JSON.stringify({ routeToMelisKey, melisKeyToRoute, forwardToRoute, routeToLabel }) !== before) {
      persist()
      listeners.forEach((l) => l())
    }
  }
  return result
}

/** Register one tool's route mapping (called while building the nav tree). */
export function registerTool(e: ToolRouteEntry): void {
  if (rebuildSeen) rebuildSeen.add(e.route)
  else extraRoutes.add(e.route)
  let changed = false
  if (e.melisKey != null) {
    if (routeToMelisKey[e.route] !== e.melisKey) {
      routeToMelisKey[e.route] = e.melisKey
      changed = true
    }
  } else if (e.route in routeToMelisKey) {
    // React brick routes have no melisKey — clear any stale iframe key so ZoneFrames
    // doesn't overlay the brick with the legacy tool loaded in a previous render pass.
    delete routeToMelisKey[e.route]
    changed = true
  }
  const navKey = e.navMelisKey ?? e.melisKey
  if (navKey && melisKeyToRoute[navKey] !== e.route) {
    melisKeyToRoute[navKey] = e.route
    changed = true
  }
  if (e.label && routeToLabel[e.route] !== e.label) {
    routeToLabel[e.route] = e.label
    changed = true
  }
  if (e.forwardKey && forwardToRoute[e.forwardKey] !== e.route) {
    forwardToRoute[e.forwardKey] = e.route
    changed = true
  }
  // During a rebuild the single persist + notify happens at the end (rebuildMenuTools).
  if (changed && !rebuildSeen) {
    persist()
    listeners.forEach((l) => l())
  }
}

/** Drop the whole registry (in-memory + persisted). Used when the user's rights change so stale
 *  tool→route mappings (tools the user no longer has) don't keep routing after a menu refresh. */
export function clearTools(): void {
  routeToMelisKey = {}
  melisKeyToRoute = {}
  forwardToRoute = {}
  routeToLabel = {}
  extraRoutes.clear()
  try { sessionStorage.removeItem(STORAGE_KEY) } catch { /* ignore */ }
  listeners.forEach((l) => l())
}

/** Resolve the melisKey for a /[section]/[tool] route (its first two segments). */
export function melisKeyForRoute(pathname: string): string | null {
  const base = '/' + pathname.split('/').filter(Boolean).slice(0, 2).join('/')
  return routeToMelisKey[base] ?? null
}

/** Nom TRADUIT (menu) d'un outil pour sa route /[section]/[tool], si le menu l'a déjà enregistré. */
export function labelForRoute(route: string): string | null {
  return routeToLabel[toolBaseRoute(route)] ?? null
}

/**
 * Route for a tool's melisKey (menu node key) — l'inverse de `melisKeyForRoute`, et valable AUSSI
 * pour les outils React (briques/natifs), dont le melisKey n'est volontairement pas dans
 * `routeToMelisKey`. Utilisé par le pont `__melisOpenTool` quand l'appelant (un outil legacy en
 * iframe) ne connaît que la clé Melis de la cible.
 */
export function routeForMelisKey(melisKey: string): string | null {
  return melisKeyToRoute[melisKey] ?? null
}

/** Route for a Melis `Module/Controller` forward key, if a tool maps to it. */
export function routeForForward(forwardKey: string): string | null {
  return forwardToRoute[forwardKey] ?? null
}

/** Has the registry been populated yet? (false on a cold load before the menu/registry loads). */
export function hasToolRoutes(): boolean {
  return Object.keys(forwardToRoute).length > 0
}

// ─── Recursion (sub-tab URL reflection) ──────────────────────────────────────

/** The /[section]/[tool] base of a (possibly deep) tool pathname. */
export function toolBaseRoute(pathname: string): string {
  return '/' + pathname.split('/').filter(Boolean).slice(0, 2).join('/')
}

/**
 * Parse a legacy tab data-id. Melis edit tabs use "<entityId>_id_<targetMelisKey>"
 * (e.g. "5_id_MelisCmsSlider_page"). Returns null for ids that don't follow it.
 */
export function parseToolTabId(dataId: string): { id: string; target: string } | null {
  const m = dataId.match(/^(.+?)_id_(.+)$/)
  return m ? { id: m[1], target: m[2] } : null
}

/** Sub-entity name from a target melisKey — its last meaningful segment (e.g. …slide_page → slide). */
export function subtoolName(target: string): string {
  const s = kebab(target).replace(/-(page|tool|edit|form|view|list|content|new|modal)$/g, '')
  const segs = s.split('-').filter(Boolean)
  return segs[segs.length - 1] || s || 'item'
}

export function subscribeToolRoutes(fn: () => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

/** Re-render a component when the tool-routes registry changes (e.g. after the menu loads).
 *  Returns a version number that increments on each change — usable as an effect dependency. */
export function useToolRoutesVersion(): number {
  const [version, force] = useReducer((x: number) => x + 1, 0)
  useEffect(() => subscribeToolRoutes(force), [])
  return version
}
