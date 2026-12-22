import { Suspense, useEffect, useRef, useState } from 'react'
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { Bell, CreditCard, Home, LogOut, MonitorSmartphone, Moon, Newspaper, ShieldCheck, Sparkles, Sun, User as UserIcon, ArrowLeftRight } from 'lucide-react'
import LogoMark from './LogoMark'
import { useApp } from '../lib/store'
import { Btn, Modal, focusRingCls, iconBtnCls, useConfirm } from './ui'
import { APP_VERSION, formatAppVersion } from '../lib/version'
import { RouteSkeleton, type SkeletonVariant } from './LogoLoader'

// ---- Route chunk loaders + prefetch -------------------------------------
// Single source for the lazy page imports: App.tsx builds its lazy()
// components from these, and prefetching warms the exact same chunks.
// Dynamic imports only — nothing here pulls a page into the main bundle.
export const routeLoaders = {
  home: () => import('../pages/Home'),
  services: () => import('../pages/Services'),
  transactionsNews: () => import('../pages/TransactionsNews'),
  profile: () => import('../pages/Profile'),
  extras: () => import('../pages/Extras'),
  legal: () => import('../pages/Legal'),
  lockScreen: () => import('../pages/LockScreen'),
  adminShell: () => import('./AdminShell'),
  admin: () => import('../pages/Admin'),
  market: () => import('../pages/Market'),
}
export type RouteChunk = keyof typeof routeLoaders

const PATH_CHUNKS: Record<string, RouteChunk> = {
  '/': 'home',
  '/transactions': 'transactionsNews', '/news': 'transactionsNews', '/notifications': 'transactionsNews',
  '/cards': 'extras', '/earn': 'extras', '/staking': 'extras', '/swap': 'extras', '/payment': 'extras',
  '/profile': 'profile',
  '/add': 'services', '/cashout': 'services', '/send': 'services', '/receive': 'services',
  '/admin': 'admin',
  '/terms': 'legal', '/privacy': 'legal',
  '/crypto': 'market',
}

/** Respect data-saver / very slow links: prefetch is a luxury, never a tax. */
export function canPrefetch(): boolean {
  try {
    const c = (navigator as any).connection
    if (!c) return true
    if (c.saveData) return false
    if (typeof c.effectiveType === 'string' && c.effectiveType.includes('2g')) return false
    return true
  } catch { return true }
}

const prefetched = new Set<RouteChunk>()
export function prefetchChunk(name: RouteChunk): void {
  if (prefetched.has(name) || !canPrefetch()) return
  prefetched.add(name)
  // A failed prefetch is silent and retryable: the real navigation (or a
  // later hover) loads it through lazy() with its own retry.
  routeLoaders[name]().catch(() => { prefetched.delete(name) })
}
export function prefetchRoute(path: string): void {
  const name = PATH_CHUNKS[path]
  if (name) prefetchChunk(name)
}
/** Run `fn` when the browser is idle (after first paint); returns a cancel. */
export function onIdle(fn: () => void): () => void {
  const ric = (window as any).requestIdleCallback as ((cb: () => void, opts?: { timeout: number }) => number) | undefined
  if (ric) {
    const id = ric(fn, { timeout: 3000 })
    return () => (window as any).cancelIdleCallback?.(id)
  }
  const id = window.setTimeout(fn, 1200)
  return () => window.clearTimeout(id)
}

/** Which skeleton shape a route shows while its chunk loads. */
const SKELETON_BY_PATH: Record<string, SkeletonVariant> = {
  '/transactions': 'list', '/news': 'list', '/notifications': 'list', '/crypto': 'list', '/cards': 'list',
  '/add': 'form', '/cashout': 'form', '/send': 'form', '/receive': 'form', '/payment': 'form',
  '/swap': 'form', '/staking': 'form', '/earn': 'form',
  '/profile': 'detail',
}

