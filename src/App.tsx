import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation, useNavigate, useNavigationType } from 'react-router-dom'
import { useEffect, useRef } from 'react'
import { lazy, Suspense, type ComponentType, type LazyExoticComponent } from 'react'
import { AppProvider, useApp } from './lib/store'
import InstallBanner from './components/InstallBanner'
import PushPrompt from './components/PushPrompt'
import Layout, { canPrefetch, onIdle, prefetchChunk, routeLoaders } from './components/Layout'
import { AppSkeleton, LockLoader, PageLoader } from './components/LogoLoader'
import { Toasts } from './components/ui'
import { prefetchFirebase } from './lib/firebase'
import Auth from './pages/Auth'
// Page-level code splitting: each page module loads on first visit, so the
// first paint only carries the landing/auth shell (Admin and Market were
// already split). Named exports are adapted to lazy() default components.
const lazyNamed = <T extends Record<string, any>>(load: () => Promise<T>, name: keyof T): LazyExoticComponent<ComponentType<any>> =>
  // Retry a failed chunk load once after a short pause — on a slow/flaky
  // connection a single dropped request must not white-screen the app.
  lazy(() => load()
    .then(m => ({ default: m[name] as ComponentType<any> }))
    .catch(() => new Promise<{ default: ComponentType<any> }>((resolve, reject) => {
      setTimeout(() => load().then(m => resolve({ default: m[name] as ComponentType<any> })).catch(reject), 1200)
    })))
const Home = lazyNamed(routeLoaders.home, 'default')
const AddMoney = lazyNamed(routeLoaders.services, 'AddMoney')
const CashOut = lazyNamed(routeLoaders.services, 'CashOut')
const ReceiveMoney = lazyNamed(routeLoaders.services, 'ReceiveMoney')
const SendMoney = lazyNamed(routeLoaders.services, 'SendMoney')
const LoanPage = lazyNamed(() => import('./pages/ReferralLoan'), 'LoanPage')
const Referral = lazyNamed(() => import('./pages/ReferralLoan'), 'Referral')
const LevelPage = lazyNamed(() => import('./pages/ReferralLoan'), 'LevelPage')
const DirectWithdraw = lazyNamed(routeLoaders.extras, 'DirectWithdraw')
const CardsPage = lazyNamed(routeLoaders.extras, 'CardsPage')
const SupportListPage = lazyNamed(() => import('./pages/SupportPages'), 'SupportListPage')
const SupportChatPage = lazyNamed(() => import('./pages/SupportPages'), 'SupportChatPage')
const AdminSupportChatPage = lazyNamed(() => import('./pages/SupportPages'), 'AdminSupportChatPage')
const AdminUserPage = lazyNamed(routeLoaders.admin, 'AdminUserPage')
const EarnPage = lazyNamed(routeLoaders.extras, 'EarnPage')
const StakingPage = lazyNamed(routeLoaders.extras, 'StakingPage')
const InstallPage = lazyNamed(routeLoaders.extras, 'InstallPage')
const SwapPage = lazyNamed(routeLoaders.extras, 'SwapPage')
const AdsPage = lazyNamed(() => import('./pages/EarnPages'), 'AdsPage')
const CheckinPage = lazyNamed(() => import('./pages/EarnPages'), 'CheckinPage')
const SpinPage = lazyNamed(() => import('./pages/EarnPages'), 'SpinPage')
const TasksPage = lazyNamed(() => import('./pages/EarnPages'), 'TasksPage')
const QuizPage = lazyNamed(() => import('./pages/EarnPages'), 'QuizPage')
const ScratchPage = lazyNamed(() => import('./pages/EarnPages'), 'ScratchPage')
const NewsDetail = lazyNamed(routeLoaders.transactionsNews, 'NewsDetail')
const NewsList = lazyNamed(routeLoaders.transactionsNews, 'NewsList')
const Notifications = lazyNamed(routeLoaders.transactionsNews, 'Notifications')
const Transactions = lazyNamed(routeLoaders.transactionsNews, 'Transactions')
const Profile = lazyNamed(routeLoaders.profile, 'default')
const Market = lazy(routeLoaders.market)
const Admin = lazy(routeLoaders.admin)
const AdminShell = lazy(routeLoaders.adminShell)
const LockScreen = lazy(routeLoaders.lockScreen)
const TermsPage = lazyNamed(routeLoaders.legal, 'TermsPage')
const PublicLandingPage = lazyNamed(() => import('./pages/PublicPages'), 'PublicLandingPage')
const BlogIndexPage = lazyNamed(() => import('./pages/PublicPages'), 'BlogIndexPage')
const BlogPostPage = lazyNamed(() => import('./pages/PublicPages'), 'BlogPostPage')
const PrivacyPage = lazyNamed(routeLoaders.legal, 'PrivacyPage')

