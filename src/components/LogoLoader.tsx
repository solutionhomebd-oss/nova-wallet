import { useId, type ReactNode } from 'react'

// The NovaWallet "N" as a loading indicator: the logo's 24 pulse bars
// sway side to side in a travelling horizontal wave (each bar shifts with
// a staggered delay — see .nw-wave-bar in index.css). Bar geometry matches
// LogoMark exactly, so the loader IS the logo, animated. Gradient ids are
// unique per instance (useId) — the same rule LogoMark follows.
const BARS: [number, number, number][] = [
  [10.0, 10.2, 79.4], [13.5, 10.4, 79.2], [16.8, 10.2, 79.4], [20.3, 10.4, 79.2], [23.8, 10.2, 79.4], [27.1, 10.4, 79.2],
  [30.7, 10.4, 33.2], [34.2, 12.5, 35.5], [37.5, 16.8, 35.5], [40.4, 20.7, 35.4], [43.0, 24.0, 36.2], [46.3, 27.7, 36.6],
  [49.4, 31.8, 36.8], [52.9, 36.3, 36.9], [56.6, 41.0, 36.9], [60.2, 45.3, 36.7], [63.7, 50.4, 36.3], [67.0, 54.7, 34.9],
  [70.5, 10.2, 79.4], [73.8, 10.2, 79.4], [77.3, 10.2, 79.4], [80.9, 10.2, 79.4], [84.4, 10.2, 79.4], [87.7, 10.2, 79.4],
]

export default function LogoLoader({ size = 60 }: { size?: number }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  const grad = `nw-load-${uid}`
  return (
    <svg width={size} height={size} viewBox="0 0 100 100" role="img" aria-label="Loading" style={{ filter: 'drop-shadow(0 7px 20px rgba(139,92,246,0.5))' }}>
      <defs>
        <linearGradient id={grad} gradientUnits="userSpaceOnUse" x1="8" y1="0" x2="92" y2="0">
          <stop offset="0%" stopColor="#9b30ff" />
          <stop offset="45%" stopColor="#7a5cff" />
          <stop offset="62%" stopColor="#5f74fc" />
          <stop offset="100%" stopColor="#1ed2f8" />
        </linearGradient>
      </defs>
      <g fill={`url(#${grad})`}>
        {BARS.map(([x, y, h], i) => (
          <rect key={i} x={x} y={y} width={2.2} height={h} rx={1.1} className="nw-wave-bar" style={{ animationDelay: `${i * 55}ms` }} />
        ))}
      </g>
    </svg>
  )
}

/** Centred page/section loader: the wave logo plus an optional caption. */
export function PageLoader({ label, compact = false }: { label?: string; compact?: boolean }) {
  return (
    <div className={`flex flex-col items-center justify-center gap-3 ${compact ? 'py-6' : 'py-16'}`}>
      <LogoLoader size={compact ? 44 : 60} />
      {label && <p className="text-sm font-semibold text-slate-500 dark:text-slate-400">{label}</p>}
    </div>
  )
}

/** Full-screen logo loader for the lock screen (owner order: no skeleton
 * on this page) — wave logo inside a spinning violet ring, brand name
 * below, on the lock screen's own backdrop so the handoff doesn't jump. */
export function LockLoader() {
  return (
    <div className="fixed inset-0 z-[100] h-dvh flex flex-col items-center justify-center gap-5 bg-slate-100 dark:bg-slate-950" role="status" aria-busy="true" aria-label="Loading">
      <div className="relative flex items-center justify-center">
        <span aria-hidden="true" className="absolute w-32 h-32 rounded-full border-[3px] border-violet-500/20 border-t-violet-500 border-r-cyan-400 animate-spin" />
        <span aria-hidden="true" className="absolute w-32 h-32 rounded-full bg-violet-500/15 blur-2xl animate-pulse" />
        <span className="relative animate-pulse"><LogoLoader size={72} /></span>
      </div>
      <p className="text-lg font-extrabold tracking-tight text-slate-900 dark:text-white">Nova<span className="text-violet-500">Wallet</span></p>
    </div>
  )
}