const NAV = [
  { to: '/', key: 'nav_home', icon: Home, end: true },
  { to: '/transactions', key: 'nav_transactions', icon: ArrowLeftRight },
  { to: '/cards', key: 'nav_cards', icon: CreditCard },
  { to: '/news', key: 'nav_news', icon: Newspaper },
  { to: '/profile', key: 'nav_profile', icon: UserIcon },
]
export function Logo({ size = 34 }: { size?: number }) {
  return (
    <div className="flex items-center gap-2.5">
      <span className="shrink-0 inline-flex"><LogoMark size={size} /></span>
      <span className="font-extrabold text-lg tracking-tight text-slate-900 dark:text-white">Nova<span className="text-violet-600 dark:text-violet-400">Wallet</span></span>
    </div>
  )
}
export default function Layout() {
  const { user, db, themePref, toggleTheme, t, lockNow } = useApp()
  const themeIcon = themePref === 'system' ? <MonitorSmartphone size={18} /> : themePref === 'light' ? <Sun size={18} /> : <Moon size={18} />
  const themeLabel = themePref === 'system' ? t('theme_system') : themePref === 'light' ? t('light_mode') : t('dark_mode')
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const confirm = useConfirm()
  const askLogout = () => confirm.confirm({ title: 'Log out?', body: 'Your login stays saved on this device — unlock again any time with your PIN, fingerprint or password.', confirmLabel: 'Log out', onConfirm: () => { lockNow() } })
  const unread = db.notifications.filter(n => n.userId === user?.id && !n.read).length
  // Service-worker update prompt: when a new SW takes control (deploy),
  // offer a reload instead of silently running the stale bundle. The
  // first-ever install also fires controllerchange — that one is ignored
  // because there was no previous controller.
  const [updateReady, setUpdateReady] = useState(false)
  // Database-backed version check (owner spec): settings.latestAppVersion
  // comes from D1 on every state pull; a client behind it is running an
  // old bundle. Combined with the SW signal below, either one opens the
  // update modal. "Later" snoozes 10 minutes; after that, navigating to
  // another page shows it again until the user reloads.
  const latestVersion = db.settings.latestAppVersion ?? 0
  const behindDb = latestVersion > APP_VERSION
  const [updateSnoozedUntil, setUpdateSnoozedUntil] = useState(0)
  const [updateDismissedPath, setUpdateDismissedPath] = useState<string | null>(null)
  const updateAvailable = updateReady || behindDb
  const showUpdateModal = updateAvailable && Date.now() >= updateSnoozedUntil && updateDismissedPath !== pathname
  const reloadForUpdate = async () => {
    try {
      const reg = await navigator.serviceWorker?.getRegistration()
      await reg?.update().catch(() => {})
      if (reg?.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' })
      const keys = await caches.keys()
      await Promise.all(keys.map(k => caches.delete(k)))
    } catch { /* reload anyway */ }
    window.location.reload()
  }
  const hadController = useRef(typeof navigator !== 'undefined' && 'serviceWorker' in navigator ? !!navigator.serviceWorker.controller : false)
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return
    const onController = () => { if (hadController.current) setUpdateReady(true); hadController.current = true }
    const onMessage = (e: MessageEvent) => { if (e.data?.type === 'SW_UPDATED' && hadController.current) setUpdateReady(true) }
    navigator.serviceWorker.addEventListener('controllerchange', onController)
    navigator.serviceWorker.addEventListener('message', onMessage)
    // Ask the browser to check for a newer SW now and hourly while open.
    const check = () => { navigator.serviceWorker.getRegistration().then(r => r?.update()).catch(() => {}) }
    check()
    const iv = setInterval(check, 60 * 60 * 1000)
    return () => { navigator.serviceWorker.removeEventListener('controllerchange', onController); navigator.serviceWorker.removeEventListener('message', onMessage); clearInterval(iv) }
  }, [])
  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      {/* Desktop sidebar */}
      <aside className="hidden lg:flex fixed inset-y-0 left-0 w-64 flex-col bg-white dark:bg-slate-900 border-r border-slate-200/70 dark:border-slate-800 p-5 z-40" style={{ paddingTop: 'calc(1.25rem + env(safe-area-inset-top))', paddingBottom: 'calc(1.25rem + env(safe-area-inset-bottom))', paddingLeft: 'calc(1.25rem + env(safe-area-inset-left))' }}>
        <Logo />
        <nav className="mt-8 space-y-1.5 flex-1">
          {NAV.map(n => (
            <NavLink key={n.to} to={n.to} end={n.end} onMouseEnter={() => prefetchRoute(n.to)} onTouchStart={() => prefetchRoute(n.to)} className={({ isActive }) => `flex min-h-11 items-center gap-3 rounded-2xl px-4 py-3 text-sm font-semibold transition ${focusRingCls} ${isActive ? 'bg-violet-600 text-white shadow-lg shadow-violet-600/25' : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'}`}>
              <n.icon size={19} /> {t(n.key)}
            </NavLink>
          ))}
          {user?.role === 'admin' && (
            <NavLink to="/admin" onMouseEnter={() => { prefetchChunk('admin'); prefetchChunk('adminShell') }} onTouchStart={() => { prefetchChunk('admin'); prefetchChunk('adminShell') }} className={`flex min-h-11 items-center gap-3 rounded-2xl px-4 py-3 text-sm font-semibold text-amber-700 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-500/10 ${focusRingCls}`}>
              <ShieldCheck size={19} /> {t('admin_panel')}
            </NavLink>
          )}
        </nav>
        <button onClick={toggleTheme} title={themeLabel} aria-label={themeLabel} className={`flex min-h-11 items-center gap-3 rounded-2xl px-4 py-3 text-sm font-semibold bg-slate-100 dark:bg-slate-800 ${focusRingCls}`}>
          {themeIcon} {themeLabel}
        </button>
        <button onClick={askLogout} className={`mt-2 flex min-h-11 items-center gap-3 rounded-2xl px-4 py-3 text-sm font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-500/10 transition ${focusRingCls}`}>
          <LogOut size={18} /> {t('logout')}
        </button>
      </aside>

      <div className="lg:pl-64">
        <header className="sticky top-0 z-30 backdrop-blur-xl bg-white/80 dark:bg-slate-950/80 border-b border-slate-200/60 dark:border-slate-800/60" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
          <div className="nw-shell nw-header-inner h-16 md:h-[4.5rem] flex items-center justify-between">
            <div className="lg:hidden"><Logo size={30} /></div>
            <div className="hidden lg:block text-sm text-slate-500 dark:text-slate-400">{t('welcome_back')}, <span className="font-bold text-slate-800 dark:text-slate-100">{user?.name.split(' ')[0]}</span></div>
            <div className="flex items-center gap-2">
              <button onClick={toggleTheme} title={themeLabel} aria-label={themeLabel} className={`lg:hidden ${iconBtnCls} bg-slate-100 dark:bg-slate-800`}>{themeIcon}</button>
              <button onClick={() => navigate('/notifications')} onMouseEnter={() => prefetchRoute('/notifications')} onTouchStart={() => prefetchRoute('/notifications')} aria-label={unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'} className={`relative ${iconBtnCls} bg-slate-100 dark:bg-slate-800`}>
                <Bell size={18} />
                {unread > 0 && <span aria-hidden="true" className="absolute -top-0.5 -right-0.5 min-w-5 h-5 px-1 rounded-full bg-rose-600 text-white text-[11px] font-bold flex items-center justify-center">{unread}</span>}
              </button>
              <button onClick={askLogout} title={t('logout')} aria-label={t('logout')} className={`${iconBtnCls} bg-rose-50 dark:bg-rose-500/10 text-rose-600 dark:text-rose-400`}>
                <LogOut size={18} />
              </button>
            </div>
          </div>
        </header>

        <main className="nw-shell nw-main pt-5 md:pt-6 lg:pt-8 pb-[calc(7rem+env(safe-area-inset-bottom))] lg:pb-10">
          <Modal open={showUpdateModal} onClose={() => { setUpdateSnoozedUntil(Date.now() + 10 * 60 * 1000); setUpdateDismissedPath(pathname) }} title={t('update_title')}>
            <div className="rounded-3xl bg-gradient-to-br from-violet-700 via-purple-700 to-indigo-800 text-white p-6 text-center relative overflow-hidden">
              <div className="absolute -right-8 -top-8 w-32 h-32 rounded-full bg-cyan-400/20 blur-2xl" aria-hidden />
              <div className="absolute -left-6 -bottom-10 w-28 h-28 rounded-full bg-fuchsia-500/20 blur-2xl" aria-hidden />
              <div className="relative flex flex-col items-center">
                <span className="w-16 h-16 rounded-full bg-white/15 ring-4 ring-white/20 flex items-center justify-center"><LogoMark size={38} /></span>
                <p className="mt-3 font-extrabold text-lg flex items-center gap-1.5"><Sparkles size={18} aria-hidden /> {t('update_title')}</p>
                <p className="text-sm text-white/85 mt-1">{t('update_body')}</p>
                {behindDb && <p className="text-xs font-bold text-white/70 mt-2">Version {formatAppVersion(latestVersion)}</p>}
              </div>
            </div>
            <Btn className="w-full py-3.5 mt-4" onClick={() => void reloadForUpdate()}>{t('update_reload')}</Btn>
            <Btn variant="ghost" className="w-full py-3 mt-1" onClick={() => { setUpdateSnoozedUntil(Date.now() + 10 * 60 * 1000); setUpdateDismissedPath(pathname) }}>{t('update_later')}</Btn>
          </Modal>
          {db.settings.maintenance && user?.role !== 'admin' && (
            <div className="mb-4 rounded-2xl bg-amber-100 dark:bg-amber-500/15 text-amber-800 dark:text-amber-300 px-4 py-3 text-sm font-semibold">⚠️ {t('maintenance_on')}</div>
          )}
          <Suspense fallback={<RouteSkeleton variant={SKELETON_BY_PATH[pathname] ?? 'home'} />}>
            <Outlet />
          </Suspense>
        </main>
      </div>

      {confirm.el}

      {/* Mobile bottom nav */}
      <nav className="nw-bottomnav lg:hidden fixed bottom-0 inset-x-0 z-40 bg-white/92 dark:bg-slate-900/92 backdrop-blur-xl border-t border-slate-200 dark:border-slate-800 pb-[env(safe-area-inset-bottom)] md:inset-x-auto md:left-1/2 md:-translate-x-1/2 md:w-[min(36rem,calc(100%-3rem))] md:bottom-[max(1rem,env(safe-area-inset-bottom))] md:pb-0 md:rounded-full md:border md:shadow-xl md:shadow-slate-900/10">
        <div className="nw-safe-x-only flex md:px-2">
          {NAV.map(n => (
            <NavLink key={n.to} to={n.to} end={n.end} onMouseEnter={() => prefetchRoute(n.to)} onTouchStart={() => prefetchRoute(n.to)} className={({ isActive }) => `flex-1 min-w-0 min-h-11 md:min-h-12 flex flex-col items-center justify-center gap-0.5 px-1 py-2.5 text-[11px] md:text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-violet-500 ${isActive ? 'text-violet-600 dark:text-violet-400' : 'text-slate-500 dark:text-slate-400'}`}>
              <n.icon size={22} /> <span className="max-w-full truncate">{t(n.key)}</span>
            </NavLink>
          ))}
        </div>
      </nav>
    </div>
  )
}