/** Localized Suspense fallback (App itself sits outside AppProvider,
    so the label is read here, inside the provider). */
function LocalizedLoader({ labelKey = 'loading' }: { labelKey?: string }) {
  const { t } = useApp()
  return <PageLoader label={t(labelKey)} />
}

/** Keep <html lang> in sync with the chosen UI language (screen readers,
    hyphenation, font selection for non-Latin scripts). */
function LangSync() {
  const { lang } = useApp()
  useEffect(() => { document.documentElement.lang = lang || 'en' }, [lang])
  return null
}

/** When the device is locked, cover the whole app with the unlock screen. After a
    successful UNLOCK the app always opens on Home — never back on the page that
    happened to be open when it locked (e.g. Profile after tapping Log out). */
function LockGate() {
  const { locked, user } = useApp()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const wasLocked = useRef(false)
  useEffect(() => {
    if (locked) { wasLocked.current = true; return }
    if (wasLocked.current && user) {
      wasLocked.current = false
      // Public pages (Terms / Privacy) stay where they are after an unlock —
      // only app pages reset to Home.
      if (!['/terms', '/privacy', '/earn-usdt', '/usdt-staking', '/crypto-card', '/blog'].includes(pathname) && !pathname.startsWith('/blog/')) {
        navigate(user.role === 'admin' ? '/admin' : '/', { replace: true })
      }
    }
  }, [locked, user, navigate, pathname])
  return locked && user ? <Suspense fallback={<LockLoader />}><LockScreen /></Suspense> : null
}

/** OS-level notifications: ask permission once the user is signed in, and mirror
    NEW in-app notifications to the system tray while the app sits in the
    background. Clicking one focuses the app and opens the exact section. */
const SYS_ROUTES: Record<string, string> = {
  loan: '/loan', support: '/profile', transaction: '/transactions', deposit: '/transactions',
  withdraw: '/transactions', receive: '/transactions', referral: '/referral', security: '/profile',
  kyc: '/profile', upgrade: '/profile', earn: '/earn', trade: '/transactions', info: '/',
}
function SystemNotifier() {
  const { user, db } = useApp()
  const navigate = useNavigate()
  const known = useRef<Set<string> | null>(null)
  const lastUser = useRef<string | null>(null)
  // 1) Permission is asked by PushPrompt from a real tap — a load-time
  // requestPermission() here was silently ignored by Chrome, so the dialog
  // never appeared and no device ever subscribed.
  // 2) Mirror new notifications to the OS while the tab is in the background.
  useEffect(() => {
    if (!user) { known.current = null; lastUser.current = null; return }
    if (lastUser.current !== user.id) { lastUser.current = user.id; known.current = null }
    const mine = db.notifications.filter(n => n.userId === user.id)
    if (known.current === null) { known.current = new Set(mine.map(n => n.id)); return }
    const fresh = mine.filter(n => !known.current!.has(n.id) && !n.read)
    fresh.forEach(n => known.current!.add(n.id))
    if (!fresh.length) return
    try {
      if (!('Notification' in window) || Notification.permission !== 'granted' || !document.hidden) return
    } catch { return }
    const base = import.meta.env.BASE_URL.replace(/\/$/, '')
    fresh.slice(0, 3).forEach(n => {
      const rel = n.link ?? SYS_ROUTES[n.kind] ?? '/'
      const url = window.location.origin + base + rel
      const opts: NotificationOptions = { body: n.body, tag: n.id, icon: base + '/icons/icon-192.png', data: { url } }
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.ready.then(reg => reg.showNotification(n.title, opts)).catch(() => { try { new Notification(n.title, opts) } catch { /* ignore */ } })
      } else {
        try { const sn = new Notification(n.title, opts); sn.onclick = () => { window.focus(); navigate(rel) } } catch { /* ignore */ }
      }
    })
  }, [user, db.notifications, navigate])
  return null
}