/** Shimmer skeleton for lazy app routes: header bar + balance card +
 * action row + content cards + bottom nav, matching Layout's shape so the
 * page doesn't jump when the chunk lands. Inside Layout (header/nav
 * already on screen) pass chrome={false} for content blocks only. */
export function AppSkeleton({ chrome = true }: { chrome?: boolean }) {
  const content = (
    <div className={chrome ? "nw-shell nw-main pt-5 md:pt-6 lg:pt-8 pb-[calc(7rem+env(safe-area-inset-bottom))] lg:pb-10" : "w-full"} aria-busy="true" aria-label="Loading">
      <div className="skeleton h-40 rounded-3xl" />
      <div className="mt-5 grid grid-cols-4 gap-3 md:gap-4 md:max-w-xl md:mx-auto">
        {[0, 1, 2, 3].map(i => (
          <div key={i} className="flex flex-col items-center gap-2">
            <div className="skeleton h-14 w-14 md:h-16 md:w-16 rounded-2xl" />
            <div className="skeleton h-3 w-12 rounded-full" />
          </div>
        ))}
      </div>
      <div className="skeleton mt-6 h-24 rounded-3xl" />
      <div className="skeleton mt-4 h-24 rounded-3xl" />
      <div className="skeleton mt-4 h-16 rounded-3xl" />
    </div>
  )
  if (!chrome) return content
  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950">
      <header className="sticky top-0 z-30 backdrop-blur-xl bg-white/80 dark:bg-slate-950/80 border-b border-slate-200/60 dark:border-slate-800/60">
        <div className="nw-shell nw-header-inner h-16 md:h-[4.5rem] flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="skeleton h-8 w-8 rounded-xl" />
            <div className="skeleton h-4 w-28 rounded-full" />
          </div>
          <div className="flex items-center gap-2">
            <div className="skeleton h-11 w-11 rounded-full" />
            <div className="skeleton h-11 w-11 rounded-full" />
          </div>
        </div>
      </header>
      {content}
      <nav className="lg:hidden fixed bottom-0 inset-x-0 z-40 bg-white/92 dark:bg-slate-900/92 backdrop-blur-xl border-t border-slate-200 dark:border-slate-800 pb-[env(safe-area-inset-bottom)] md:inset-x-auto md:left-1/2 md:-translate-x-1/2 md:w-[min(36rem,calc(100%-3rem))] md:bottom-[max(1rem,env(safe-area-inset-bottom))] md:pb-0 md:rounded-full md:border md:shadow-xl" aria-hidden="true">
        <div className="flex px-2">
          {[0, 1, 2, 3, 4].map(i => (
            <div key={i} className="flex-1 flex flex-col items-center gap-1.5 py-2.5">
              <div className="skeleton h-6 w-6 rounded-lg" />
              <div className="skeleton h-2.5 w-10 rounded-full" />
            </div>
          ))}
        </div>
      </nav>
    </div>
  )
}

/* ---------- Per-route skeleton variants (C19) ----------
 * Content-only shapes (no header/nav chrome) matching each page type,
 * so lazy-route fallbacks don't jump when the chunk lands. Layout maps
 * pathname -> variant; App/pages may also import these directly.
 * All are aria-busy status regions with decorative blocks hidden. */

const Skel = ({ className }: { className: string }) => <div aria-hidden="true" className={`skeleton ${className}`} />
const SkelWrap = ({ children }: { children: ReactNode }) => (
  <div className="w-full" role="status" aria-busy="true" aria-label="Loading">{children}</div>
)