/** New navigation (PUSH) opens at the top; browser Back/Forward (POP) restores the previous scroll spot. */
function ScrollManager() {
  const { key } = useLocation()
  const navType = useNavigationType()
  const positions = useRef<Record<string, number>>({})
  useEffect(() => { if ('scrollRestoration' in history) history.scrollRestoration = 'manual' }, [])
  useEffect(() => {
    const save = () => { positions.current[key] = window.scrollY }
    window.addEventListener('scroll', save, { passive: true })
    return () => window.removeEventListener('scroll', save)
  }, [key])
  useEffect(() => {
    // behavior:'instant' — global CSS scroll-behavior:smooth would otherwise
    // animate this, making a newly opened page visibly scroll up to the top.
    if (navType === 'POP') {
      const y = positions.current[key] ?? 0
      requestAnimationFrame(() => setTimeout(() => window.scrollTo({ top: y, behavior: 'instant' as ScrollBehavior }), 30))
    } else {
      window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
    }
  }, [key, navType])
  return null
}
/** Idle warm-up after first paint: Firebase (so login submit never waits on
 * its chunk) plus the chunks the next tap most likely needs — Home on the
 * landing page; Home/Services/TransactionsNews/Profile once signed in.
 * Skipped entirely on data-saver / 2g connections. */