/** Home/dashboard shape: balance card + action row + content cards. */
export function HomeSkeleton() {
  return (
    <SkelWrap>
      <Skel className="h-40 rounded-3xl" />
      <div className="mt-5 grid grid-cols-4 gap-3 md:gap-4 md:max-w-xl md:mx-auto">
        {[0, 1, 2, 3].map(i => (
          <div key={i} className="flex flex-col items-center gap-2">
            <Skel className="h-14 w-14 rounded-2xl" />
            <Skel className="h-3 w-12 rounded-full" />
          </div>
        ))}
      </div>
      <Skel className="mt-6 h-24 rounded-3xl" />
      <Skel className="mt-4 h-24 rounded-3xl" />
      <Skel className="mt-4 h-16 rounded-3xl" />
    </SkelWrap>
  )
}

/** List shape (transactions/news/notifications/crypto/cards):
 *  title + search/filter bar + avatar rows with a trailing amount. */
export function ListSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <SkelWrap>
      <Skel className="h-8 w-44 max-w-full rounded-xl" />
      <Skel className="mt-4 h-11 rounded-2xl" />
      <div className="mt-5 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {Array.from({ length: rows }).map((_, i) => (
          <div key={i} className="flex items-center gap-3 rounded-3xl border border-slate-200/70 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
            <Skel className="h-11 w-11 shrink-0 rounded-full" />
            <div className="flex-1 min-w-0 space-y-2">
              <Skel className="h-4 w-36 max-w-full rounded-md" />
              <Skel className="h-3 w-24 max-w-full rounded-md" />
            </div>
            <div className="space-y-2">
              <Skel className="ml-auto h-4 w-16 rounded-md" />
              <Skel className="ml-auto h-3 w-12 rounded-full" />
            </div>
          </div>
        ))}
      </div>
    </SkelWrap>
  )
}

/** Form shape (add/cashout/send/receive/payment/swap/staking/earn):
 *  title + amount card + labelled fields + primary button. */
export function FormSkeleton({ fields = 3 }: { fields?: number }) {
  return (
    <div className="nw-form-col" role="status" aria-busy="true" aria-label="Loading">
      <Skel className="h-8 w-40 max-w-full rounded-xl" />
      <Skel className="mt-2 h-4 w-64 max-w-full rounded-md" />
      <Skel className="mt-5 h-32 rounded-3xl" />
      <div className="mt-5 space-y-4">
        {Array.from({ length: fields }).map((_, i) => (
          <div key={i} className="space-y-1.5">
            <Skel className="h-3 w-24 rounded-md" />
            <Skel className="h-12 rounded-2xl" />
          </div>
        ))}
      </div>
      <Skel className="mt-6 h-12 rounded-2xl" />
    </div>
  )
}

/** Detail shape (profile/detail pages): hero card + stat grid + rows. */
export function DetailSkeleton() {
  return (
    <SkelWrap>
      <div className="rounded-3xl border border-slate-200/70 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
        <div className="flex items-center gap-4">
          <Skel className="h-16 w-16 shrink-0 rounded-full" />
          <div className="flex-1 min-w-0 space-y-2">
            <Skel className="h-5 w-40 max-w-full rounded-md" />
            <Skel className="h-4 w-56 max-w-full rounded-md" />
            <Skel className="h-5 w-20 rounded-full" />
          </div>
        </div>
      </div>
      <div className="mt-4 grid grid-cols-3 gap-3">
        {[0, 1, 2].map(i => <Skel key={i} className="h-20 rounded-3xl" />)}
      </div>
      <div className="mt-4 grid gap-3 md:grid-cols-2">
        {[0, 1, 2, 3].map(i => <Skel key={i} className="h-14 rounded-2xl" />)}
      </div>
    </SkelWrap>
  )
}

export type SkeletonVariant = 'home' | 'list' | 'form' | 'detail'

/** Pick a skeleton by variant name (Layout's route fallback uses this). */
export function RouteSkeleton({ variant = 'home' }: { variant?: SkeletonVariant }) {
  switch (variant) {
    case 'list': return <ListSkeleton />
    case 'form': return <FormSkeleton />
    case 'detail': return <DetailSkeleton />
    default: return <HomeSkeleton />
  }
}