function IdlePrefetch() {
  const { user } = useApp()
  const userId = user?.id ?? null
  const isAdmin = user?.role === 'admin'
  useEffect(() => onIdle(() => { if (canPrefetch()) prefetchFirebase() }), [])
  useEffect(() => onIdle(() => {
    prefetchChunk('home')
    if (userId) {
      prefetchChunk('services')
      prefetchChunk('transactionsNews')
      prefetchChunk('profile')
      prefetchChunk('lockScreen')
      if (isAdmin) { prefetchChunk('admin'); prefetchChunk('adminShell') }
    }
  }), [userId, isAdmin])
  return null
}
function Guard({ children, admin = false }: { children: React.ReactNode; admin?: boolean }) {
  const { user } = useApp(); const loc = useLocation()
  if (!user) return <Navigate to="/login" replace state={{ from: loc.pathname }} />
  if (admin && user.role !== 'admin') return <Navigate to="/" replace />
  return <>{children}</>
}
function HomeRoot() {
  const { user } = useApp()
  if (!user) return <Auth initialMode="landing" />
  return <Home />
}
function Shell() {
  const { user } = useApp()
  return user ? <Layout /> : <Outlet />
}
function AuthPage({ mode }: { mode: 'login' | 'register' }) {
  const { user } = useApp()
  if (user) return <Navigate to={user.role === 'admin' ? '/admin' : '/'} replace />
  return <Auth key={mode} initialMode={mode} />
}
export default function App() {
  return (
    <AppProvider>
      <BrowserRouter basename={import.meta.env.BASE_URL.replace(/\/$/, '')}>
        <ScrollManager />
        <LangSync />
        <Toasts />
        <LockGate />
        <SystemNotifier />
        <InstallBanner />
        <PushPrompt />
        <IdlePrefetch />
        <Suspense fallback={<LocalizedLoader />}>
        <Routes>
          <Route path="/home" element={<Navigate to="/" replace />} />
          <Route path="/login" element={<AuthPage mode="login" />} />
          <Route path="/register" element={<AuthPage mode="register" />} />
          <Route path="/terms" element={<TermsPage />} />
          <Route path="/:slug" element={<PublicLandingPage />} />
          <Route path="/blog" element={<BlogIndexPage />} />
          <Route path="/blog/:slug" element={<BlogPostPage />} />
          <Route path="/privacy" element={<PrivacyPage />} />
          <Route element={<Shell />}>
            <Route index element={<HomeRoot />} />
            <Route element={<Guard><Outlet /></Guard>}>
            <Route path="/add" element={<AddMoney />} />
            <Route path="/cashout" element={<CashOut />} />
            <Route path="/send" element={<SendMoney />} />
            <Route path="/receive" element={<ReceiveMoney />} />
            <Route path="/support" element={<SupportListPage />} />
            <Route path="/support/:ticketId" element={<SupportChatPage />} />

            <Route path="/payment" element={<DirectWithdraw />} />
            <Route path="/withdraw" element={<Navigate to="/payment" replace />} />
            <Route path="/earn" element={<EarnPage />} />
            <Route path="/staking" element={<StakingPage />} />
            <Route path="/install" element={<InstallPage />} />
            <Route path="/earn/checkin" element={<CheckinPage />} />
            <Route path="/earn/ads" element={<AdsPage />} />
            <Route path="/earn/spin" element={<SpinPage />} />
            <Route path="/earn/tasks" element={<TasksPage />} />
            <Route path="/earn/quiz" element={<QuizPage />} />
            <Route path="/earn/scratch" element={<ScratchPage />} />
            <Route path="/swap" element={<SwapPage />} />
                        <Route path="/referral" element={<Referral />} />
            <Route path="/level" element={<LevelPage />} />
            <Route path="/loan" element={<LoanPage view="hub" />} />
            <Route path="/loan/apply" element={<LoanPage view="apply" />} />
            <Route path="/loan/active" element={<LoanPage view="active" />} />
            <Route path="/loan/repay" element={<LoanPage view="repay" />} />
            <Route path="/loan/close" element={<LoanPage view="close" />} />
            <Route path="/loan/noc" element={<LoanPage view="noc" />} />
            <Route path="/loan/history" element={<LoanPage view="history" />} />
            <Route path="/crypto" element={<Suspense fallback={<AppSkeleton chrome={false} />}><Market /></Suspense>} />
            <Route path="/transactions" element={<Transactions />} />
            <Route path="/cards" element={<CardsPage />} />
            <Route path="/news" element={<NewsList />} />
            <Route path="/news/:id" element={<NewsDetail />} />
            <Route path="/notifications" element={<Notifications />} />
            <Route path="/profile" element={<Profile />} />
            </Route>
          </Route>
          <Route path="/admin" element={<Guard admin><Suspense fallback={<LocalizedLoader labelKey="loading_admin" />}><Admin /></Suspense></Guard>} />
          {/* Standalone admin pages wear the admin panel's own chrome (AdminShell),
              never the customer Layout — the admin chat showed the customer's
              bottom nav until 2026-11-23. */}
          <Route element={<Guard admin><Suspense fallback={<LocalizedLoader labelKey="loading_admin" />}><AdminShell /></Suspense></Guard>}>
            <Route path="/admin/support/:ticketId" element={<AdminSupportChatPage />} />
            <Route path="/admin/users/:userId" element={<Suspense fallback={<LocalizedLoader labelKey="loading_user" />}><AdminUserPage /></Suspense>} />
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
        </Suspense>
      </BrowserRouter>
    </AppProvider>
  )
}
