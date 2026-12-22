import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { CHECKIN_REWARDS, DEFAULT_AD_TASKS_PER_DAY, SCRATCH_PER_DAY, SPINS_PER_DAY, WHEEL_PRIZES } from './earn'
import type { DB, Loan, NewsItem, Tx, User , LoanInfo, EarnState, SupportTicket } from './types'
import { DEFAULT_LEVELS, seedDB } from './seed'
import { translate } from './i18n'
import { detectCurrency } from './currencies'
import { fmtUsdtBdt, usdtDecimals } from './utils'
import { hashSecret, nowISO, rid, uid } from './utils'
import { loadFirebase, peekFirebase } from './firebase'
import { apiBootstrap, apiMe, apiGet, apiPost, authToken, errCode, publicPost, ME_UNREACHABLE, NETWORK_ERROR_MESSAGE, newIdempotencyKey } from './api'
import LogoLoader from '../components/LogoLoader'

const KEY = 'novawallet.db.v3'
const SESSION = 'novawallet.session'
const LASTSEEN = 'nova.lastseen'
const TABKEY = 'nova.tabopen'
const LOCKFLAG = 'nova.locked'
const IDLE_MS = 5 * 60 * 1000

// Render-scoped `let`/`new Set` inside the provider reset on every render,
// so these guards live at module level where they actually persist.
const pmUploadTried = new Set<string>()
let adClaimBusy = false

// Firebase is lazy-loaded (see lib/firebase.ts): sign-out loads it first if
// needed, so a persisted Firebase session is always actually ended.
const fbSignOutLazy = () => { void loadFirebase().then(fb => fb.signOut(fb.auth)).catch(() => {}) }

// Persist the local DB without ever throwing: on quota overflow, save a
// trimmed copy (base64 photos/receipts stripped, long histories cut) —
// the in-memory DB is untouched and the server remains the source of truth.
function persistDB(db: DB) {
  try { localStorage.setItem(KEY, JSON.stringify(db)); return } catch { /* quota: trim below */ }
  try {
    const trim: any = JSON.parse(JSON.stringify(db))
    // Avatars are small and user-visible — they are the LAST thing dropped.
    // Heavy base64 (KYC/loan photos, deposit receipts) and long histories go
    // first; the in-memory DB is untouched and the server is the truth.
    const avatars = new Map<string, string>()
    for (const u of trim.users ?? []) if (u.photo) avatars.set(u.id, u.photo)
    const strip = (v: any): any => {
      if (typeof v === 'string') return v.length > 20000 && v.startsWith('data:') ? '' : v
      if (Array.isArray(v)) return v.map(strip)
      if (v && typeof v === 'object') { for (const k of Object.keys(v)) v[k] = strip(v[k]); return v }
      return v
    }
    const restoreAvatars = () => { for (const u of trim.users ?? []) { const a = avatars.get(u.id); if (a) u.photo = a } }
    strip(trim); restoreAvatars()
    trim.txs = (trim.txs ?? []).slice(0, 300)
    trim.notifications = (trim.notifications ?? []).slice(0, 100)
    trim.audit = (trim.audit ?? []).slice(0, 100)
    trim.deposits = (trim.deposits ?? []).slice(0, 200)
    trim.withdrawals = (trim.withdrawals ?? []).slice(0, 200)
    try { localStorage.setItem(KEY, JSON.stringify(trim)); return } catch { /* trim harder */ }
    trim.txs = trim.txs.slice(0, 50); trim.notifications = []; trim.audit = []
    trim.tickets = (trim.tickets ?? []).slice(0, 20)
    trim.deposits = trim.deposits.slice(0, 50); trim.withdrawals = trim.withdrawals.slice(0, 50)
    trim.loans = (trim.loans ?? []).slice(0, 50)
    restoreAvatars()
    try { localStorage.setItem(KEY, JSON.stringify(trim)); return } catch { /* last resort below */ }
    for (const u of trim.users ?? []) delete u.photo
    localStorage.setItem(KEY, JSON.stringify(trim))
  } catch { /* storage unavailable/full: keep running from memory */ }
}
function load(): DB {
  try {
    const raw = localStorage.getItem(KEY)
    if (raw) {
      const db = JSON.parse(raw) as DB
      // migrate older saves: add account levels without wiping balances/history
      if (!db.levels) db.levels = DEFAULT_LEVELS
      else db.levels = db.levels.map(l => ({ ...l, depositRequired: l.depositRequired ?? DEFAULT_LEVELS.find(d2 => d2.level === l.level)?.depositRequired ?? 0 }))
      if (!db.levelRequests) db.levelRequests = []
      if (!db.stakes) db.stakes = []
      if (!db.earnStates) db.earnStates = []
      if (!db.wishlist) db.wishlist = []
      if (!db.sec) db.sec = {}
      if (!Array.isArray(db.settings.payMethods)) db.settings.payMethods = [] // empty admin list stays empty — never resurrect seed methods
      // normalize payment methods to the structured model (bank / crypto kinds);
      // older saves carried free-text label+detail entries — infer the kind and
      // pull the account number / address out of the old detail text where possible
      db.settings.payMethods = db.settings.payMethods.map(pm => {
        const kind = (pm as any).kind ?? (/crypto|usdt|btc|eth|tron|binance|wallet/i.test(pm.label) ? 'crypto' : 'bank')
        const out: any = { ...pm, kind }
        if (!out.accountNumber && out.detail) {
          const m = kind === 'bank' ? out.detail.match(/A\/C\s*([0-9]+)/) : out.detail.match(/:\s*(\S+)$/)
          if (m) out.accountNumber = m[1]
        }
        if (kind === 'crypto' && !out.network) { const nm = pm.label.match(/\(([^)]+)\)/) ?? (out.detail ?? '').match(/\(([^)]+)\)/); if (nm) out.network = nm[1] === 'TRC20' ? 'Tron (TRC20)' : nm[1] }
        if (kind === 'crypto' && out.label === 'Crypto Deposit' && out.detail) { const cm = out.detail.match(/^(\S+)\s*\(/); if (cm) out.label = cm[1] }
        return out
      })
      db.tickets.forEach(tk => {
        if (!tk.messages) tk.messages = [{ id: tk.id + '-m1', from: 'user', text: tk.message ?? '', at: tk.createdAt }]
        if ((tk.status as any) === 'open') tk.status = 'pending'
        if ((tk.status as any) === 'closed') tk.status = 'resolved'
        if (!tk.updatedAt) tk.updatedAt = tk.createdAt
      })
      if (!Array.isArray((db as any).sessions)) (db as any).sessions = []
      db.users.forEach(u => { if (!u.level) u.level = u.role === 'admin' ? 4 : u.kyc === 'verified' ? 2 : 1 })
      // Purge legacy local-reset artifacts; Firebase-known accounts keep
      // no local password hash. (A pre-Firebase account's hash survives
      // only until its one-time migration login wipes it.)
      db.users.forEach(u => { delete u.resetOtpHash; delete u.resetOtpExpires; if (u.fbUid) u.passwordHash = '' })
      db.news.forEach(n => { if (!n.coin) n.coin = ({ Bitcoin: 'BTC', Ethereum: 'ETH' } as any)[n.category] ?? 'NOVA' })
      return db
    }
  } catch { /* fresh seed */ }
  const db = seedDB(); persistDB(db); return db
}

const deviceLabel = () => {
  try {
    const ua = navigator.userAgent
    const os = /Android/i.test(ua) ? 'Android' : /iPhone|iPad/i.test(ua) ? 'iOS' : /Windows/i.test(ua) ? 'Windows' : /Mac/i.test(ua) ? 'Mac' : 'Web'
    const br = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser'
    return br + ' on ' + os
  } catch { return 'Web' }
}
const storedSessionId = () => { try { return localStorage.getItem('nova.sessionId') || undefined } catch { return undefined } }
const saveSessionId = (r: any) => { try { if (r?.sessionId) localStorage.setItem('nova.sessionId', r.sessionId) } catch { /* ignore */ } }

export interface Toast { id: string; title: string; body?: string; kind: 'success' | 'error' | 'info' }
interface Ctx {
  db: DB; user: User | null; theme: 'light' | 'dark'; themePref: 'system' | 'light' | 'dark'; setThemePref: (p: 'system' | 'light' | 'dark') => void; toggleTheme: () => void
  lang: string; setLanguage: (code: string) => void; t: (key: string) => string
  currency: string; currencyIsAuto: boolean; detectedCurrency: string; setCurrency: (code: string | null) => void; fmtMoney: (bdt: number) => string; fmtAmount: (bdt: number) => string; toBDT: (amount: number) => number; fromBDT: (bdt: number) => number
  toasts: Toast[]; toast: (t: Omit<Toast, 'id'>) => void; dismissToast: (id: string) => void
  login: (idOrEmail: string, password: string) => Promise<string | null>
  /** Set when Firebase sign-in succeeded but the server profile was never
   * bootstrapped (profile_not_bootstrapped / username_taken /
   * registration_closed): the app must NOT be entered until setup finishes. */
  pendingBootstrap: { email: string; username: string; name: string; phone: string; needsPin: boolean; reason: string } | null
  completeBootstrap: (p: { username: string; name: string; phone: string; pin?: string; verifyGrant: string }) => Promise<string | null>
  cancelBootstrap: () => void
  locked: boolean
  appInstalled: boolean
  devicePinSet: boolean
  fingerprintSet: boolean
  setDevicePin: (pin: string) => Promise<string | null>
  clearDevicePin: () => void
  setupFingerprint: () => Promise<string | null>
  clearFingerprint: () => void
  unlockWithPin: (pin: string) => Promise<string | null>
  unlockWithFingerprint: () => Promise<string | null>
  unlockWithPassword: (password: string) => Promise<string | null>
  lockNow: () => void
  signOut: () => void
  addUserPayMethod: (type: 'bank' | 'crypto', label: string, detail: string) => void
  updateUserPayMethod: (id: string, type: 'bank' | 'crypto', label: string, detail: string) => void
  removeUserPayMethod: (id: string) => void
  requestEmailOtp: (email: string) => Promise<{ error: string | null; emailed: boolean; waitSeconds: number }>
  resetPasswordByPin: (email: string, pin: string, newPassword: string) => Promise<string | null>
  verifyResetPin: (email: string, pin: string) => Promise<string | null>
  requestRegOtp: (email: string) => Promise<{ error: string | null; emailed: boolean; waitSeconds: number; alreadyRegistered: boolean }>
  confirmRegOtp: (email: string, code: string) => Promise<{ error: string | null; grant: string | null }>
  emailPrefs: { txEmails: boolean }
  setTxEmails: (v: boolean) => Promise<void>
  startEmailChange: () => Promise<{ error: string | null; waitSeconds: number }>
  verifyCurrentEmail: (code: string) => Promise<string | null>
  requestNewEmailOtp: (newEmail: string) => Promise<{ error: string | null; waitSeconds: number }>
  confirmEmailChange: (code: string) => Promise<string | null>
  verifyEmailOtp: (email: string, code: string) => Promise<{ error: string | null; grant: string | null }>
  resetPasswordByGrant: (email: string, grant: string, newPassword: string) => Promise<string | null>
  register: (p: { name: string; username: string; email: string; phone: string; password: string; pin: string; referralCode?: string; turnstileToken?: string; verifyGrant?: string }) => Promise<string | null>
  checkUsername: (username: string) => Promise<{ available: boolean; valid: boolean } | null>
  walletOf: (userId: string) => DB['wallets'][number]
  addDeposit: (p: { method: string; amount: number; trxId: string; receipt?: string; methodId?: string; kind?: 'bank' | 'crypto' | 'binance' | 'mfs'; verification?: 'manual' | 'auto' }) => Promise<string | null>
  decideDeposit: (id: string, ok: boolean) => Promise<void>
  /** AUTOMATION SEAM: a connected provider (bank API, gateway callback or
      SMS/webhook matcher) settles a pending deposit through the exact same
      server pipeline as an admin decision. */
  settleDepositExternal: (id: string, ok: boolean, providerRef?: string) => Promise<void>
  requestWithdraw: (p: { method: string; amount: number; destination: string; pin: string }) => Promise<string | null>
  directWithdraw: (p: { method: string; amount: number; destination: string }) => Promise<string | null>
  claimAppBonus: () => Promise<string | null>
  stake: (amount: number, apy: number, termDays: number) => Promise<string | null>
  unstake: (stakeId: string) => Promise<string | null>
  swap: (fromSym: string, toSym: string, amountFrom: number, prices: Record<string, number>) => Promise<string | null>
  decideWithdraw: (id: string, ok: boolean) => Promise<void>
  sendMoney: (p: { toUserId: string; amount: number; note?: string }) => Promise<string | Tx>
  verifyTxPin: (pin: string) => Promise<string | null>
  buyCrypto: (symbol: string, bdtAmount: number, priceUsd: number) => Promise<string | null>
  sellCrypto: (symbol: string, coinAmount: number, priceUsd: number) => Promise<string | null>
  applyLoan: (amount: number, months: number, info: LoanInfo) => Promise<string | null>
  earnInfo: () => EarnState
  claimCheckin: (sessionToken?: string) => Promise<{ err?: string; amount?: number; points?: number; streak?: number; reducedRate?: boolean }>
  watchAdReward: (sessionToken?: string) => Promise<{ err?: string; amount?: number; points?: number; left?: number; reducedRate?: boolean }>
  spinReward: (sessionToken?: string) => Promise<{ err?: string; prize?: number; points?: number; index?: number; left?: number; reducedRate?: boolean }>
  scratchDraw: (sessionToken?: string) => Promise<{ err?: string; prize?: number; points?: number; left?: number; reducedRate?: boolean }>
  completeDailyTask: (taskId: string, sessionToken?: string) => Promise<{ err?: string; points?: number; reducedRate?: boolean }>
  completePromoTask: (taskId: string, sessionToken?: string) => Promise<{ err?: string; points?: number }>
  earnSessionHeartbeat: (sessionToken: string) => Promise<{ err?: string; beats?: number }>
  startQuiz: (sessionToken?: string) => Promise<{ err?: string; quiz?: any }>
  answerQuiz: (quizId: string, answer: number) => Promise<{ err?: string; quiz?: any; wasCorrect?: boolean; correctAnswer?: number; points?: number; awardError?: string }>
  claimQuiz: (quizId: string) => Promise<{ err?: string; quiz?: any; points?: number }>
  startEarnSession: (kind: string) => Promise<{ err?: string; sessionToken?: string; adEnabled?: boolean; adMinSeconds?: number; adSnippet?: string }>
  convertPoints: (points?: number) => Promise<{ err?: string; points?: number; amountUsdt?: number }>
  setLoanFee: (loanId: string, amount: number) => Promise<string | null>
  submitLoanFee: (loanId: string, method: string, ref: string) => Promise<string | null>
  confirmLoanFee: (loanId: string) => Promise<string | null>
  decideLoan: (id: string, ok: boolean) => Promise<void>
  repayLoan: (loan: Loan, amount: number) => Promise<string | null>
  submitKyc: (p: { docType: string; docNumber: string; docPhoto?: string; facePhoto?: string }) => Promise<string | null>; decideKyc: (userId: string, ok: boolean, reason?: string) => Promise<string | null>
  setUserStatus: (userId: string, status: User['status']) => void
  adjustBalance: (userId: string, amount: number, title: string, note?: string) => Promise<string | null>
  txHold: (txId: string) => Promise<string | null>
  txUnhold: (txId: string) => Promise<string | null>
  txCancel: (txId: string) => Promise<string | null>
  /** Support-desk trading on a customer's account (server-settled). */
  adminBuyCrypto: (userId: string, symbol: string, usdtAmount: number, priceUsd: number) => Promise<string | null>
  adminSellCrypto: (userId: string, symbol: string, coinAmount: number, priceUsd: number) => Promise<string | null>
  /** Release one active stake early (principal + accrued interest), support action. */
  adminReleaseStake: (userId: string, stakeId: string) => Promise<void>
  /** Clear ALL locked holdings: closes stakes, cancels pending cash outs, releases the rest to Available. */
  adminClearLocked: (userId: string) => Promise<void>
  updateProfile: (p: Omit<Partial<User>, 'photo'> & { photo?: string | null }) => Promise<string | null>
  changePassword: (oldPw: string, newPw: string) => Promise<string | null>
  changePin: (oldPin: string, newPin: string) => Promise<string | null>
  stepUp: (password: string) => Promise<string | null>
  revokeSession: (id: string) => Promise<string | null>
  joinCardWishlist: () => Promise<string | null>
  leaveCardWishlist: () => Promise<string | null>
  /** Admin (finance/full): remove a user from the Cards wishlist. */
  adminRemoveWishlist: (entry: { id: string; userId: string }) => Promise<string | null>
  /** Super admin: permanently delete a user server-side AND prune them
      from local state immediately so they vanish from the panel at once. */
  adminDeleteUser: (u: { id: string; fbUid?: string }) => Promise<string | null>
  markTicketRead: (ticketId: string, asAdmin: boolean) => Promise<void>
  toggleWatch: (symbol: string) => void
  markAllRead: () => void; markRead: (id: string) => void
  publishNews: (n: Omit<NewsItem, 'id' | 'date'> & { id?: string }) => Promise<string | null>
  deleteNews: (id: string) => Promise<string | null>
  updateSettings: (s: Partial<DB['settings']>) => Promise<string | null>
  toggleBanner: (id: string) => Promise<string | null>
  saveBanner: (b: { id?: string; title: string; subtitle: string; gradient: string; active: boolean }) => Promise<string | null>
  deleteBanner: (id: string) => Promise<string | null>
  moveBanner: (id: string, dir: 'up' | 'down') => Promise<string | null>
  requestUpgrade: (toLevel: number) => Promise<string | null>
  decideUpgrade: (id: string, ok: boolean) => void
  updateLevelDef: (level: number, patch: Partial<DB['levels'][number]>) => Promise<string | null>
  setUserLevel: (userId: string, level: number) => Promise<string | null>
  adminResetPin: (userId: string, pin: string) => Promise<string | null>
  setUserLoanLimit: (userId: string, bdt: number | null) => Promise<string | null>
  addTicket: (subject: string, message: string) => Promise<string | null>
  replyTicket: (ticketId: string, text: string, as: 'user' | 'admin') => Promise<void>
  startChatVerify: (ticketId: string) => Promise<string | null>
  setChatVerify: (ticketId: string, verified: boolean) => Promise<string | null>
  sendChatPin: (ticketId: string) => Promise<string | null>
  deleteTicket: (ticketId: string) => void
  resolveTicket: (ticketId: string) => void
  /** Send a notification to EVERY user (server broadcast), optionally also
      by email. Returns the server's { sent, emailed } counts (either may be
      absent on an older server) or an error string. */
  broadcast: (title: string, body: string, email?: boolean) => Promise<{ sent?: number; emailed?: number; emailQueued?: number; emailNotQueued?: number; skippedSuspended?: number } | string>
  /** Force a full server pull now (state + directory + admin overview +
      pending queue, all in parallel), bypassing the poll cadence — e.g.
      when the Admin panel opens. */
  refreshServer: () => void
  /** True once the first /v1/state slice has been applied for the current
   * session (reset on every login/register/sign-out identity change).
   * Home uses it to show a skeleton instead of stale/empty balances. */
  hydrated: boolean
  /** Fetch the user directory once on demand (non-admins no longer pull it
   * on login/heavy pulls — Send resolves recipients via /v1/lookup; call
   * this only if instant local recipient matching is wanted). No-op after
   * the first successful fetch for the current session. */
  ensureDirectory: () => Promise<void>
  /** RBAC: change an admin's scope, or promote/demote a user (owner only, server-enforced). */
  setAdminScope: (userId: string, scope: string) => void
  setAdminRole: (userId: string, role: 'admin' | 'user') => void
  /** Latest app crash reports from the server (admin overview), for the System Health tab. */
  adminErrors: { id: number; userId: string | null; message: string; url: string | null; createdAt: string }[]
  resetDemo: () => void
}
const AppCtx = createContext<Ctx | null>(null)
export const useApp = () => { const c = useContext(AppCtx); if (!c) throw new Error('useApp outside provider'); return c }

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [db, setDb] = useState<DB>(load)
  type PendingBoot = { email: string; username: string; name: string; phone: string; needsPin: boolean; reason: string; pinHash?: string; fbUid?: string; localId?: string }
  const [pendingBootstrap, setPendingBootstrap] = useState<PendingBoot | null>(null)
  const suppressPersistRef = useRef(false)
  const [userId, setUserId] = useState<string | null>(() => localStorage.getItem(SESSION))
  // Identity generation: bumped on every login/register/sign-out so a slow
  // background sync started for a previous session can never apply its
  // state (or kick the user to setup) after a different session took over.
  const sessionGenRef = useRef(0)
  const [hydrated, setHydrated] = useState(false)
  const directoryOnceRef = useRef<{ uid: string; p: Promise<void> } | null>(null)
  const bumpSessionGen = () => {
    // Every identity change (login/register/sign-out/bootstrap detour)
    // starts un-hydrated and may fetch the directory afresh — a sign-out
    // wipes the local DB, so a cached directory promise must not survive it.
    setHydrated(false)
    directoryOnceRef.current = null
    return ++sessionGenRef.current
  }
  // Polling discipline: one pull at a time (in-flight guard), every pull
  // carries a sequence number and a response that is no longer the newest
  // pull is discarded instead of applied, and the heavy slices
  // (directory + admin overview/scoped-data) refresh at most every 60s —
  // the 10s poll re-pulls /v1/state (plus the light admin pending queue
  // for finance/full admins) so balances and pending requests stay fresh.
  // Slices within one pull fire concurrently and apply as they land.
  const pullSeqRef = useRef(0)
  const pullInFlightRef = useRef(false)
  const lastHeavyPullRef = useRef(0)
  // Short-lived grant from POST /v1/password/verify-pin, forwarded to
  // reset-by-pin. Kept in memory only, keyed to the verified email + PIN
  // (hashed), and dropped at its server expiry.
  const pinResetGrantRef = useRef<{ email: string; pinHash: string; grant: string; expiresAt: number } | null>(null)
  const signingOutRef = useRef(false)
  // True while `gen` is still the live session and the signed-in user is
  // either `uid` or not set yet (login in flight — the generation check
  // is what stops a signed-out/superseded login from resurrecting).
  const stillCurrent = (gen: number, uid?: string | null, allowUid?: string | null) =>
    gen === sessionGenRef.current && (uid == null || userIdRef.current == null || userIdRef.current === uid || userIdRef.current === allowUid)
  // Idempotency: one key per submit intent. Identical payload retried
  // within 60s (e.g. after a timeout) reuses the key so the server can
  // dedupe; a successful submit clears the entry, so intentionally
  // repeating the same transaction afterwards gets a fresh key.
  const userIdRef = useRef(userId); userIdRef.current = userId
  const idemCacheRef = useRef(new Map<string, { key: string; at: number }>())
  const idemCacheKey = (action: string, payload: Record<string, unknown>) => {
    const { pin: _pin, password: _pw, ...safe } = payload as any
    return action + '|' + JSON.stringify(safe)
  }
  const idemKeyFor = (action: string, payload: Record<string, unknown>): string => {
    const ck = idemCacheKey(action, payload)
    const now = Date.now()
    for (const [k, v] of idemCacheRef.current) if (now - v.at > 60000) idemCacheRef.current.delete(k)
    const hit = idemCacheRef.current.get(ck)
    if (hit) return hit.key
    const key = newIdempotencyKey()
    idemCacheRef.current.set(ck, { key, at: now })
    return key
  }
  const idemDone = (action: string, payload: Record<string, unknown>) => { idemCacheRef.current.delete(idemCacheKey(action, payload)) }
  const withIdem = (action: string, payload: Record<string, unknown>) => ({ ...payload, idempotencyKey: idemKeyFor(action, payload) })
  // A quick refresh inside the SAME tab goes straight back in (no lock) — UNLESS
  // the app was explicitly locked (Log out, idle or away lock): that lock is
  // PERSISTED (nova.locked), so refreshing on the lock screen can never bypass
  // it. The saved session also starts LOCKED in a fresh tab (the previous tab
  // was closed — sessionStorage is per-tab) or when the last visit was 5+ min ago.
  const [locked, setLocked] = useState<boolean>(() => {
    if (!localStorage.getItem(SESSION)) return false
    try { if (localStorage.getItem(LOCKFLAG)) return true } catch { /* ignore */ }
    let newTab = false
    try { newTab = !sessionStorage.getItem(TABKEY) } catch { newTab = false }
    const seen = Number(localStorage.getItem(LASTSEEN) ?? 0)
    return newTab || (seen > 0 && Date.now() - seen > IDLE_MS)
  })
  const lockedRef = useRef(false)
  useEffect(() => { lockedRef.current = locked }, [locked])
  // Persist every lock/unlock so a reload restores exactly the same state.
  useEffect(() => {
    try {
      if (locked && userId) localStorage.setItem(LOCKFLAG, '1')
      else localStorage.removeItem(LOCKFLAG)
    } catch { /* ignore */ }
  }, [locked, userId])
  const [, setQuickTick] = useState(0)
  const [adminErrors, setAdminErrors] = useState<Ctx['adminErrors']>([])
  const [emailPrefs, setEmailPrefsState] = useState<{ txEmails: boolean }>(() => {
    try { const v = localStorage.getItem('nova.emailPrefs'); if (v) return { txEmails: JSON.parse(v).txEmails !== false } } catch { /* ignore */ }
    return { txEmails: true }
  })
  const applyEmailPrefs = (p: { txEmails: boolean }) => {
    setEmailPrefsState(p)
    try { localStorage.setItem('nova.emailPrefs', JSON.stringify(p)) } catch { /* ignore */ }
  }
  // Global submit state for money actions: while one runs, a full-screen
  // loading overlay covers the app (the user sees the tap worked and
  // cannot double-tap), and a second action call is refused outright.
  const [busyLabel, setBusyLabel] = useState<string | null>(null)
  const busyRef = useRef(false)
  // Statuses an admin just decided locally (approve/reject/…), kept for 60s
  // so a stale overview/hydration can't flip the row back to 'pending'
  // before the server's own response lands. See applyOverviewInto.
  const recentDecisionsRef = useRef(new Map<string, { status: string; at: number }>())
  const noteDecision = (id: string, status: string) => { recentDecisionsRef.current.set(id, { status, at: Date.now() }) }
  // Users this admin permanently deleted: a directory/overview payload
  // generated before the delete landed must never resurrect them.
  const deletedUsersRef = useRef(new Set<string>())
  // Wishlist entries removed (self or by admin) in the last 60s, keyed by
  // entry id AND user id: a stale overview/scoped payload must not bring
  // the row back before the server's own list catches up.
  const removedWishlistRef = useRef(new Map<string, number>())
  const wishlistRemovedRecently = (w: any) => {
    const now = Date.now()
    for (const k of [w?.id, w?.userId]) {
      const at = k ? removedWishlistRef.current.get(k) : undefined
      if (at && now - at < 60000) return true
    }
    return false
  }
  // Own wishlist joined-state override: a state poll generated before a
  // join/leave landed must not flip the Cards button back for 60s.
  const wishlistOverrideRef = useRef<{ joined: boolean; at: number } | null>(null)
  const withBusy = async <T,>(label: string, fn: () => Promise<T>): Promise<T> => {
    busyRef.current = true; setBusyLabel(label)
    try { return await fn() } finally { busyRef.current = false; setBusyLabel(null) }
  }
  const guardBusy = <A extends unknown[], R>(label: string, fn: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    if (busyRef.current) return 'A transaction is already processing — please wait for it to finish.' as unknown as R // surfaced as the error string by actions that return one; ignored by void actions
    return withBusy(label, () => fn(...args))
  }
  // Theme preference: 'system' follows the device (prefers-color-scheme)
  // live; 'light'/'dark' are manual choices. Saved values from before
  // this existed are 'light'/'dark' and stay as manual choices; no saved
  // value means 'system'. The preference persists in localStorage.
  const [themePref, setThemePrefState] = useState<'system' | 'light' | 'dark'>(() => {
    const v = localStorage.getItem('nova.theme')
    return v === 'light' || v === 'dark' ? v : 'system'
  })
  const [systemDark, setSystemDark] = useState<boolean>(() => window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true)
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const fn = (e: MediaQueryListEvent) => setSystemDark(e.matches)
    setSystemDark(mq.matches)
    mq.addEventListener('change', fn)
    return () => mq.removeEventListener('change', fn)
  }, [])
  const theme: 'light' | 'dark' = themePref === 'system' ? (systemDark ? 'dark' : 'light') : themePref
  const setThemePref = useCallback((p: 'system' | 'light' | 'dark') => setThemePrefState(p), [])
  const [langPref, setLangPref] = useState<string>(() => localStorage.getItem('nova.lang') || 'en')
  const detected = useMemo(() => detectCurrency(), [])
  const [toasts, setToasts] = useState<Toast[]>([])
  const dbRef = useRef(db); dbRef.current = db

  // Persist is debounced (~800ms trailing): a hydrate applies state,
  // directory, pending and overview as separate mutates, and stringifying
  // the whole DB for each one blocked the main thread on every pull.
  // Only the latest queued DB is written; pagehide / tab-hidden flushes
  // synchronously so nothing is lost when the app closes inside the window.
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const persistPendingRef = useRef<DB | null>(null)
  const flushPersist = () => {
    if (persistTimerRef.current) { clearTimeout(persistTimerRef.current); persistTimerRef.current = null }
    const pending = persistPendingRef.current
    persistPendingRef.current = null
    if (!pending) return
    // A suppressed persist (sign-out wipe) must never be resurrected by a
    // flush racing the effect that consumes the flag.
    if (suppressPersistRef.current) return
    persistDB(pending)
  }
  const flushPersistRef = useRef(flushPersist); flushPersistRef.current = flushPersist
  useEffect(() => {
    if (suppressPersistRef.current) {
      suppressPersistRef.current = false
      // Drop anything queued before the wipe so a later flush can't
      // write the signed-out DB back over the cleared storage.
      if (persistTimerRef.current) { clearTimeout(persistTimerRef.current); persistTimerRef.current = null }
      persistPendingRef.current = null
      return
    }
    persistPendingRef.current = db
    if (persistTimerRef.current) clearTimeout(persistTimerRef.current)
    persistTimerRef.current = setTimeout(() => { persistTimerRef.current = null; flushPersistRef.current() }, 800)
  }, [db])
  useEffect(() => {
    const flush = () => flushPersistRef.current()
    const onVis = () => { if (document.visibilityState === 'hidden') flush() }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', onVis)
    return () => { window.removeEventListener('pagehide', flush); document.removeEventListener('visibilitychange', onVis); flush() }
  }, [])
  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark')
    try { localStorage.setItem('nova.theme', themePref) } catch { /* ignore */ }
    const meta = document.querySelector('meta[name="theme-color"]')
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#020617' : '#f8fafc')
  }, [theme, themePref])
  const toggleTheme = useCallback(() => setThemePrefState(p => (p === 'system' ? 'light' : p === 'light' ? 'dark' : 'system')), [])

  const toastTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const toast = useCallback((t: Omit<Toast, 'id'>) => {
    // Dedupe: repeated taps showing the same message refresh the one
    // visible toast (and its timer) instead of stacking copies.
    const key = `${t.kind}|${t.title}|${t.body ?? ''}`
    setToasts(x => {
      const existing = x.find(y => `${y.kind}|${y.title}|${y.body ?? ''}` === key)
      if (existing) {
        const old = toastTimers.current.get(existing.id)
        if (old) clearTimeout(old)
        toastTimers.current.set(existing.id, setTimeout(() => setToasts(z => z.filter(y => y.id !== existing.id)), 4200))
        return x
      }
      const id = rid()
      toastTimers.current.set(id, setTimeout(() => setToasts(z => z.filter(y => y.id !== id)), 4200))
      return [...x.slice(-2), { ...t, id }] // cap stack at 3
    })
  }, [])
  const dismissToast = useCallback((id: string) => setToasts(x => x.filter(y => y.id !== id)), [])
  // ---- Security: LOCK after 5 minutes away or idle (session stays saved) ----
  // The last-seen time is persisted, so the 5 minutes are measured across app
  // switches, phone screen locks and even full page reloads — not just while
  // this page happens to sit open in the foreground.
  const lastActiveRef = useRef(Date.now())
  useEffect(() => {
    if (!userId) return
    lastActiveRef.current = Date.now()
    try { sessionStorage.setItem(TABKEY, '1') } catch { /* ignore */ }
    const stamp = () => { try { localStorage.setItem(LASTSEEN, String(Date.now())) } catch { /* ignore */ } }
    stamp()
    const bump = () => { lastActiveRef.current = Date.now() }
    const evs = ['pointerdown', 'keydown', 'touchstart', 'scroll'] as const
    evs.forEach(e => window.addEventListener(e, bump, { passive: true }))
    const lockAway = () => {
      lastActiveRef.current = Date.now()
      setLocked(true)
      toast({ kind: 'error', title: 'Locked for security', body: 'Away for over 5 minutes — unlock with your PIN, fingerprint or password.' })
    }
    const onVis = () => {
      if (document.hidden) { stamp(); return }
      const seen = Number(localStorage.getItem(LASTSEEN) ?? 0)
      if (!lockedRef.current && seen > 0 && Date.now() - seen > IDLE_MS) lockAway()
      lastActiveRef.current = Date.now(); stamp()
    }
    document.addEventListener('visibilitychange', onVis)
    window.addEventListener('pagehide', stamp)
    const iv = setInterval(() => {
      if (!document.hidden) stamp()
      if (!lockedRef.current && Date.now() - lastActiveRef.current > IDLE_MS) {
        lastActiveRef.current = Date.now()
        setLocked(true)
        toast({ kind: 'error', title: 'Locked for security', body: 'Inactive for 5 minutes — unlock with your PIN, fingerprint or password.' })
      }
    }, 20000)
    return () => { evs.forEach(e => window.removeEventListener(e, bump)); document.removeEventListener('visibilitychange', onVis); window.removeEventListener('pagehide', stamp); clearInterval(iv) }
  }, [userId, toast])

  const user = useMemo(() => db.users.find(u => u.id === userId) ?? null, [db, userId])
  const lang = user?.language || langPref
  const t = useCallback((key: string) => translate(lang, key), [lang])
  // Owner rule (2026-12-22): every amount displays in USDT, always.
  // The old display-currency system is locked to USDT; amount inputs
  // (send/payment/loan) are therefore entered in USDT too.
  const currency = 'USDT'
  const currencyIsAuto = false
  const setCurrency = useCallback((_code: string | null) => { /* locked to USDT */ }, [])
  const fmtMoney = useCallback((bdt: number) => fmtUsdtBdt(bdt, dbRef.current.settings.bdtPerUsd), [])
  const toBDT = useCallback((amount: number) => amount * dbRef.current.settings.bdtPerUsd, [])
  const fromBDT = useCallback((bdt: number) => bdt / dbRef.current.settings.bdtPerUsd, [])
  const fmtAmount = useCallback((bdt: number) => {
    const u = bdt / dbRef.current.settings.bdtPerUsd
    return u.toLocaleString('en-US', { minimumFractionDigits: usdtDecimals(u), maximumFractionDigits: usdtDecimals(u) })
  }, [])
  const setLanguage = useCallback((code: string) => {
    setLangPref(code); try { localStorage.setItem('nova.lang', code) } catch { /* ignore */ }
    setDb(d => userId ? { ...d, users: d.users.map(u => u.id === userId ? { ...u, language: code } : u) } : d)
  }, [userId])
  const walletOf = useCallback((id: string) => dbRef.current.wallets.find(w => w.userId === id) ?? { userId: id, available: 0, locked: 0, holdings: {} }, [])

  const notify = (draft: DB, userId2: string, title: string, body: string, kind: string, link?: string) => {
    draft.notifications.unshift({ id: rid(), userId: userId2, title, body, kind, read: false, createdAt: nowISO(), link })
  }
  /** Fan a notification out to every admin account, deep-linked into the exact Admin tab. */
  const notifyAdmins = (draft: DB, title: string, body: string, kind: string, link?: string) => {
    draft.users.filter(u => u.role === 'admin').forEach(a => notify(draft, a.id, title, body, kind, link))
  }
  const audit = (draft: DB, actor: string, action: string, detail: string) => {
    draft.audit.unshift({ id: rid(), actor, action, detail, createdAt: nowISO() })
  }
  const mutate = (fn: (draft: DB) => void) => {
    // Run the draft SYNCHRONOUSLY against the latest db (dbRef): several store
    // functions capture values inside the mutator and return them (e.g.
    // sendMoney returns the created Tx for its receipt modal). Passing an
    // updater to setDb defers execution to render time, so those captures
    // were still null when returned — the Send receipt modal never opened.
    const draft: DB = JSON.parse(JSON.stringify(dbRef.current))
    fn(draft)
    dbRef.current = draft
    setDb(draft)
  }
  // ---- Server state (Phase 2): D1 is the source of truth for balances and
  // transactions. The helpers below merge Worker responses into the local
  // store: own financial slices are replaced by /v1/state, the user
  // directory becomes stub records (for Send/Admin across devices), and
  // admins additionally replace every financial slice from the overview.
  const stubFrom = (su: any): User => ({
    id: su.id, fbUid: su.id, stub: true, name: su.name || su.username, username: su.username, email: su.email,
    phone: su.phone ?? '', passwordHash: '', pinHash: '', role: su.role, status: su.status, kyc: su.kyc ?? 'unverified',
    ...(su.kycDocType ? { kycDocType: su.kycDocType, kycDocNumber: su.kycDocNumber, kycSubmittedAt: su.kycSubmittedAt, ...(su.kycAutoChecks ? { kycAutoChecks: su.kycAutoChecks } : {}) } : {}),
    ...(su.adminScope ? { adminScope: su.adminScope } : {}),
    ...(Array.isArray(su.adminTags) ? { adminTags: su.adminTags } : {}),
    ...(Array.isArray(su.blockedFeatures) ? { blockedFeatures: su.blockedFeatures } : {}),
    ...(su.pinFailCount !== undefined ? { pinFailCount: su.pinFailCount } : {}), ...(su.pinLockedUntil ? { pinLockedUntil: su.pinLockedUntil } : {}),
    referralCode: su.referralCode || '', novaAddress: su.novaAddress || '',
    ...(su.referralCount !== undefined ? { referralCount: su.referralCount } : {}),
    ...(su.referralTotal !== undefined ? { referralTotal: su.referralTotal } : {}),
    ...(su.referralEarningsBdt !== undefined ? { referralEarningsBdt: su.referralEarningsBdt } : {}), ...(su.photo ? { photo: su.photo } : {}), ...(su.loanLimitOverride !== undefined && su.loanLimitOverride !== null ? { loanLimitOverride: su.loanLimitOverride } : {}), ...(su.registrationCountry ? { registrationCountry: su.registrationCountry } : {}), ...(su.appBonusAt ? { appBonusAt: su.appBonusAt } : {}), referredBy: su.referredBy ?? null, twoFA: false, level: su.level || 1, language: 'en',
    createdAt: su.createdAt || nowISO(), lastLogin: su.createdAt || nowISO(), sessions: [],
  })
  // Remove a user and every local row of theirs (deleted account): lists,
  // counts and queues update in the same render, no logout/login needed.
  const pruneUserFromDb = (d: DB, ids: Set<string>) => {
    const mine = (r: any) => ids.has(r?.userId)
    d.users = d.users.filter(u => !ids.has(u.id) && !(u.fbUid && ids.has(u.fbUid)))
    d.wallets = d.wallets.filter(r => !mine(r)); d.txs = d.txs.filter(r => !mine(r))
    d.deposits = d.deposits.filter(r => !mine(r)); d.withdrawals = d.withdrawals.filter(r => !mine(r))
    d.loans = d.loans.filter(r => !mine(r)); d.stakes = d.stakes.filter(r => !mine(r))
    d.tickets = d.tickets.filter(r => !mine(r)); d.levelRequests = d.levelRequests.filter(r => !mine(r))
    d.notifications = d.notifications.filter(r => !mine(r)); d.earnStates = d.earnStates.filter(r => !mine(r))
    d.wishlist = (d.wishlist ?? []).filter(r => !mine(r))
    d.referralEarnings = (d.referralEarnings ?? []).filter(r => !mine(r))
    d.myReferrals = (d.myReferrals ?? []).filter(r => !ids.has(r.id))
    for (const k of Object.keys(d.watchlist ?? {})) if (ids.has(k)) delete d.watchlist[k]
    for (const k of Object.keys(d.sec ?? {})) if (ids.has(k)) delete d.sec[k]
  }
  const mergeDirectoryInto = (d: DB, users: any[]) => {
    if (!Array.isArray(users) || users.length === 0) return
    for (const su of users) {
      if (deletedUsersRef.current.has(su.id)) continue
      // Match REAL local records first (by Firebase uid, then email),
      // stubs last (by server id). Matching a stub first was a trap:
      // the refresh landed on the stub, the drop-loop below then deleted
      // that stub for duplicating the real record, and the real record —
      // the one the UI binds to — kept its stale values forever.
      const existing = d.users.find(x => !x.stub && x.fbUid && x.fbUid === su.id)
        ?? d.users.find(x => !x.stub && x.email === su.email)
        ?? d.users.find(x => x.id === su.id)
        ?? d.users.find(x => x.email === su.email)
      if (existing) {
        if (!existing.fbUid) existing.fbUid = su.id
        // Refresh the server-owned fields on ANY matched record, stub or
        // real: KYC status, level, role/scope and account status all move
        // on the server after first sight. (Real records occur when the
        // account was created on this very device — gating the refresh
        // on stubs left those frozen at their registration-time values.)
        existing.passwordHash = '' // server-known account: never persist a local password hash
        if (su.phone !== undefined) existing.phone = su.phone
        existing.kyc = su.kyc ?? existing.kyc
        existing.level = su.level ?? existing.level
        existing.status = su.status ?? existing.status
        existing.role = su.role ?? existing.role
        if (su.adminScope) existing.adminScope = su.adminScope; else if (existing.role !== 'admin') delete existing.adminScope
        if (su.kycDocType) { existing.kycDocType = su.kycDocType; existing.kycDocNumber = su.kycDocNumber; existing.kycSubmittedAt = su.kycSubmittedAt; if (su.kycAutoChecks) existing.kycAutoChecks = su.kycAutoChecks }
        if (su.pinFailCount !== undefined) existing.pinFailCount = su.pinFailCount
        if (su.novaAddress) existing.novaAddress = su.novaAddress
        if (su.registrationCountry) existing.registrationCountry = su.registrationCountry
        if (su.pinLockedUntil) existing.pinLockedUntil = su.pinLockedUntil; else delete existing.pinLockedUntil
        // Server-issued referral code replaces any local placeholder.
        if (su.referralCode) existing.referralCode = su.referralCode
        if (su.referralCount !== undefined) existing.referralCount = su.referralCount
        if (su.referralTotal !== undefined) existing.referralTotal = su.referralTotal
        if (su.referralEarningsBdt !== undefined) existing.referralEarningsBdt = su.referralEarningsBdt
        if (su.referredBy !== undefined) existing.referredBy = su.referredBy
        if (su.name || su.fullName) existing.name = su.name || su.fullName
        if ('photo' in su) existing.photo = su.photo || undefined
        if ('loanLimitOverride' in su) { if (su.loanLimitOverride === null || su.loanLimitOverride === undefined) delete existing.loanLimitOverride; else existing.loanLimitOverride = su.loanLimitOverride }
        // Admin tags / feature blocks are server-owned; absent = untouched
        // (directory payloads for non-admins don't carry them).
        if (Array.isArray(su.adminTags)) existing.adminTags = su.adminTags
        if (Array.isArray(su.blockedFeatures)) existing.blockedFeatures = su.blockedFeatures
        continue
      }
      d.users.push(stubFrom(su))
    }
    // Drop any stub that duplicates a real local account (same server
    // uid): a self-stub poisons the uid map below, which once made the
    // signed-in user's own wallet/transactions vanish from their app.
    for (let i = d.users.length - 1; i >= 0; i--) {
      const u = d.users[i]
      if (u.stub && d.users.some(x => !x.stub && x.fbUid === u.id)) d.users.splice(i, 1)
    }
    // Prune server-known users absent from the full directory roster:
    // they were permanently deleted (here or on another device) and must
    // vanish from the panel now, not after logout/login. Never prune the
    // signed-in user or a local-only record (no fbUid, not a stub — e.g.
    // a registration whose bootstrap has not landed yet).
    const roster = new Set(users.map((su: any) => su.id))
    const gone = new Set<string>()
    for (const u of d.users) {
      if (u.id === userIdRef.current) continue
      const serverId = u.fbUid || (u.stub ? u.id : null)
      if (serverId && !roster.has(serverId)) { gone.add(u.id); gone.add(serverId) }
    }
    if (gone.size) pruneUserFromDb(d, gone)
  }
  const uidResolver = (d: DB) => {
    const m = new Map<string, string>()
    // Stubs first, real records last — a real account's id mapping always
    // wins over a directory stub of the same person.
    d.users.filter(u => u.stub).forEach(u => { m.set(u.id, u.id); if (u.fbUid) m.set(u.fbUid, u.id) })
    d.users.filter(u => !u.stub).forEach(u => { m.set(u.id, u.id); if (u.fbUid) m.set(u.fbUid, u.id) })
    return (s: string) => m.get(s) ?? s
  }
  // The signed-in user can end up with duplicate local records (a real
  // record plus a directory stub of themselves, or two real records from
  // re-logging in after clearing site data). Server rows must ALWAYS be
  // filed under the session record's id — filed under any duplicate's
  // id, the user's own wallet and transactions vanish from their pages
  // (balance flips to 0, history shows empty). Absorb every duplicate
  // of the session user and re-key its rows to the session id.
  const canonicalizeSelf = (d: DB, sessionId: string | null) => {
    if (!sessionId) return
    const me = d.users.find(u => u.id === sessionId)
    if (!me) return
    const mine = new Set<string>([sessionId])
    if (me.fbUid) mine.add(me.fbUid)
    d.users = d.users.filter(u => {
      if (u.id === sessionId) return true
      const samePerson = (u.fbUid && me.fbUid && u.fbUid === me.fbUid) || (u.email && me.email && u.email.toLowerCase() === me.email.toLowerCase())
      if (samePerson) { mine.add(u.id); if (u.fbUid) mine.add(u.fbUid); return false }
      return true
    })
    const rekey = (rows: any[]) => rows.forEach(r => { if (r && mine.has(r.userId)) r.userId = sessionId })
    rekey(d.wallets); rekey(d.txs); rekey(d.deposits); rekey(d.withdrawals); rekey(d.loans)
    rekey(d.stakes); rekey(d.notifications); rekey(d.earnStates); rekey(d.levelRequests); rekey(d.tickets)
    // Duplicate earnStates for the session user (optimistic local copy +
    // server-applied copy under a duplicate id, rekeyed to the same id)
    // made earnInfo() read the STALE first copy — points vanished and
    // claimed tasks reappeared after refresh. Keep exactly one: the
    // server-richest (points/promo/daily fields), then highest points.
    const mineEarn = d.earnStates.filter(x => x.userId === sessionId)
    if (mineEarn.length > 1) {
      const score = (x: any) => (x.promoTasks ? 4 : 0) + (x.dailyTasks ? 2 : 0) + (x.recentLedger ? 1 : 0)
      mineEarn.sort((a: any, b: any) => score(b) - score(a) || (b.points ?? 0) - (a.points ?? 0))
      d.earnStates = [...d.earnStates.filter(x => x.userId !== sessionId), mineEarn[0]]
    }
    for (const k of Object.keys(d.watchlist ?? {})) {
      if (k !== sessionId && mine.has(k)) {
        d.watchlist[sessionId] = [...new Set([...(d.watchlist[sessionId] ?? []), ...d.watchlist[k]])]
        delete d.watchlist[k]
      }
    }
  }
  // When a server ticket list replaces the local one, keep any optimistic
  // (pending) messages the server copy does not have yet — a state pull
  // that was generated before a send landed must not make the bubble
  // vanish. Confirmed messages share the client's id, so they dedupe.
  const mergeTicketMsgs = (local: SupportTicket[], server: any[]): any[] => server.map(st => {
    const lt = local.find(x => x.id === st.id)
    if (!lt) return st
    const ids = new Set((st.messages || []).map((m: any) => m.id))
    const extra = lt.messages.filter((m) => m.pending && !ids.has(m.id))
    return extra.length ? { ...st, messages: [...st.messages, ...extra].sort((a: any, b: any) => String(a.at).localeCompare(String(b.at))) } : st
  })
  const applyStateInto = (d: DB, localId: string, state: any) => {
    const resolve = uidResolver(d)
    const sw = { userId: localId, available: state.wallet.available, locked: state.wallet.locked, holdings: state.wallet.holdings || {} }
    const w = d.wallets.find(x => x.userId === localId)
    if (w) Object.assign(w, sw); else d.wallets.push(sw)
    const mine = (rows: any[]) => rows.map((r: any) => ({ ...r, userId: resolve(r.userId) }))
    // Own slices replace by id as well as by owner: a pending-queue merge
    // may have landed first with this user's row still keyed by server
    // uid, and keeping both copies would duplicate it in every list.
    const mergeOwn = (serverRows: any[], localRows: any[]) => {
      const m = mine(serverRows)
      const ids = new Set(m.map((r: any) => r.id))
      return [...m, ...localRows.filter((x: any) => x.userId !== localId && !ids.has(x.id))]
    }
    d.txs = mergeOwn(state.transactions, d.txs)
    d.deposits = mergeOwn(state.deposits, d.deposits)
    d.withdrawals = mergeOwn(state.withdrawals, d.withdrawals)
    d.loans = mergeOwn(state.loans, d.loans)
    d.stakes = mergeOwn(state.stakes, d.stakes)
    const lu = d.users.find(x => x.id === localId)
    if (lu && state.profile) {
      lu.role = state.profile.role; lu.level = state.profile.level; lu.status = state.profile.status
      if (state.profile.adminScope) lu.adminScope = state.profile.adminScope
      if (state.profile.kyc) lu.kyc = state.profile.kyc
      if (state.profile.kycDocType) { lu.kycDocType = state.profile.kycDocType; lu.kycDocNumber = state.profile.kycDocNumber; lu.kycSubmittedAt = state.profile.kycSubmittedAt }
      if (state.profile.phone !== undefined) lu.phone = state.profile.phone
      if (state.profile.email) lu.email = state.profile.email
      if (state.profile.emailVerified !== undefined) lu.emailVerified = state.profile.emailVerified
      // The server no longer returns pinHash (PINs verify via /v1/pin/verify);
      // purge any legacy local copy so it stops being persisted.
      lu.pinHash = ''
      lu.passwordHash = '' // Firebase is the password authority; nothing local to persist
      if (state.profile.referralCode) lu.referralCode = state.profile.referralCode
      if (state.profile.fullName || state.profile.name) lu.name = state.profile.fullName || state.profile.name
      if ('loanLimitOverride' in state.profile) { if (state.profile.loanLimitOverride === null || state.profile.loanLimitOverride === undefined) delete lu.loanLimitOverride; else lu.loanLimitOverride = state.profile.loanLimitOverride }
      if (state.profile.novaAddress) lu.novaAddress = state.profile.novaAddress
      if (state.profile.registrationCountry) lu.registrationCountry = state.profile.registrationCountry
      if (state.profile.appBonusAt) lu.appBonusAt = state.profile.appBonusAt
      if (state.profile.cardWishlistJoined !== undefined) {
        const ovr = wishlistOverrideRef.current
        // A join/leave that just landed wins over a state snapshot
        // generated before it (60s), so the Cards button never flips
        // back to 'joined' after leaving — re-join stays available.
        lu.cardWishlistJoined = ovr && Date.now() - ovr.at < 60000 ? ovr.joined : state.profile.cardWishlistJoined
      }
      if (state.profile.referralCount !== undefined) { lu.referralCount = state.profile.referralCount; lu.referralTotal = state.profile.referralTotal ?? state.profile.referralCount; lu.referralEarningsBdt = state.profile.referralEarningsBdt ?? 0; lu.hasDeposited = !!state.profile.hasDeposited; lu.depositTotalBdt = state.profile.depositTotalBdt ?? 0 }
      // Photo is server-authoritative including removal: a null/absent
      // photo in a real server state clears the local copy (this only
      // runs on an actual state response, never before first load).
      lu.photo = state.profile.photo || undefined
      if (!lu.fbUid) lu.fbUid = state.profile.id
    }
    if (Array.isArray(state.myReferrals)) d.myReferrals = state.myReferrals
    if (Array.isArray(state.referralLeaders)) d.referralLeaders = state.referralLeaders
    // Own linked payment methods are server-authoritative. One-time
    // migration: methods saved locally before the server sync existed are
    // uploaded once instead of being wiped by the empty server list.
    if (lu && Array.isArray(state.payMethods)) {
      if (state.payMethods.length || !(lu.payMethods?.length)) {
        lu.payMethods = state.payMethods
      } else if (!pmUploadTried.has(lu.id)) {
        pmUploadTried.add(lu.id)
        const mineLocal = [...(lu.payMethods ?? [])]
        void (async () => { for (const m of mineLocal) { try { await apiPost('/v1/paymethods/save', { type: m.type, label: m.label, detail: m.detail }) } catch { /* stays local; retried next session */ } } })()
      }
    }
    // Phase 3 slices: platform content is server-authoritative; own
    // tickets/level requests merge with any pre-migration local ones
    // (local-only chats stay readable; the server copy wins by id).
    if (state.content) {
      d.settings = { ...d.settings, ...state.content.settings }
      d.news = state.content.news
      d.banners = state.content.banners
      if (Array.isArray(state.content.levels) && state.content.levels.length) d.levels = state.content.levels
    }
    if (state.tickets) {
      const merged = mergeTicketMsgs(d.tickets, state.tickets)
      const serverIds = new Set(merged.map((t: any) => t.id))
      d.tickets = [...mine(merged), ...d.tickets.filter(t => t.userId === localId && !serverIds.has(t.id)), ...d.tickets.filter(t => t.userId !== localId)]
    }
    if (state.levelRequests) {
      const serverIds = new Set(state.levelRequests.map((r: any) => r.id))
      d.levelRequests = [...mine(state.levelRequests), ...d.levelRequests.filter(r => r.userId === localId && !serverIds.has(r.id)), ...d.levelRequests.filter(r => r.userId !== localId)]
    }
    if (state.notifications) {
      const serverById = new Map(state.notifications.map((n: any) => [n.id, n]))
      for (const n of d.notifications) { const sn: any = serverById.get(n.id); if (sn && n.userId === localId) n.read = !!sn.read }
      const have = new Set(d.notifications.map(n => n.id))
      const fresh = state.notifications.filter((n: any) => !have.has(n.id)).map((n: any) => ({ ...n, userId: localId }))
      if (fresh.length) d.notifications = [...fresh, ...d.notifications]
    }
    if (Array.isArray(state.sessions)) d.sessions = state.sessions
    // Earn counters are server-authoritative when present (state.earn):
    // check-in streak + today's claim counts + completed task ids replace
    // the optimistic local counters on every pull, so a second device (or
    // an admin reset) reconciles instead of showing stale availability.
    const se = state.earn ?? state.earnState
    if (se && typeof se === 'object') {
      const num = (...ks: string[]) => { for (const k of ks) if (typeof se[k] === 'number') return se[k]; return undefined }
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dhaka' })
      // One earnState per person, keyed by the session id: drop copies
      // filed under the server uid or a duplicate local id so a stale
      // copy can never shadow the server truth applied below.
      const serverId = state.profile?.id
      d.earnStates = d.earnStates.filter(x => x.userId === localId || (x.userId !== serverId && !d.users.some(u => u.id === x.userId && serverId && u.fbUid === serverId)))
      let es = d.earnStates.find(x => x.userId === localId)
      if (!es) { es = { userId: localId, day: today, lastCheckin: '', streak: 0, ads: 0, spins: 0, scratches: 0, tasksDone: [], quizDay: '' }; d.earnStates.push(es) }
      d.earnStates = [...d.earnStates.filter(x => x.userId !== localId), es]
      es.day = typeof se.day === 'string' ? se.day : today
      const streak = num('streak', 'checkinStreak', 'checkInStreak'); if (streak !== undefined) es.streak = streak
      if (typeof se.lastCheckin === 'string') es.lastCheckin = se.lastCheckin
      else if (typeof se.lastCheckIn === 'string') es.lastCheckin = se.lastCheckIn
      else if (se.checkedInToday === true || se.checkinClaimedToday === true) es.lastCheckin = today
      else if (se.checkedInToday === false || se.checkinClaimedToday === false) { if (es.lastCheckin === today) es.lastCheckin = '' }
      const ads = num('ads', 'adsToday', 'adClaims', 'adsClaimed'); if (ads !== undefined) es.ads = ads
      const spins = num('spins', 'spinsToday', 'spinClaims', 'spinsClaimed'); if (spins !== undefined) es.spins = spins
      const scratches = num('scratches', 'scratchesToday', 'scratchClaims', 'scratchesClaimed'); if (scratches !== undefined) es.scratches = scratches
      const tasks = se.tasksDone ?? se.completedTasks ?? se.completedTaskIds ?? se.taskIds
      if (Array.isArray(tasks)) es.tasksDone = tasks.filter((x: any) => typeof x === 'string')
      // Earn overhaul fields (points/pool/gating/promo/draw) — replaced
      // wholesale from the server payload on every pull.
      for (const k of ['points', 'pointsTotalEarned', 'pointsTotalConverted', 'pointsPerUsd', 'minConvertPts', 'fullRate', 'hasDeposit', 'reducedRatePct', 'convertRequiresDeposit', 'canConvert', 'pool', 'ad', 'promoTasks', 'dailyTasks', 'adTasks', 'draw', 'recentLedger'] as const) {
        if (se[k] !== undefined) (es as any)[k] = se[k]
      }
      if (typeof se.quizDay === 'string') es.quizDay = se.quizDay
      else if (se.quizPlayedToday === true || se.quizDoneToday === true || se.quizClaimedToday === true) es.quizDay = today
      else if (se.quizPlayedToday === false || se.quizDoneToday === false) { if (es.quizDay === today) es.quizDay = '' }
    }
    canonicalizeSelf(d, localId)
  }
  const applyOverviewInto = (d: DB, ov: any) => {
    mergeDirectoryInto(d, ov.users)
    const resolve = uidResolver(d)
    d.wallets = ov.users.map((u: any) => {
      const w = ov.wallets[u.id]
      return { userId: resolve(u.id), available: w?.available ?? 0, locked: w?.locked ?? 0, holdings: w?.holdings ?? {} }
    })
    const mapRows = (rows: any[]) => rows.map((r: any) => ({ ...r, userId: resolve(r.userId) }))
    // Lite action overviews omit heavy loan photos (base64 data URLs) —
    // carry over the copy already on screen so the Loans tab keeps them.
    const oldLoanPhotos = new Map(d.loans.map(l => [l.id, (l as any).photo as string | undefined]))
    d.txs = mapRows(ov.transactions); d.deposits = mapRows(ov.deposits); d.withdrawals = mapRows(ov.withdrawals)
    d.loans = mapRows(ov.loans); d.stakes = mapRows(ov.stakes)
    for (const l of d.loans) { const p = oldLoanPhotos.get(l.id); if (p && !(l as any).photo) (l as any).photo = p }
    // Final normalization: any row still keyed by a real user's server
    // uid is re-keyed to that user's local id, whatever the map said —
    // the signed-in user's own wallet and transactions must never end up
    // filed under an id their pages don't look up.
    const fix = (rows: any[]) => rows.map(r => {
      const real = d.users.find(x => !x.stub && x.fbUid && x.fbUid === r.userId)
      return real ? { ...r, userId: real.id } : r
    })
    d.wallets = fix(d.wallets); d.txs = fix(d.txs); d.deposits = fix(d.deposits)
    d.withdrawals = fix(d.withdrawals); d.loans = fix(d.loans); d.stakes = fix(d.stakes)
    // Phase 3 slices (admin view): all tickets + level requests, platform
    // content, and the crash-report list for the System Health tab.
    if (ov.content) {
      d.settings = { ...d.settings, ...ov.content.settings }
      d.news = ov.content.news
      d.banners = ov.content.banners
      if (Array.isArray(ov.content.levels) && ov.content.levels.length) d.levels = ov.content.levels
    }
    if (Array.isArray(ov.audit)) d.audit = ov.audit
    if (Array.isArray(ov.wishlist)) d.wishlist = fix(mapRows(ov.wishlist)).filter((w: any) => !wishlistRemovedRecently(w))
    if (ov.tickets) {
      const merged = mergeTicketMsgs(d.tickets, ov.tickets)
      const serverIds = new Set(merged.map((t: any) => t.id))
      const ownLocal = d.tickets.filter(t => t.userId === userIdRef.current && !serverIds.has(t.id))
      d.tickets = [...fix(mapRows(merged)), ...ownLocal]
    }
    if (ov.levelRequests) d.levelRequests = fix(mapRows(ov.levelRequests))
    if (ov.errors) setAdminErrors(ov.errors)
    // Optimistic admin decisions must not be flipped back by a stale
    // overview fetched before the decision landed: for 60s a locally
    // decided status wins over an incoming 'pending'; once the server
    // confirms a decided status, the record is dropped.
    const reconcileDecisions = (rows: any[]) => rows.map(r => {
      const rec = recentDecisionsRef.current.get(r.id)
      if (!rec) return r
      if (Date.now() - rec.at > 60000) { recentDecisionsRef.current.delete(r.id); return r }
      if (r.status === 'pending') return { ...r, status: rec.status }
      recentDecisionsRef.current.delete(r.id)
      return r
    })
    d.deposits = reconcileDecisions(d.deposits); d.withdrawals = reconcileDecisions(d.withdrawals)
    d.loans = reconcileDecisions(d.loans); d.levelRequests = reconcileDecisions(d.levelRequests)
    for (const u of d.users) {
      const key = 'kyc:' + u.id
      const rec = recentDecisionsRef.current.get(key)
      if (!rec) continue
      if (Date.now() - rec.at > 60000) { recentDecisionsRef.current.delete(key); continue }
      if (u.kyc !== rec.status) u.kyc = rec.status as User['kyc']
      else recentDecisionsRef.current.delete(key)
    }
    canonicalizeSelf(d, userIdRef.current)
  }
  // Pending-queue merge (GET /v1/admin/pending, finance/full admins): the
  // light, frequently-polled counterpart to the slow 60s overview, so a
  // new deposit/withdrawal/loan/level/KYC request reaches the Admin panel
  // within one 10s poll instead of waiting for the next overview. The
  // server pending set is the truth for PENDING rows: a local pending row
  // the server no longer lists was decided (or removed) elsewhere and is
  // dropped, server rows upsert by id, and decided history is kept as-is.
  // A row this admin just decided locally wins for 60s (recentDecisions),
  // exactly as in applyOverviewInto, so a pending snapshot generated
  // before the decision landed can't flip it back to 'pending'.
  const mergePendingInto = (d: DB, pending: any) => {
    if (!pending || typeof pending !== 'object') return
    const resolve = uidResolver(d)
    // Same fbUid fix as applyOverviewInto: a row still keyed by a real
    // user's server uid is re-keyed to that user's local id.
    const fixUserId = (r: any) => {
      const resolved = resolve(r.userId)
      const real = d.users.find(x => !x.stub && x.fbUid && x.fbUid === resolved)
      return real ? real.id : resolved
    }
    const decidedStatus = (id: string): string | null => {
      const rec = recentDecisionsRef.current.get(id)
      if (!rec) return null
      if (Date.now() - rec.at > 60000) { recentDecisionsRef.current.delete(id); return null }
      return rec.status
    }
    const mergeRows = (local: any[], serverRows: any) => {
      if (!Array.isArray(serverRows)) return local
      // Keep decided history (and any locally-decided row); drop local
      // pending rows absent from the server set.
      const serverIds = new Set(serverRows.map((r: any) => r.id))
      const kept = local.filter(r => r.status !== 'pending' || serverIds.has(r.id) || decidedStatus(r.id) !== null)
      const keptById = new Map(kept.map(r => [r.id, r]))
      const upserted = serverRows.map((r: any) => {
        const existing = keptById.get(r.id)
        const decided = decidedStatus(r.id)
        if (decided) {
          // Local decision wins over the server's still-pending snapshot.
          return existing && existing.status !== 'pending' ? existing : { ...r, userId: fixUserId(r), status: decided }
        }
        const merged: any = { ...r, userId: fixUserId(r) }
        // Pending rows may omit heavy fields the overview already gave
        // us (loan/KYC photos, deposit receipt) — keep the local copy.
        if (existing) {
          if (!merged.photo && existing.photo) merged.photo = existing.photo
          if (!merged.idPhoto && existing.idPhoto) merged.idPhoto = existing.idPhoto
          if (!merged.receipt && existing.receipt) merged.receipt = existing.receipt
        }
        return merged
      })
      const upsertIds = new Set(upserted.map((r: any) => r.id))
      const rest = kept.filter(r => !upsertIds.has(r.id)).map(r => {
        const decided = r.status === 'pending' ? decidedStatus(r.id) : null
        return decided ? { ...r, status: decided } : r
      })
      return [...upserted, ...rest].sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
    }
    d.deposits = mergeRows(d.deposits, pending.deposits)
    d.withdrawals = mergeRows(d.withdrawals, pending.withdrawals)
    d.loans = mergeRows(d.loans, pending.loans)
    d.levelRequests = mergeRows(d.levelRequests, pending.levelRequests)
    // KYC pending entries update the matching user record only — never
    // create one (the directory/overview own user creation; a user not
    // known locally yet arrives with the next directory pull).
    if (Array.isArray(pending.kyc)) {
      for (const k of pending.kyc) {
        if (!k?.userId) continue
        const target = d.users.find(x => x.fbUid && x.fbUid === k.userId) ?? d.users.find(x => x.id === k.userId)
        if (!target) continue
        // A KYC decision made locally in the last 60s wins over a
        // pending snapshot generated before it landed.
        if (decidedStatus('kyc:' + target.id) !== null || decidedStatus('kyc:' + k.userId) !== null) continue
        target.kyc = (k.status ?? 'pending') as User['kyc']
        if (k.docType) target.kycDocType = k.docType
        if (k.submittedAt) target.kycSubmittedAt = k.submittedAt
        if (k.docNumber) target.kycDocNumber = k.docNumber
        if (k.autoChecks) target.kycAutoChecks = k.autoChecks
      }
    }
    canonicalizeSelf(d, userIdRef.current)
  }
  // Support/content admins don't get the full overview; the server serves
  // them route-filtered slices via GET /v1/admin/scoped-data instead.
  const applyScopedInto = (d: DB, sd: any) => {
    const resolve = uidResolver(d)
    const mapRows = (rows: any[]) => rows.map((r: any) => ({ ...r, userId: resolve(r.userId) }))
    const tickets = sd?.tickets
    if (Array.isArray(tickets)) {
      const merged = mergeTicketMsgs(d.tickets, tickets)
      const ids = new Set(merged.map((t: any) => t.id))
      const ownLocal = d.tickets.filter(t => t.userId === userIdRef.current && !ids.has(t.id))
      d.tickets = [...mapRows(merged), ...ownLocal]
    }
    const wishlist = sd?.cardWishlist ?? sd?.wishlist
    if (Array.isArray(wishlist)) d.wishlist = mapRows(wishlist).filter((w: any) => !wishlistRemovedRecently(w))
    const auditLogs = sd?.auditLogs ?? sd?.audit
    if (Array.isArray(auditLogs)) d.audit = auditLogs
    if (Array.isArray(sd?.users)) mergeDirectoryInto(d, sd.users)
    canonicalizeSelf(d, userIdRef.current)
  }
  const applyMoneyResult = (r: any) => {
    if (!user) return
    // A response for a session that has since signed out / switched user
    // must not land in the new session's DB.
    if (userIdRef.current !== user.id) return
    if (r?.tickets) mutate(d => {
      const merged = mergeTicketMsgs(d.tickets, r.tickets)
      const resolve = uidResolver(d)
      const ids = new Set(merged.map((t: any) => t.id))
      d.tickets = [...merged.map((t: any) => ({ ...t, userId: resolve(t.userId) })), ...d.tickets.filter(t => !ids.has(t.id))]
    })
    if (r?.state?.emailPrefs) applyEmailPrefs(r.state.emailPrefs)
    if (r?.state) mutate(d => applyStateInto(d, user.id, r.state))
    if (r?.overview) mutate(d => applyOverviewInto(d, r.overview))
    const scoped = r?.scoped ?? r?.scopedData
    if (scoped) mutate(d => applyScopedInto(d, scoped))
  }
  // Re-pull the admin overview after a failed optimistic action, so the
  // panel snaps back to the server's truth.
  const resyncAdmin = async () => {
    const gen = sessionGenRef.current
    const uid = userIdRef.current
    const scope = dbRef.current.users.find(x => x.id === uid)?.adminScope ?? 'full'
    try {
      if (scope === 'support' || scope === 'content') {
        const sd = await apiGet('/v1/admin/scoped-data')
        if (sd && stillCurrent(gen, uid)) mutate(d => applyScopedInto(d, sd.scoped ?? sd.scopedData ?? sd))
      } else {
        const ov = await apiGet('/v1/admin/overview'); if (ov?.overview && stillCurrent(gen, uid)) mutate(d => applyOverviewInto(d, ov.overview))
      }
    } catch { /* keep local state / empty states, never crash */ }
  }
  const serverUidOf = (localId: string): string | null => {
    const u = dbRef.current.users.find(x => x.id === localId)
    return u?.fbUid ?? (u?.stub ? u.id : null)
  }
  const hydrateServer = async (u: User, opts?: { heavy?: boolean; force?: boolean }) => {
    // In-flight guard: overlapping pulls are dropped, never queued. A
    // forced pull (login, Admin open) supersedes one already running —
    // the sequence check below then discards the older responses.
    if (pullInFlightRef.current && !opts?.force) return
    const seq = ++pullSeqRef.current
    pullInFlightRef.current = true
    const isLatest = () => seq === pullSeqRef.current
    const heavy = opts?.heavy ?? true
    if (heavy) lastHeavyPullRef.current = Date.now()
    const gen = sessionGenRef.current
    // Every slice re-checks this immediately before its mutate: a pull
    // superseded by a forced one, or belonging to a signed-out/switched
    // session, applies nothing.
    const canApply = () => isLatest() && stillCurrent(gen, u.id)
    // Role/scope come from the LOCAL user record so the heavy slices and
    // the pending queue fire concurrently with /v1/state instead of
    // queueing behind it (state -> directory -> overview sequentially was
    // the slow account load). If the local record doesn't know the admin
    // role/scope yet, the state profile below triggers the missing fetch.
    const localScope = u.adminScope ?? 'full'
    const localScopedAdmin = u.role === 'admin' && (localScope === 'support' || localScope === 'content')
    const localFinanceAdmin = u.role === 'admin' && !localScopedAdmin
    // Each slice applies as it lands and fails in isolation: one slow or
    // failing endpoint never blocks or discards the others.
    const pullPending = async () => {
      const r = await apiGet('/v1/admin/pending').catch(() => null)
      if (r?.pending && canApply()) mutate(d => mergePendingInto(d, r.pending))
    }
    const pullDirectory = async () => {
      const dir = await apiGet('/v1/directory').catch(() => null)
      if (dir?.users && canApply()) mutate(d => mergeDirectoryInto(d, dir.users))
    }
    const pullOverview = async () => {
      const ov = await apiGet('/v1/admin/overview').catch(() => null)
      if (ov?.overview && canApply()) mutate(d => applyOverviewInto(d, ov.overview))
    }
    const pullScoped = async () => {
      // Scoped admins: tickets/wishlist/audit via scoped-data (the full
      // overview is finance/full only). Failure = empty states, no crash.
      const sd = await apiGet('/v1/admin/scoped-data').catch(() => null)
      if (sd && canApply()) mutate(d => applyScopedInto(d, sd.scoped ?? sd.scopedData ?? sd))
    }
    try {
      const jobs: Promise<void>[] = []
      // Heavy slices (60s cadence / forced pull): directory + admin
      // overview/scoped-data, fired now, in parallel with state.
      // Light poll: state only for regular users — directory/overview
      // stay on the 60s cadence, and send-money recipient lookup has its
      // own endpoint, so non-admins lose nothing between refreshes.
      if (heavy) {
        // Directory is admin-only on automatic pulls: regular users resolve
        // Send recipients via /v1/lookup (exact match), so pulling the
        // whole roster on every login/heavy pull was pure waste — and a
        // privacy surface. ensureDirectory() fetches it on demand.
        if (u.role === 'admin') jobs.push(pullDirectory())
        if (localScopedAdmin) jobs.push(pullScoped())
        else if (localFinanceAdmin) jobs.push(pullOverview())
      }
      // The pending queue is light, so finance/full admins fetch it on
      // EVERY pull — the 10s light poll and the Admin-open refresh
      // included — in parallel with state, never waiting on the slow
      // overview. A new pending request surfaces within one poll.
      if (localFinanceAdmin) jobs.push(pullPending())
      let st: any = null
      try {
        st = await apiGet('/v1/state')
      } catch (e: any) {
        // Saved session but the server profile was never bootstrapped: do not
        // sit in a broken app — drop back to the completion flow. ONLY when
        // this exact session is still the live one: a stale hydrate must
        // never kick a different/newer session out. (From the state
        // response only; the generation bump also makes every slice
        // already in flight above discard itself via canApply.)
        if (errCode(e) === 'profile_not_bootstrapped' && peekFirebase()?.auth.currentUser
          && isLatest() && gen === sessionGenRef.current && userIdRef.current === u.id) {
          bumpSessionGen()
          setPendingBootstrap({ email: u.email, username: u.username, name: u.name, phone: u.phone, needsPin: !u.pinHash, reason: 'profile_not_bootstrapped', pinHash: u.pinHash || undefined, fbUid: u.fbUid, localId: u.id })
          try { localStorage.removeItem(SESSION) } catch { /* ignore */ }
          setUserId(null); setLocked(false)
        }
        await Promise.allSettled(jobs)
        return
      }
      try {
        if (canApply()) {
          if (st?.state) { mutate(d => applyStateInto(d, u.id, st.state)); setHydrated(true) }
          if (st?.state?.emailPrefs) applyEmailPrefs(st.state.emailPrefs)
          // Fallback: the local record didn't know the admin role/scope
          // (fresh login, just promoted, scope changed server-side) —
          // the state profile is the truth, so fetch whichever admin
          // slice the upfront parallel batch missed.
          const role = st?.state?.profile?.role ?? u.role
          const scope = st?.state?.profile?.adminScope ?? u.adminScope ?? 'full'
          const stateScopedAdmin = role === 'admin' && (scope === 'support' || scope === 'content')
          const stateFinanceAdmin = role === 'admin' && !stateScopedAdmin
          if (stateFinanceAdmin && !localFinanceAdmin) {
            jobs.push(pullPending())
            if (heavy) { jobs.push(pullOverview()); jobs.push(pullDirectory()) }
          } else if (stateScopedAdmin && !localScopedAdmin && heavy) {
            jobs.push(pullScoped()); jobs.push(pullDirectory())
          }
        }
      } catch { /* offline: keep local state */ }
      await Promise.allSettled(jobs)
    } finally {
      if (isLatest()) pullInFlightRef.current = false
    }
  }
  // Forced full pull for moments that must not wait for the poll cadence
  // (Admin panel opening, after a database restore). Heavy + forced, so
  // state, directory, overview AND the pending queue all fire in
  // parallel — pending lands immediately, not after the slow overview.
  const refreshServer: Ctx['refreshServer'] = () => {
    const u = dbRef.current.users.find(x => x.id === userIdRef.current)
    if (u && !u.stub) void hydrateServer(u, { heavy: true, force: true })
  }
  const ensureDirectory: Ctx['ensureDirectory'] = () => {
    const u = dbRef.current.users.find(x => x.id === userIdRef.current)
    if (!u || u.stub) return Promise.resolve()
    if (directoryOnceRef.current?.uid === u.id) return directoryOnceRef.current.p
    const gen = sessionGenRef.current
    const p = (async () => {
      const dir = await apiGet('/v1/directory').catch(() => null)
      if (dir?.users && gen === sessionGenRef.current && userIdRef.current === u.id) {
        mutate(d => mergeDirectoryInto(d, dir.users))
      } else if (!dir?.users && directoryOnceRef.current?.uid === u.id) {
        directoryOnceRef.current = null // failed: a later call may retry
      }
    })()
    directoryOnceRef.current = { uid: u.id, p }
    return p
  }
  const notifySelf = (title: string, body: string, kind: any, link?: string) => {
    if (user) mutate(d => notify(d, user.id, title, body, kind, link))
  }
  // ---- Server freshness: pull the server state when the app boots with a
  // saved session, whenever it returns to the foreground, and every 10s
  // while open and VISIBLE — so money other people send appears within
  // seconds, on its own, without logging out and back in. Hidden tabs are
  // skipped entirely (the visibilitychange handler pulls on return). The
  // 10s poll re-pulls /v1/state (plus /v1/admin/pending for finance/full
  // admins); directory + admin overview refresh at most every 60s.
  // Firebase restores its own session asynchronously
  // after a cold start, so also pull when it reports one.
  const hydrateRef = useRef(hydrateServer); hydrateRef.current = hydrateServer
  useEffect(() => {
    if (!userId) return
    const pull = () => {
      if (lockedRef.current) return
      if (document.visibilityState !== 'visible') return
      const u = dbRef.current.users.find(x => x.id === userIdRef.current)
      if (u && !u.stub) void hydrateRef.current(u, { heavy: Date.now() - lastHeavyPullRef.current >= 60000 })
    }
    pull()
    const iv = setInterval(pull, 10000)
    const onVis = () => { if (document.visibilityState === 'visible') pull() }
    document.addEventListener('visibilitychange', onVis)
    window.addEventListener('focus', pull)
    // Firebase loads lazily: subscribe once it arrives, and never subscribe
    // at all if this effect was already cleaned up (logout / lock change).
    let cancelled = false
    let unsub: (() => void) | undefined
    void loadFirebase()
      .then(fb => { if (!cancelled) unsub = fb.onAuthStateChanged(fb.auth, fbUser => { if (fbUser) pull() }) })
      .catch(() => {})
    return () => { cancelled = true; clearInterval(iv); document.removeEventListener('visibilitychange', onVis); window.removeEventListener('focus', pull); unsub?.() }
  }, [userId, locked])
  // ---- Stake maturity: notify ONCE when a fixed-term stake reaches its term ----
  useEffect(() => {
    if (!userId) return
    const due = db.stakes.filter(st => st.userId === userId && st.status === 'active' && st.termDays > 0 && !st.maturedNotified && Date.now() >= new Date(st.startAt).getTime() + st.termDays * 86_400_000)
    if (!due.length) return
    mutate(d => {
      due.forEach(x => {
        const st = d.stakes.find(y => y.id === x.id); if (!st || st.maturedNotified) return
        st.maturedNotified = true
        const interest = Math.round(st.amount * st.apy / 100 * st.termDays / 365)
        notify(d, userId, '🎉 Stake matured', 'Your ' + st.termDays + '-day stake of ' + fmtMoney(st.amount) + ' has matured (interest ≈ ' + fmtMoney(interest) + '). You can unstake it now from Earn.', 'earn', '/earn')
      })
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, db.stakes])
  // ---- Security: failed-attempt lockout (5 fails → 5-minute lock) + validation ----
  const MAX_FAILS = 5
  const LOCK_MS = 5 * 60 * 1000
  const lockError = (id: string): string | null => {
    const left = (dbRef.current.sec?.[id]?.lockedUntil ?? 0) - Date.now()
    return left > 0 ? 'Too many failed attempts. This account is locked for ' + Math.ceil(left / 60000) + ' more minute(s). Please try again later.' : null
  }
  const recordFail = (id: string, base: string): string => {
    const fails = (dbRef.current.sec?.[id]?.fails ?? 0) + 1
    const locking = fails >= MAX_FAILS
    mutate(d => {
      if (!d.sec) d.sec = {}
      d.sec[id] = locking ? { fails: 0, lockedUntil: Date.now() + LOCK_MS } : { fails, lockedUntil: 0 }
      if (locking) notify(d, id, '🔒 Account temporarily locked', 'Too many wrong password/PIN attempts. Sign-in and PIN actions are locked for 5 minutes.', 'security')
    })
    return locking ? 'Too many failed attempts. This account is now locked for 5 minutes.' : base + ' (' + (MAX_FAILS - fails) + ' attempt(s) left before a 5-minute lock)'
  }
  const recordSuccess = (id: string) => mutate(d => { if (d.sec?.[id]) d.sec[id] = { fails: 0, lockedUntil: 0 } })
  const MAX_AMOUNT = 100000000
  const badAmount = (n: number) => !Number.isFinite(n) || n <= 0 || n > MAX_AMOUNT
  const badQty = (n: number) => !Number.isFinite(n) || n <= 0

  const levelDefOf = (u: User) => dbRef.current.levels.find(l => l.level === (u.level ?? 1))
  const outgoingSum = (userId: string, period: 'day' | 'month') => {
    const now = new Date()
    return dbRef.current.txs.filter(tx => {
      if (tx.userId !== userId || !['send', 'cash_out', 'direct_withdraw'].includes(tx.category)) return false
      if (!['completed', 'pending', 'processing', 'approved'].includes(tx.status)) return false
      const d = new Date(tx.createdAt)
      return period === 'day' ? d.toDateString() === now.toDateString() : (d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear())
    }).reduce((a, tx) => a + tx.amount, 0)
  }
  const limitError = (u: User, amount: number): string | null => {
    const def = levelDefOf(u); if (!def) return null
    const day = outgoingSum(u.id, 'day')
    if (day + amount > def.dailyLimit) return 'Daily limit exceeded — Level ' + u.level + ' allows ' + fmtMoney(def.dailyLimit) + '/day and you have already used ' + fmtMoney(day) + ' today.'
    const mon = outgoingSum(u.id, 'month')
    if (mon + amount > def.monthlyLimit) return 'Monthly limit exceeded — Level ' + u.level + ' allows ' + fmtMoney(def.monthlyLimit) + '/month and you have already used ' + fmtMoney(mon) + ' this month.'
    return null
  }
  // Sign-in is owned by Firebase Auth (Phase 1 of the backend integration).
  // Accounts created before Firebase existed (the seeded demo accounts and
  // any locally-registered ones) are migrated into Firebase automatically on
  // their first successful sign-in. The local profile still drives the app
  // until the data phase moves server-side; a successful Firebase sign-in
  // also re-syncs the local password copy so lock-screen unlock stays right.
  const login: Ctx['login'] = async (idOrEmail, password) => {
    // New identity generation: any background sync from a previous
    // session is stale from this moment on.
    const gen = bumpSessionGen()
    const prevUid = userIdRef.current
    const u = dbRef.current.users.find(x => !x.stub && (x.email === idOrEmail || x.username === idOrEmail))
    if (!u) {
      // Cross-device sign-in: the account exists on the server but this
      // device has no local profile yet. Authenticate with Firebase, then
      // rebuild the local profile from /v1/me and hydrate money from D1.
      if (!idOrEmail.includes('@')) return 'No account found for that email / username.'
      try {
        const fb = await loadFirebase()
        const cred = await fb.signInWithEmailAndPassword(fb.auth, idOrEmail, password)
        const token = await cred.user.getIdToken()
        const me = await apiMe(token)
        if (me === ME_UNREACHABLE) {
          // Server unreachable is NOT "no profile": never route to the
          // setup-completion flow (or into the app) on a network failure.
          await fb.signOut(fb.auth).catch(() => {})
          return NETWORK_ERROR_MESSAGE
        }
        if (!stillCurrent(gen)) return 'Sign-in was interrupted. Please log in again.'
        if (!me?.user) {
          // Firebase account exists but no server profile was ever created
          // (registration interrupted before bootstrap). Don't enter a
          // broken app — collect the missing details + email OTP instead.
          setPendingBootstrap({ email: idOrEmail, username: '', name: '', phone: '', needsPin: true, reason: 'profile_not_bootstrapped', fbUid: cred.user.uid })
          return 'bootstrap_incomplete'
        }
        if (me.user.status === 'suspended') { await fb.signOut(fb.auth).catch(() => {}); return 'This account is suspended. Contact support.' }
        const nu: User = {
          id: uid('USR'), fbUid: cred.user.uid, name: me.user.fullName || me.user.username, username: me.user.username,
          email: me.user.email, phone: me.user.phone || '', passwordHash: '', pinHash: '', novaAddress: me.user.novaAddress || '',
          role: me.user.role, status: me.user.status, kyc: 'unverified', referralCode: me.user.referralCode || '',
          referredBy: null, twoFA: false, level: me.user.level || 1, language: 'en',
          createdAt: nowISO(), lastLogin: nowISO(), sessions: [{ id: 's1', device: 'Android · Chrome', at: nowISO(), current: true }],
        }
        mutate(d => { d.users.push(nu); d.wallets.push({ userId: nu.id, available: 0, locked: 0, holdings: {} }) })
        // Bootstrap too (not just hydrate): this is what registers the
        // device session server-side and fills the PBKDF2 PIN verifier.
        // Awaited: a profile_not_bootstrapped / username_taken /
        // registration_closed result routes to the completion flow
        // instead of entering a half-set-up account. A transient failure
        // still enters the app and re-bootstraps in the background.
        const sync = await syncServerProfile(token, nu, gen, prevUid)
        if (sync === 'bootstrap_incomplete') return 'bootstrap_incomplete'
        if (!stillCurrent(gen, nu.id, prevUid)) return 'Sign-in was interrupted. Please log in again.'
        localStorage.setItem(SESSION, nu.id); setUserId(nu.id); setLocked(false)
        return null
      } catch (e: any) {
        const code = e?.code || ''
        if (code === 'auth/invalid-credential' || code === 'auth/user-not-found' || code === 'auth/wrong-password') return 'Invalid email or password.'
        if (code === 'auth/network-request-failed') return 'Could not reach the authentication server. Check your connection and try again.'
        if (code === 'auth/too-many-requests') return 'Too many failed attempts. Please wait a few minutes and try again.'
        if (!code) return NETWORK_ERROR_MESSAGE // e.g. the Firebase chunk itself failed to download
        return 'No account found for that email / username.'
      }
    }
    const lk = lockError(u.id); if (lk) return lk
    if (u.status === 'suspended') return 'This account is suspended. Contact support.'
    // Legacy pre-Firebase accounts may still carry a local FNV hash from
    // before Firebase existed. It is used ONLY to authorize the one-time
    // migration into Firebase below, and is wiped on success — Firebase
    // is the password authority, and the app is never entered without a
    // Firebase success.
    const legacyMatch = !!u.passwordHash && u.passwordHash === hashSecret(password)
    let idToken: string | null = null
    let fbUid: string | null = null
    try {
      const fb = await loadFirebase()
      const cred = await fb.signInWithEmailAndPassword(fb.auth, u.email, password)
      fbUid = cred.user.uid
      idToken = await cred.user.getIdToken()
    } catch (e: any) {
      const code = e?.code || ''
      if (code === 'auth/invalid-credential' || code === 'auth/user-not-found' || code === 'auth/wrong-password') {
        if (!legacyMatch) return recordFail(u.id, 'Wrong password. Please try again.')
        // First sign-in of a pre-Firebase account: migrate it into
        // Firebase (this createUser success IS the Firebase success).
        try {
          const fb = await loadFirebase()
          const cred = await fb.createUserWithEmailAndPassword(fb.auth, u.email, password)
          fbUid = cred.user.uid
          idToken = await cred.user.getIdToken()
        } catch (e2: any) {
          const code2 = e2?.code || ''
          if (code2 === 'auth/network-request-failed') return 'Could not reach the authentication server. Check your connection and try again.'
          if (code2 === 'auth/email-already-in-use') {
            // Firebase already holds this email with a DIFFERENT password
            // (e.g. it was reset on the server): the local copy must not
            // let anyone in. Guide to Forgot password instead.
            return recordFail(u.id, 'Your password could not be verified. Please tap "Forgot password?" to reset it, then log in with your new password.')
          }
          if (code2 === 'auth/weak-password') return 'Your old password is too short for the current sign-in system. Please tap "Forgot password?" to set a new password (at least 6 characters), then log in.'
          return 'Sign-in failed. Please try again.'
        }
      } else if (code === 'auth/too-many-requests') {
        return 'Too many failed attempts. Please wait a few minutes and try again.'
      } else if (code === 'auth/network-request-failed') {
        return 'Could not reach the authentication server. Check your connection and try again.'
      } else if (code === 'auth/unauthorized-domain') {
        return 'This website domain is not authorized for sign-in yet.'
      } else {
        return 'Sign-in failed. Please try again.'
      }
    }
    if (!idToken || !fbUid) return 'Sign-in failed. Please try again.'
    if (!stillCurrent(gen, u.id, prevUid)) return 'Sign-in was interrupted. Please log in again.'
    recordSuccess(u.id)
    mutate(d => { const du = d.users.find(x => x.id === u.id)!; du.passwordHash = ''; du.lastLogin = nowISO(); du.fbUid = fbUid! })
    try { localStorage.setItem('nw.lastLoginAt', String(Date.now())) } catch { /* ignore */ }
    const sync = await syncServerProfile(idToken, { ...u, passwordHash: '', fbUid }, gen, prevUid)
    if (sync === 'bootstrap_incomplete') return 'bootstrap_incomplete'
    if (!stillCurrent(gen, u.id, prevUid)) return 'Sign-in was interrupted. Please log in again.'
    localStorage.setItem(SESSION, u.id); setUserId(u.id); setLocked(false)
    return null
  }
  // After a Firebase sign-in: make sure the D1 rows exist (bootstrap), then
  // hydrate balances/transactions from the server — D1 is the source of
  // truth, including the role (promoting a user in D1 takes effect here).
  const BOOT_BLOCK_CODES = ['profile_not_bootstrapped', 'username_taken', 'registration_closed', 'verify_required', 'email_verification_required']
  // Transient bootstrap failure (network/5xx): the user still enters the
  // app, and bootstrap retries in the background with backoff. Only if
  // every retry fails does a toast appear. A setup-block code surfacing
  // on a retry routes this exact session to the completion flow.
  const scheduleBootstrapRetry = (u: User, gen: number) => {
    const delays = [5000, 15000, 45000]
    const attempt = (i: number) => {
      setTimeout(async () => {
        if (!stillCurrent(gen, u.id)) return
        const token = await authToken()
        if (!token || !stillCurrent(gen, u.id)) return
        try {
          const r = await apiBootstrap(token, { username: u.username, fullName: u.name, ...(u.pinHash ? { pinHash: u.pinHash } : {}), phone: u.phone, sessionId: storedSessionId(), deviceLabel: deviceLabel() })
          if (!stillCurrent(gen, u.id)) return
          saveSessionId(r)
          if (r?.state) mutate(d => applyStateInto(d, u.id, r.state))
          void hydrateServer(u, { heavy: true, force: true })
        } catch (e: any) {
          if (!stillCurrent(gen, u.id)) return
          if (BOOT_BLOCK_CODES.includes(errCode(e)) && userIdRef.current === u.id) {
            bumpSessionGen()
            setPendingBootstrap({ email: u.email, username: u.username, name: u.name, phone: u.phone, needsPin: !u.pinHash, reason: errCode(e), pinHash: u.pinHash || undefined, fbUid: u.fbUid, localId: u.id })
            try { localStorage.removeItem(SESSION) } catch { /* ignore */ }
            setUserId(null); setLocked(false)
            return
          }
          if (i + 1 < delays.length) attempt(i + 1)
          else toast({ kind: 'error', title: 'Wallet setup did not finish', body: (e?.message || NETWORK_ERROR_MESSAGE) + ' Some features may not work until you log in again.' })
        }
      }, delays[i])
    }
    attempt(0)
  }
  const syncServerProfile = async (token: string, u: User, gen: number = sessionGenRef.current, allowUid?: string | null): Promise<'ok' | 'bootstrap_incomplete'> => {
    try {
      // Only send pinHash when this device actually holds one (legacy local
      // account); an empty value must never overwrite the server PIN.
      const r = await apiBootstrap(token, { username: u.username, fullName: u.name, ...(u.pinHash ? { pinHash: u.pinHash } : {}), phone: u.phone, sessionId: storedSessionId(), deviceLabel: deviceLabel() })
      if (!stillCurrent(gen, u.id, allowUid)) return 'ok'
      saveSessionId(r)
      const code = r?.user?.referralCode || r?.referralCode || r?.state?.profile?.referralCode
      if (code) mutate(d => { const du = d.users.find(x => x.id === u.id); if (du) du.referralCode = code })
      // Bootstrap already returns the full state — apply it now so the
      // balance is correct the moment the user lands on Home.
      if (r?.state) mutate(d => applyStateInto(d, u.id, r.state))
    } catch (e: any) {
      if (BOOT_BLOCK_CODES.includes(errCode(e))) {
        if (stillCurrent(gen, u.id, allowUid)) setPendingBootstrap({ email: u.email, username: u.username, name: u.name, phone: u.phone, needsPin: !u.pinHash, reason: errCode(e), pinHash: u.pinHash || undefined, fbUid: u.fbUid, localId: u.id })
        return 'bootstrap_incomplete'
      }
      // Transient failure: enter the app now, re-bootstrap in the
      // background, toast only if it keeps failing.
      if (stillCurrent(gen, u.id, allowUid)) scheduleBootstrapRetry(u, gen)
      return 'ok'
    }
    // Enter the app NOW; directory/overview hydration (the slow part,
    // especially the admin overview) finishes in the background and the
    // periodic pull keeps it fresh. Login must never hang on it.
    void hydrateServer(u, { heavy: true, force: true })
    return 'ok'
  }
  // Finish an interrupted registration: fresh email-OTP verifyGrant +
  // bootstrap (the server heal path), then enter the app.
  const completeBootstrap: Ctx['completeBootstrap'] = async (p) => {
    const pend = pendingBootstrap
    if (!pend) return 'No setup is pending. Please log in again.'
    if (!/^[a-zA-Z0-9_.]{3,24}$/.test(p.username.trim())) return 'Username must be 3–24 characters: letters, numbers, dot or underscore only.'
    if (p.name.trim().length < 3) return 'Enter your full name.'
    const pinHash = pend.pinHash || (p.pin && /^\d{4}$/.test(p.pin) ? hashSecret(p.pin) : '')
    if (!pinHash) return 'Set a 4-digit transaction PIN to finish setup.'
    const token = await authToken()
    if (!token) return 'Your sign-in expired. Please log in again to finish setup.'
    let r: any
    try {
      r = await apiBootstrap(token, { username: p.username.trim().toLowerCase(), fullName: p.name.trim(), pinHash, phone: p.phone.trim(), sessionId: storedSessionId(), deviceLabel: deviceLabel(), verifyGrant: p.verifyGrant })
    } catch (e: any) {
      const code = errCode(e)
      if (code === 'username_taken') { setPendingBootstrap({ ...pend, username: p.username.trim().toLowerCase(), reason: code }); return 'That username is already taken — please choose a different username below and try again.' }
      if (code === 'registration_closed') { setPendingBootstrap({ ...pend, reason: code }); return 'New registrations are currently closed, so setup cannot be finished right now. Please contact support.' }
      return e?.message || 'Setup could not be finished. Please try again.'
    }
    saveSessionId(r)
    const refCode = r?.user?.referralCode || r?.referralCode || r?.state?.profile?.referralCode
    let localId = pend.localId
    mutate(d => {
      let du = d.users.find(x => x.id === pend.localId) ?? d.users.find(x => pend.fbUid && x.fbUid === pend.fbUid) ?? d.users.find(x => x.email === pend.email)
      if (!du) {
        du = { id: uid('USR'), fbUid: pend.fbUid, name: p.name.trim(), username: p.username.trim().toLowerCase(), email: pend.email, phone: p.phone.trim(), passwordHash: '', pinHash: '', role: 'user', status: 'active', kyc: 'unverified', level: 1, referralCode: refCode || '', referredBy: null, twoFA: false, language: langPref, createdAt: nowISO(), lastLogin: nowISO(), sessions: [{ id: rid(), device: deviceLabel(), at: nowISO(), current: true }] }
        d.users.push(du); d.wallets.push({ userId: du.id, available: 0, locked: 0, holdings: {} })
      } else {
        du.username = p.username.trim().toLowerCase(); du.name = p.name.trim(); du.phone = p.phone.trim(); du.pinHash = ''; du.passwordHash = ''; du.lastLogin = nowISO()
        if (pend.fbUid) du.fbUid = pend.fbUid
        if (refCode) du.referralCode = refCode
      }
      localId = du.id
    })
    setPendingBootstrap(null)
    bumpSessionGen()
    if (localId) { localStorage.setItem(SESSION, localId); setUserId(localId); setLocked(false) }
    const me = dbRef.current.users.find(x => x.id === localId)
    if (me) void hydrateServer(me, { heavy: true, force: true })
    return null
  }
  const cancelBootstrap: Ctx['cancelBootstrap'] = () => {
    bumpSessionGen()
    setPendingBootstrap(null)
    fbSignOutLazy()
  }
  // ---- Device quick login: PIN + fingerprint (WebAuthn), stored ONLY on this device ----
  const pinKey = (id: string) => 'nova.loginpin.' + id
  const fpKey = (id: string) => 'nova.webauthn.' + id
  const appInstalled = window.matchMedia?.('(display-mode: standalone)').matches || (navigator as any).standalone === true
  const devicePinSet = !!userId && !!localStorage.getItem(pinKey(userId))
  const fingerprintSet = !!userId && !!localStorage.getItem(fpKey(userId))
  const b64url = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const fromB64url = (s: string) => { const b = atob(s.replace(/-/g, '+').replace(/_/g, '/')); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u.buffer }
  // Device login PIN is stored as a salted PBKDF2 verifier
  // (pbkdf2$<iterations>$<salt b64>$<hash b64>), never the PIN itself.
  // PINs stored by older builds (legacy FNV hash) still verify once and
  // are migrated to PBKDF2 on that successful unlock.
  const PBKDF2_ITERATIONS = 150000
  const b64 = (buf: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(buf as ArrayBuffer)))
  const unb64 = (v: string) => Uint8Array.from(atob(v), c => c.charCodeAt(0))
  const derivePinVerifier = async (pin: string, salt: Uint8Array, iterations: number): Promise<string> => {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits'])
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations }, key, 256)
    return b64(bits)
  }
  const makePinVerifier = async (pin: string): Promise<string> => {
    const salt = crypto.getRandomValues(new Uint8Array(16))
    return 'pbkdf2$' + PBKDF2_ITERATIONS + '$' + b64(salt) + '$' + (await derivePinVerifier(pin, salt, PBKDF2_ITERATIONS))
  }
  const setDevicePin: Ctx['setDevicePin'] = async (pin) => {
    if (!user) return 'Not signed in'
    if (!/^\d{4}$/.test(pin)) return 'Login PIN must be exactly 4 digits.'
    const uidAtStart = user.id
    try {
      const verifier = crypto.subtle ? await makePinVerifier(pin) : hashSecret(pin)
      if (userIdRef.current !== uidAtStart) return 'Not signed in'
      localStorage.setItem(pinKey(uidAtStart), verifier); setQuickTick(x => x + 1)
    } catch { return 'Could not save the login PIN on this device. Please try again.' }
    mutate(d => notify(d, uidAtStart, 'Login PIN set', 'Quick unlock with a device PIN is now on for this device. It only unlocks this device — it is not your account password.', 'security'))
    return null
  }
  const clearDevicePin = () => { if (!userId) return; localStorage.removeItem(pinKey(userId)); setQuickTick(x => x + 1) }
  const clearFingerprint = () => { if (!userId) return; localStorage.removeItem(fpKey(userId)); setQuickTick(x => x + 1) }
  const setupFingerprint: Ctx['setupFingerprint'] = async () => {
    if (!user) return 'Not signed in'
    if (!appInstalled) return 'Fingerprint unlock needs the installed app. Install NovaWallet first (Profile \u2192 Install App), open the installed app, then set it up here.'
    if (!window.PublicKeyCredential) return 'This device or browser does not support fingerprint unlock.'
    try {
      const cred = await navigator.credentials.create({ publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rp: { name: 'NovaWallet', id: location.hostname },
        user: { id: new TextEncoder().encode(user.id), name: user.email, displayName: user.name },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required' },
        timeout: 60000,
      } } as any) as PublicKeyCredential | null
      if (!cred) return 'Fingerprint setup was cancelled.'
      localStorage.setItem(fpKey(user.id), b64url(cred.rawId)); setQuickTick(x => x + 1)
      mutate(d => notify(d, user.id, 'Fingerprint unlock on', 'Fingerprint now unlocks the app on this device only. It does not sign you in and never replaces your account password.', 'security'))
      return null
    } catch { return 'Fingerprint setup failed or was cancelled. Please try again.' }
  }
  const unlockWithPin: Ctx['unlockWithPin'] = async (pin) => {
    if (!user) return 'Not signed in'
    const lk = lockError(user.id); if (lk) return lk
    const stored = localStorage.getItem(pinKey(user.id))
    if (!stored) return 'No login PIN is set on this device.'
    const uidAtStart = user.id
    let ok = false
    let legacy = false
    if (stored.startsWith('pbkdf2$')) {
      const [, iterStr, saltB64, hashB64] = stored.split('$')
      try { ok = !!crypto.subtle && (await derivePinVerifier(pin, unb64(saltB64), Number(iterStr) || PBKDF2_ITERATIONS)) === hashB64 } catch { ok = false }
    } else {
      legacy = true
      ok = hashSecret(pin) === stored
    }
    if (!ok) return recordFail(uidAtStart, 'Incorrect login PIN.')
    if (userIdRef.current !== uidAtStart) return 'Not signed in'
    // Migrate a legacy-stored PIN to the salted PBKDF2 verifier.
    if (legacy && crypto.subtle) { try { localStorage.setItem(pinKey(uidAtStart), await makePinVerifier(pin)) } catch { /* keep legacy; retried next unlock */ } }
    recordSuccess(uidAtStart); lastActiveRef.current = Date.now(); setLocked(false)
    return null
  }
  const unlockWithFingerprint: Ctx['unlockWithFingerprint'] = async () => {
    if (!user) return 'Not signed in'
    const credId = localStorage.getItem(fpKey(user.id))
    if (!credId) return 'Fingerprint is not set up on this device.'
    try {
      const assertion = await navigator.credentials.get({ publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rpId: location.hostname,
        allowCredentials: [{ type: 'public-key', id: fromB64url(credId) }],
        userVerification: 'required',
        timeout: 60000,
      } } as any)
      if (!assertion) return 'Fingerprint verification was cancelled.'
      lastActiveRef.current = Date.now(); setLocked(false)
      return null
    } catch { return 'Fingerprint verification failed or was cancelled.' }
  }
  const unlockWithPassword: Ctx['unlockWithPassword'] = async (password) => {
    if (!user) return 'Not signed in'
    const lk = lockError(user.id); if (lk) return lk
    const uidAtStart = user.id
    const gen = sessionGenRef.current
    // No local password hash is kept anymore: unlocking re-authenticates
    // against Firebase with the signed-in user's email.
    const fb = await loadFirebase().catch(() => null)
    if (!fb) return NETWORK_ERROR_MESSAGE
    try {
      const cred = await fb.signInWithEmailAndPassword(fb.auth, user.email, password)
      if (user.fbUid && cred.user.uid !== user.fbUid) return recordFail(uidAtStart, 'Wrong password. Please try again.')
    } catch (e: any) {
      const code = e?.code || ''
      if (code === 'auth/network-request-failed') return NETWORK_ERROR_MESSAGE
      if (code === 'auth/too-many-requests') return 'Too many failed attempts. Please wait a few minutes and try again.'
      return recordFail(uidAtStart, 'Wrong password. Please try again.')
    }
    if (!stillCurrent(gen, uidAtStart) || userIdRef.current !== uidAtStart) return 'Not signed in'
    recordSuccess(uidAtStart)
    mutate(d => { const du = d.users.find(x => x.id === uidAtStart); if (du) du.passwordHash = '' })
    lastActiveRef.current = Date.now(); setLocked(false)
    return null
  }
  const lockNow = () => { lastActiveRef.current = Date.now(); setLocked(true) }
  const signOut = () => {
    if (signingOutRef.current) return
    signingOutRef.current = true
    void (async () => {
      // Best-effort: revoke THIS device's server session before the local
      // wipe / Firebase sign-out, so the session cannot be replayed after
      // sign-out. Short timeout, failure ignored — sign-out never blocks
      // on the network (the request may still land after we move on).
      try {
        const sessionId = storedSessionId()
        await Promise.race([
          apiPost('/v1/sessions/revoke-self', sessionId ? { sessionId } : {}),
          new Promise(resolve => setTimeout(resolve, 1500)),
        ])
      } catch { /* ignore: local sign-out proceeds regardless */ }
      finishSignOut()
    })()
  }
  const finishSignOut = () => {
    signingOutRef.current = false
    pinResetGrantRef.current = null
    // Clear the local DB and device session id: the next person on this
    // device must not inherit balances/history, and the server session
    // registration starts fresh at the next login. Theme/language stay.
    // The generation bump makes every in-flight background sync stale,
    // and device quick-unlock verifiers (PIN + fingerprint) are removed
    // so they can never unlock a later session on this device.
    bumpSessionGen()
    idemCacheRef.current.clear()
    setLocked(false); setPendingBootstrap(null)
    try {
      localStorage.removeItem(SESSION); localStorage.removeItem('nova.sessionId')
      localStorage.removeItem(LOCKFLAG); localStorage.removeItem(LASTSEEN); localStorage.removeItem(KEY)
      for (const k of Object.keys(localStorage)) {
        if (k.startsWith('nw.adPending.') || k.startsWith('nova.loginpin.') || k.startsWith('nova.webauthn.')) localStorage.removeItem(k)
      }
    } catch { /* ignore */ }
    suppressPersistRef.current = true
    // Cancel any debounced persist still queued from before the wipe —
    // flushing it would write the signed-out DB back into cleared storage.
    if (persistTimerRef.current) { clearTimeout(persistTimerRef.current); persistTimerRef.current = null }
    persistPendingRef.current = null
    const fresh = seedDB(); dbRef.current = fresh; setDb(fresh)
    setUserId(null); setAdminErrors([])
    fbSignOutLazy()
  }
  // Password reset is server-only. There is NO local/demo OTP: codes are
  // generated and emailed by the Worker, only the newest code is valid,
  // and an unreachable API is an honest network error — a code is never
  // generated or shown on this device.
  const requestEmailOtp: Ctx['requestEmailOtp'] = async (email) => {
    try {
      const r = await publicPost('/v1/password/request-otp', { email: email.trim().toLowerCase() })
      if (!r.emailed) {
        // Server answered but did not email a code (e.g. email delivery
        // not configured): say so honestly instead of faking a code.
        return { error: 'Email codes are not available right now. Please use the PIN method, or contact support.', emailed: false, waitSeconds: 0 }
      }
      return { error: null, emailed: true, waitSeconds: Number(r.waitSeconds || 0) }
    } catch (e: any) {
      if (['account_not_on_server', 'account_not_found', 'user_not_found', 'not_found'].includes(errCode(e))) {
        return { error: 'Account not found. Check the email address and try again.', emailed: false, waitSeconds: 0 }
      }
      return { error: e.message || NETWORK_ERROR_MESSAGE, emailed: false, waitSeconds: 0 }
    }
  }
  const verifyEmailOtp: Ctx['verifyEmailOtp'] = async (email, code) => {
    try {
      const r = await publicPost('/v1/password/verify-otp', { email: email.trim().toLowerCase(), code })
      return { error: null, grant: r.grant as string }
    } catch (e: any) {
      return { error: e.message || 'Could not verify the code.', grant: null }
    }
  }
  const resetPasswordByGrant: Ctx['resetPasswordByGrant'] = async (email, grant, newPassword) => {
    try {
      await publicPost('/v1/password/reset', { email: email.trim().toLowerCase(), grant, newPassword })
    } catch (e: any) {
      if (errCode(e) === 'not_configured') return 'Email password reset is not fully set up yet. Please use the PIN method, or contact support.'
      if (['account_not_on_server', 'account_not_found', 'user_not_found'].includes(errCode(e))) return 'Account not found. Check the email address and try again.'
      return e.message || 'Password reset failed.'
    }
    // Clear any local lockout/legacy hash on this device; the real
    // password lives in Firebase and no local copy is kept.
    const em = email.trim().toLowerCase()
    const u = dbRef.current.users.find(x => x.email === em)
    if (u) {
      recordSuccess(u.id)
      mutate(d => { const du = d.users.find(x => x.id === u.id)!; du.passwordHash = ''; delete du.resetOtpHash; delete du.resetOtpExpires })
    }
    return null
  }
  // PIN-method reset, server-backed: the Worker verifies the PIN (PBKDF2 +
  // lockout) and sets the REAL Firebase password, so it works on any
  // device. Two steps: verifyResetPin (identity) then resetPasswordByPin
  // (Enter + Confirm new password in the UI).
  const verifyResetPin: Ctx['verifyResetPin'] = async (email, pin) => {
    try {
      const r = await publicPost('/v1/password/verify-pin', { email: email.trim().toLowerCase(), pin })
      // Capture the short-lived grant; resetPasswordByPin forwards it so
      // the reset step proves this verification instead of re-checking.
      if (typeof r?.grant === 'string' && r.grant) {
        const ttlMs = (Number(r.grantExpiresIn) > 0 ? Number(r.grantExpiresIn) : 300) * 1000
        pinResetGrantRef.current = { email: email.trim().toLowerCase(), pinHash: hashSecret(pin), grant: r.grant, expiresAt: Date.now() + ttlMs - 5000 }
      }
      return null
    } catch (e: any) {
      if (['account_not_on_server', 'account_not_found', 'user_not_found', 'not_found'].includes(errCode(e))) {
        return 'Account not found. Check the email address and try again.'
      }
      return e.message || 'Verification failed.'
    }
  }
  const resetPasswordByPin: Ctx['resetPasswordByPin'] = async (email, pin, newPassword) => {
    const em0 = email.trim().toLowerCase()
    let grant = pinResetGrantRef.current && pinResetGrantRef.current.email === em0
      && pinResetGrantRef.current.pinHash === hashSecret(pin) && pinResetGrantRef.current.expiresAt > Date.now()
      ? pinResetGrantRef.current.grant : null
    if (!grant) {
      // Single-step callers (Profile) never ran verifyResetPin — verify
      // now to obtain the grant the reset endpoint expects.
      const verr = await verifyResetPin(email, pin)
      if (verr) return verr
      grant = pinResetGrantRef.current?.grant ?? null
    }
    try {
      await publicPost('/v1/password/reset-by-pin', { email: em0, pin, newPassword, ...(grant ? { grant } : {}) })
      pinResetGrantRef.current = null
    } catch (e: any) {
      // A consumed/expired grant must not poison the retry: drop it so the
      // next attempt re-verifies and mints a fresh one.
      if (/grant|stage_expired|expired/i.test(errCode(e) + ' ' + (e?.message ?? ''))) pinResetGrantRef.current = null
      if (errCode(e) === 'not_configured') return 'Password reset is not fully set up yet. Please contact support.'
      if (['account_not_on_server', 'account_not_found', 'user_not_found', 'not_found'].includes(errCode(e))) {
        return 'Account not found. Check the email address and try again.'
      }
      return e.message || 'Password reset failed.'
    }
    const em = email.trim().toLowerCase()
    const u = dbRef.current.users.find(x => x.email === em)
    if (u) {
      recordSuccess(u.id)
      mutate(d => { const du = d.users.find(x => x.id === u.id)!; du.passwordHash = ''; delete du.resetOtpHash; delete du.resetOtpExpires })
    }
    return null
  }
  // Registration email verification (public OTP endpoints, same discipline
  // as password reset: 2-minute code, resend lock, hourly caps).
  const requestRegOtp: Ctx['requestRegOtp'] = async (email) => {
    try {
      const r = await publicPost('/v1/verify-email/request', { email: email.trim().toLowerCase() })
      if (!r.emailed && !r.alreadyRegistered) {
        // No code was emailed: registration must not proceed unverified
        // and no code is ever shown on this device.
        return { error: 'Email verification is not available right now. Please try again later, or contact support.', emailed: false, waitSeconds: 0, alreadyRegistered: false }
      }
      return { error: null, emailed: !!r.emailed, waitSeconds: Number(r.waitSeconds || 0), alreadyRegistered: !!r.alreadyRegistered }
    } catch (e: any) {
      return { error: e.message || NETWORK_ERROR_MESSAGE, emailed: false, waitSeconds: 0, alreadyRegistered: false }
    }
  }
  const confirmRegOtp: Ctx['confirmRegOtp'] = async (email, code) => {
    try {
      const r = await publicPost('/v1/verify-email/confirm', { email: email.trim().toLowerCase(), code })
      return { error: null, grant: String(r.grant || '') || null }
    } catch (e: any) {
      return { error: e.message || 'Verification failed.', grant: null }
    }
  }
  // Email notification preferences (server-side, synced across devices).
  const setTxEmails: Ctx['setTxEmails'] = async (v) => {
    applyEmailPrefs({ txEmails: v })
    try {
      const r = await apiPost('/v1/email-prefs', { txEmails: v })
      if (r?.emailPrefs) applyEmailPrefs(r.emailPrefs)
      else if (r?.state?.emailPrefs) applyEmailPrefs(r.state.emailPrefs)
    } catch { applyEmailPrefs({ txEmails: !v }); toast({ kind: 'error', title: 'Could not save the setting. Try again.' }) }
  }
  // Change account email: OTP to the NEW address proves ownership; the
  // Worker then updates Firebase + D1 and alerts the old address.
  const startEmailChange: Ctx['startEmailChange'] = async () => {
    try {
      const r = await apiPost('/v1/email-change/start', {})
      return { error: null, waitSeconds: Number(r.waitSeconds || 0) }
    } catch (e: any) {
      return { error: e.message || 'Could not send the verification code.', waitSeconds: 0 }
    }
  }
  const verifyCurrentEmail: Ctx['verifyCurrentEmail'] = async (code) => {
    try {
      await apiPost('/v1/email-change/verify-current', { code })
      return null
    } catch (e: any) {
      return e.message || 'Verification failed.'
    }
  }
  const requestNewEmailOtp: Ctx['requestNewEmailOtp'] = async (newEmail) => {
    try {
      const r = await apiPost('/v1/email-change/request-new', { newEmail: newEmail.trim().toLowerCase() })
      return { error: null, waitSeconds: Number(r.waitSeconds || 0) }
    } catch (e: any) {
      if (errCode(e) === 'stage_expired') return { error: 'stage_expired', waitSeconds: 0 }
      return { error: e.message || 'Could not send the verification code.', waitSeconds: 0 }
    }
  }
  const confirmEmailChange: Ctx['confirmEmailChange'] = async (code) => {
    try {
      const r = await apiPost('/v1/email-change/confirm', { code })
      if (userId && r.email && userIdRef.current === userId) mutate(d => { const du = d.users.find(x => x.id === userId); if (du) { du.email = r.email; du.emailVerified = true; du.passwordHash = '' } })
      return null
    } catch (e: any) {
      if (errCode(e) === 'not_configured') return 'Email change is not fully set up yet. Please contact support.'
      return e.message || 'Email change failed.'
    }
  }
  // The user's OWN linked payment methods (their bank account / crypto wallet),
  // managed from Profile → Payment methods. Server-backed: every change is
  // saved to D1 via the API and comes back in /v1/state, so the list syncs
  // across devices. The local mutate is only an optimistic mirror.
  const addUserPayMethod: Ctx['addUserPayMethod'] = (type, label, detail) => {
    if (!user) return
    mutate(d => { const du = d.users.find(x => x.id === user.id)!; du.payMethods = [...(du.payMethods ?? []), { id: uid('PM'), type, label: label.trim(), detail: detail.trim() }] })
    void (async () => {
      try { const r = await apiPost('/v1/paymethods/save', { type, label: label.trim(), detail: detail.trim() }); applyMoneyResult(r) }
      catch (e: any) { toast({ kind: 'error', title: 'Could not save the method', body: e.message }) }
    })()
  }
  const updateUserPayMethod: Ctx['updateUserPayMethod'] = (id, type, label, detail) => {
    if (!user) return
    mutate(d => { const du = d.users.find(x => x.id === user.id)!; du.payMethods = (du.payMethods ?? []).map(m => m.id === id ? { ...m, type, label: label.trim(), detail: detail.trim() } : m) })
    void (async () => {
      try { const r = await apiPost('/v1/paymethods/save', { id, type, label: label.trim(), detail: detail.trim() }); applyMoneyResult(r) }
      catch (e: any) { toast({ kind: 'error', title: 'Could not save the method', body: e.message }) }
    })()
  }
  const removeUserPayMethod: Ctx['removeUserPayMethod'] = (id) => {
    if (!user) return
    mutate(d => { const du = d.users.find(x => x.id === user.id)!; du.payMethods = (du.payMethods ?? []).filter(m => m.id !== id) })
    void (async () => {
      try { const r = await apiPost('/v1/paymethods/delete', { id }); applyMoneyResult(r) }
      catch (e: any) { toast({ kind: 'error', title: 'Could not remove the method', body: e.message }) }
    })()
  }
  const register: Ctx['register'] = async (p) => {
    const gen = bumpSessionGen()
    const prevUid = userIdRef.current
    const cur = dbRef.current
    if (cur.users.some(x => x.email === p.email)) return 'An account with this email already exists.'
    if (cur.users.some(x => x.username === p.username)) return 'That username is taken.'
    // Referral codes are validated by the SERVER at bootstrap: the local
    // user list on a fresh device cannot know other users' codes, so the old
    // local check rejected every real code. Normalize case; the server binds.
    const refCode = p.referralCode?.trim().toUpperCase() || undefined
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.email)) return 'Enter a valid email address.'
    if (!/^[a-zA-Z0-9_.]{3,20}$/.test(p.username)) return 'Username must be 3–20 characters: letters, numbers, dot or underscore only.'
    if (p.password.length < 6) return 'Password must be at least 6 characters.'
    if (!/^\d{4}$/.test(p.pin)) return 'PIN must be exactly 4 digits.'
    if (p.name.trim().length < 3) return 'Enter your full name.'
    // The account is created in Firebase Auth first — it is the real identity
    // store — then mirrored locally for the app, and bootstrapped into D1.
    let newFbUid: string | null = null
    let boot: any = null
    let bootErr = ''
    let bootErrCode = ''
    try {
      const fb = await loadFirebase()
      const cred = await fb.createUserWithEmailAndPassword(fb.auth, p.email, p.password)
      newFbUid = cred.user.uid
      const token = await cred.user.getIdToken()
      // Bootstrap creates the wallet/profile on the server — it must
      // succeed before we enter the app. Retry once, then surface the
      // failure instead of silently landing in a broken account.
      const payload = { username: p.username, fullName: p.name, pinHash: hashSecret(p.pin), phone: p.phone, referralCode: refCode, deviceLabel: deviceLabel(), turnstileToken: p.turnstileToken, verifyGrant: p.verifyGrant }
      try { boot = await apiBootstrap(token, payload) }
      catch (e1: any) {
        await new Promise(r => setTimeout(r, 1000))
        try { boot = await apiBootstrap(token, payload) } catch (e2: any) { bootErr = e2?.message || e1?.message || 'Could not reach the server.'; bootErrCode = errCode(e2) || errCode(e1) }
      }
      saveSessionId(boot)
    } catch (e: any) {
      const code = e?.code || ''
      if (code === 'auth/email-already-in-use') return 'An account with this email already exists.'
      if (code === 'auth/weak-password') return 'Password must be at least 6 characters.'
      if (code === 'auth/invalid-email') return 'Enter a valid email address.'
      if (code === 'auth/network-request-failed') return 'Could not reach the authentication server. Check your connection and try again.'
      if (code === 'auth/unauthorized-domain') return 'This website domain is not authorized for sign-up yet.'
      return 'Sign-up failed. Please try again.'
    }
    const referrer = refCode ? cur.users.find(x => x.referralCode === refCode) : undefined
    const serverRefCode = boot?.user?.referralCode || boot?.referralCode || boot?.state?.profile?.referralCode
    const nu: User = {
      id: uid('USR'), fbUid: newFbUid ?? undefined, name: p.name, username: p.username, email: p.email, phone: p.phone,
      // Keep the local PIN hash only if bootstrap failed, so the next
      // login's bootstrap can still register the PIN with the server.
      passwordHash: '', pinHash: boot ? '' : hashSecret(p.pin), role: 'user', status: 'active',
      kyc: 'unverified', level: 1,
      // Placeholder only until the server responds; applyStateInto /
      // mergeDirectoryInto overwrite it with the real server code.
      referralCode: serverRefCode || 'NOVA-' + p.username.toUpperCase().slice(0, 6), referredBy: referrer?.id ?? null,
      twoFA: false, language: langPref, createdAt: nowISO(), lastLogin: nowISO(),
      sessions: [{ id: rid(), device: 'Web · Browser', at: nowISO(), current: true }],
    }
    mutate(d => {
      d.users.push(nu); d.wallets.push({ userId: nu.id, available: 0, locked: 0, holdings: {} })
      if (referrer) notify(d, referrer.id, 'New referral', nu.name + ' joined with your referral code.', 'referral')
      notifyAdmins(d, '👤 New user registered', nu.name + ' (' + nu.email + ') just created an account.', 'info', '/admin?tab=users&user=' + nu.id)
      notify(d, nu.id, 'Welcome to NovaWallet', 'Verify your KYC from your profile to unlock loans and higher limits.', 'info')
    })
    if (!boot && BOOT_BLOCK_CODES.includes(bootErrCode)) {
      // Setup-block codes go straight to the completion flow (fresh OTP
      // grant / new username) — never enter the app half-set-up.
      setPendingBootstrap({ email: p.email, username: p.username, name: p.name, phone: p.phone, needsPin: false, reason: bootErrCode, pinHash: hashSecret(p.pin), fbUid: newFbUid ?? undefined, localId: nu.id })
      return 'bootstrap_incomplete'
    }
    if (!stillCurrent(gen, nu.id, prevUid)) return 'Sign-up was interrupted. Please log in.'
    if (boot?.state) mutate(d => applyStateInto(d, nu.id, boot.state))
    localStorage.setItem(SESSION, nu.id); setUserId(nu.id); setLocked(false)
    if (!boot) {
      // Transient bootstrap failure (network/5xx): the Firebase account
      // exists, so enter the app and re-bootstrap in the background with
      // backoff; a toast appears only if every retry fails. The local
      // PIN hash rides along in nu.pinHash for that retry payload.
      void bootErr
      scheduleBootstrapRetry(nu, gen)
    } else {
      void hydrateServer(nu, { heavy: true, force: true })
    }
    return null
  }

  const addDeposit: Ctx['addDeposit'] = async (p) => {
    if (!user) return 'Not signed in'
    if (badAmount(p.amount)) return 'Enter a valid amount.'
    try {
      // Blank-hash crypto deposits carry a STABLE placeholder, never a
      // timestamp: the payload feeds the idempotency cache key, so a
      // retry after a timeout must produce the identical payload (and
      // reuse the same key) instead of looking like a new deposit.
      const trxId = /^CRYPTO-\d+$/.test(p.trxId.trim()) ? 'CRYPTO-' : p.trxId
      const depPayload = { method: p.method, amount: p.amount, trxId, receipt: p.receipt, methodId: p.methodId, kind: p.kind, verification: p.verification ?? 'manual' }
      const r = await apiPost('/v1/deposit', withIdem('deposit', depPayload))
      idemDone('deposit', depPayload)
      applyMoneyResult(r)
      mutate(d => {
        notifyAdmins(d, '💰 New deposit request', user.name + ' requested a ' + p.method + ' deposit of ' + fmtMoney(p.amount) + ' — review it in Finance.', 'deposit', '/admin?tab=deposits')
        notify(d, user.id, 'Deposit request submitted', 'Your ' + p.method + ' deposit of ' + fmtMoney(p.amount) + (p.verification === 'auto' ? ' is queued for automatic verification — it settles as soon as the payment provider confirms it.' : ' is pending admin review.'), 'deposit')
      })
      return null
    } catch (e: any) { return e.message }
  }
  // Deposit settlement lives on the server now (admin decision and any
  // future provider/automation call the same Worker endpoint): balances,
  // the linked transaction and referral commission settle in D1 exactly once.
  const decideDeposit: Ctx['decideDeposit'] = async (id, ok) => {
    // Optimistic: the row updates the instant the admin clicks; the server
    // response then confirms it (or a resync snaps it back on failure).
    mutate(d => { const dep = d.deposits.find(x => x.id === id); if (dep) dep.status = ok ? 'approved' : 'rejected' })
    noteDecision(id, ok ? 'approved' : 'rejected')
    try { const r = await apiPost('/v1/admin/decide-deposit', { id, ok }); applyMoneyResult(r); toast({ kind: ok ? 'success' : 'info', title: ok ? 'Deposit approved & credited' : 'Deposit rejected' }) }
    catch (e: any) { toast({ kind: 'error', title: e.message }); recentDecisionsRef.current.delete(id); void resyncAdmin() }
  }
  const settleDepositExternal: Ctx['settleDepositExternal'] = async (id, ok) => {
    mutate(d => { const dep = d.deposits.find(x => x.id === id); if (dep) dep.status = ok ? 'approved' : 'rejected' })
    noteDecision(id, ok ? 'approved' : 'rejected')
    try { const r = await apiPost('/v1/admin/decide-deposit', { id, ok }); applyMoneyResult(r) }
    catch (e: any) { toast({ kind: 'error', title: e.message }); recentDecisionsRef.current.delete(id); void resyncAdmin() }
  }
  const requestWithdraw: Ctx['requestWithdraw'] = async (p) => {
    if (!user) return 'Not signed in'
    if (badAmount(p.amount)) return 'Enter a valid amount.'
    const minCashUsdt = dbRef.current.settings.minCashoutUsdt ?? 10
    if (p.amount < Math.round(minCashUsdt * dbRef.current.settings.bdtPerUsd)) return 'Minimum cash out amount is ' + minCashUsdt.toFixed(2) + ' USDT.'
    if (user.status === 'frozen') return 'Your wallet is frozen. Contact support.'
    const lim = limitError(user, p.amount); if (lim) return lim
    try {
      // The server verifies the transaction PIN and owns the lockout.
      const wdPayload = { method: p.method, amount: p.amount, destination: p.destination, pin: p.pin }
      const r = await apiPost('/v1/withdraw', withIdem('withdraw', wdPayload))
      idemDone('withdraw', wdPayload)
      recordSuccess(user.id)
      applyMoneyResult(r)
      mutate(d => {
        notifyAdmins(d, '💸 New cash out request', user.name + ' requested a cash out of ' + fmtMoney(p.amount) + ' to ' + p.destination + ' — review it in Finance.', 'withdraw', '/admin?tab=withdrawals')
        notify(d, user.id, 'Cash out requested', 'Your cash out of ' + fmtMoney(p.amount) + ' is pending admin review.', 'withdraw')
      })
      return null
    } catch (e: any) { return e.message } // server PIN lockout only — never double-count locally
  }
  const directWithdraw: Ctx['directWithdraw'] = async (p) => {
    if (!user) return 'Not signed in'
    if (user.level < 2) return 'Payment needs a Level 2 account. Reach 82.64 USDT in total deposits or refer 50 friends to unlock Level 2.'
    if (badAmount(p.amount)) return 'Enter a valid amount.'
    if (user.status === 'frozen') return 'Your wallet is frozen. Contact support.'
    const lim = limitError(user, p.amount); if (lim) return lim
    try {
      const dwPayload = { method: p.method, amount: p.amount, destination: p.destination }
      const r = await apiPost('/v1/direct-withdraw', withIdem('direct-withdraw', dwPayload))
      idemDone('direct-withdraw', dwPayload)
      applyMoneyResult(r)
      notifySelf('Withdrawal completed', 'Your direct withdrawal of ' + fmtMoney(p.amount) + ' to ' + p.method + ' is complete.', 'transaction')
      return null
    } catch (e: any) { return e.message }
  }
  const stake: Ctx['stake'] = async (amount, apy, termDays) => {
    if (!user) return 'Not signed in'
    if (badAmount(amount)) return 'Enter a valid amount.'
    try {
      const stakePayload = { amount, apy, termDays }
      const r = await apiPost('/v1/stake', withIdem('stake', stakePayload))
      idemDone('stake', stakePayload)
      applyMoneyResult(r)
      notifySelf('🌱 Stake started', 'You staked ' + fmtMoney(amount) + ' at ' + apy + '% APY (' + (termDays === 0 ? 'Flexible — unstake anytime' : termDays + ' days') + ').', 'earn', '/earn')
      return null
    } catch (e: any) { return e.message }
  }
  const unstake: Ctx['unstake'] = async (stakeId) => {
    if (!user) return 'Not signed in'
    try {
      const unstakePayload = { stakeId }
      const r = await apiPost('/v1/unstake', withIdem('unstake', unstakePayload))
      idemDone('unstake', unstakePayload)
      applyMoneyResult(r)
      notifySelf('💰 Unstaked', 'Your stake plus interest is back in your available balance.', 'earn', '/earn')
      return null
    } catch (e: any) { return e.message }
  }
  const swap: Ctx['swap'] = async (fromSym, toSym, amountFrom, prices) => {
    if (!user) return 'Not signed in'
    if (fromSym === toSym) return 'Choose two different assets.'
    try {
      const swapPayload = { fromSym, toSym, amountFrom, prices }
      const r = await apiPost('/v1/swap', withIdem('swap', swapPayload))
      idemDone('swap', swapPayload)
      applyMoneyResult(r)
      return null
    } catch (e: any) { return e.message }
  }
  const decideWithdraw: Ctx['decideWithdraw'] = async (id, ok) => {
    mutate(d => { const wd = d.withdrawals.find(x => x.id === id); if (wd) wd.status = ok ? 'completed' : 'rejected' })
    noteDecision(id, ok ? 'completed' : 'rejected')
    try { const r = await apiPost('/v1/admin/decide-withdraw', { id, ok }); applyMoneyResult(r); toast({ kind: ok ? 'success' : 'info', title: ok ? 'Withdrawal completed' : 'Withdrawal rejected & refunded' }) }
    catch (e: any) { toast({ kind: 'error', title: e.message }); recentDecisionsRef.current.delete(id); void resyncAdmin() }
  }
  const verifyTxPin: Ctx['verifyTxPin'] = async (pin) => {
    if (!user) return 'Not signed in'
    // Server is the PIN-lockout authority: no local gate and no local
    // fail-counting, so an admin PIN reset unlocks this device on the
    // very next verify instead of waiting out a stale local lock.
    try {
      await apiPost('/v1/pin/verify', { pin })
      recordSuccess(user.id)
      return null
    } catch (e: any) {
      return e?.message || 'Could not verify your PIN. Check your connection and try again.'
    }
  }
  const sendMoney: Ctx['sendMoney'] = async (p) => {
    if (!user) return 'Not signed in'
    if (badAmount(p.amount)) return 'Enter a valid amount.'
    const minSendUsdt = dbRef.current.settings.minSendUsdt ?? 10
    if (p.amount < Math.round(minSendUsdt * dbRef.current.settings.bdtPerUsd)) return 'Minimum send amount is ' + minSendUsdt.toFixed(2) + ' USDT.'
    if (p.toUserId === user.id) return 'You cannot send money to yourself.'
    if (user.status === 'frozen') return 'Your wallet is frozen.'
    const limS = limitError(user, p.amount); if (limS) return limS
    if (user.fbUid && p.toUserId === user.fbUid) return 'You cannot send money to yourself.'
    // A recipient found via /v1/lookup may not be in the local directory —
    // their id IS the server id, so pass it through (server validates).
    const toUid = serverUidOf(p.toUserId) ?? p.toUserId
    try {
      const sendPayload = { toUserId: toUid, amount: p.amount, note: p.note }
      const r = await apiPost('/v1/send', withIdem('send', sendPayload))
      idemDone('send', sendPayload)
      applyMoneyResult(r)
      return r.tx as Tx
    } catch (e: any) { return e.message }
  }
  const buyCrypto: Ctx['buyCrypto'] = async (symbol, amount, priceUsd) => {
    if (!user) return 'Not signed in'
    if (badAmount(amount) || badQty(priceUsd)) return 'Enter a valid amount.'
    try {
      const buyPayload = { symbol, amount, priceUsd }
      const r = await apiPost('/v1/trade/buy', withIdem('trade-buy', buyPayload))
      idemDone('trade-buy', buyPayload)
      applyMoneyResult(r)
      return null
    } catch (e: any) { return e.message }
  }
  const sellCrypto: Ctx['sellCrypto'] = async (symbol, coinAmount, priceUsd) => {
    if (!user) return 'Not signed in'
    if (badQty(coinAmount) || badQty(priceUsd)) return 'Enter a valid amount.'
    try {
      const sellPayload = { symbol, coinAmount, priceUsd }
      const r = await apiPost('/v1/trade/sell', withIdem('trade-sell', sellPayload))
      idemDone('trade-sell', sellPayload)
      applyMoneyResult(r)
      return null
    } catch (e: any) { return e.message }
  }
  const applyLoan: Ctx['applyLoan'] = async (amount, months, info) => {
    if (!user) return 'Not signed in'
    if (badAmount(amount)) return 'Enter a valid amount.' 
    try {
      const loanPayload = { amount, months, info }
      const r = await apiPost('/v1/loan/apply', withIdem('loan-apply', loanPayload))
      idemDone('loan-apply', loanPayload)
      applyMoneyResult(r)
      mutate(d => {
        notify(d, user.id, 'Loan application submitted', 'Your loan application is under admin review. No loan is approved automatically.', 'loan')
        notifyAdmins(d, '📄 New loan application', user.name + ' applied for a loan of ' + fmtMoney(amount) + ' over ' + months + ' months — review it in Loans.', 'loan', '/admin?tab=loans')
      })
      return null
    } catch (e: any) { return e.message }
  }
  const todayStr = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dhaka' })
  const freshEarn = (userId: string): EarnState => ({ userId, day: todayStr(), lastCheckin: '', streak: 0, ads: 0, spins: 0, scratches: 0, tasksDone: [], quizDay: '' })
  const normEarn = (st: EarnState): EarnState => st.day === todayStr() ? st : { ...st, day: todayStr(), ads: 0, spins: 0, scratches: 0 }
  const earnStateIn = (d: DB, userId: string): EarnState => {
    let st = d.earnStates.find(x => x.userId === userId)
    if (!st) { st = freshEarn(userId); d.earnStates.push(st) }
    Object.assign(st, normEarn(st))
    return st
  }
  const snapEarn = () => {
    if (!user) return null
    const st = dbRef.current.earnStates.find(x => x.userId === user.id)
    return { userId: user.id, state: st ? { ...st, tasksDone: [...st.tasksDone] } : null }
  }
  const rollbackEarn = (snap: { userId: string; state: EarnState | null } | null) => {
    if (!snap) return
    mutate(d => {
      const i = d.earnStates.findIndex(x => x.userId === snap.userId)
      if (!snap.state) { if (i >= 0) d.earnStates.splice(i, 1) }
      else if (i >= 0) Object.assign(d.earnStates[i], { ...snap.state, tasksDone: [...snap.state.tasksDone] })
    })
  }
  const claimAppBonus: Ctx['claimAppBonus'] = async () => {
    try {
      const r = await apiPost('/v1/app-bonus/claim', {})
      applyMoneyResult(r)
      persistPendingRef.current = dbRef.current; flushPersistRef.current()
      if ((r as any)?.credited) toast({ kind: 'success', title: '🎉 ' + ((r as any)?.points ?? 2000).toLocaleString('en-US') + ' points!', body: 'Your $2 install bonus arrived as points — convert them to USDT from the Earn page.' })
      return null
    } catch (e: any) { return e.message }
  }
  // Earn rewards are decided by the SERVER (streak, random ad amount,
  // spin/scratch roll, quiz score, task reward) — the client only sends
  // the kind (+ taskId / quiz answers) and displays what comes back.
  const claimEarn = async (kind: string, opts: { taskId?: string; answers?: number[]; sessionToken?: string } = {}): Promise<{ r?: any; err?: string }> => {
    try {
      const r = await apiPost('/v1/earn/claim', { kind, idempotencyKey: newIdempotencyKey(), ...(opts.taskId ? { taskId: opts.taskId } : {}), ...(opts.answers ? { answers: opts.answers } : {}), ...(opts.sessionToken ? { sessionToken: opts.sessionToken } : {}) })
      applyMoneyResult(r)
      // Points balance from the claim response itself — the display must
      // update immediately even if a state slice lands stale.
      if (typeof r?.balancePoints === 'number' && user && userIdRef.current === user.id) {
        mutate(d => { const st = earnStateIn(d, user.id); st.points = r.balancePoints })
      }
      // Persist NOW (not the 800ms debounce): a refresh right after a
      // claim must not resurrect the pre-claim local copy.
      persistPendingRef.current = dbRef.current; flushPersistRef.current()
      if (r?.earn && user && userIdRef.current === user.id && !r?.state) mutate(d => applyStateInto(d, user.id, { wallet: walletOf(user.id), transactions: d.txs.filter(t => t.userId === user.id), deposits: d.deposits.filter(x => x.userId === user.id), withdrawals: d.withdrawals.filter(x => x.userId === user.id), loans: d.loans.filter(x => x.userId === user.id), stakes: d.stakes.filter(x => x.userId === user.id), earn: r.earn }))
      return { r }
    } catch (e: any) { return { err: e.message } }
  }
  const earnInfo: Ctx['earnInfo'] = () => {
    if (!user) return freshEarn('')
    const cands = db.earnStates.filter(x => x.userId === user.id || (user.fbUid && x.userId === user.fbUid))
    const score = (x: any) => (x.promoTasks ? 4 : 0) + (x.dailyTasks ? 2 : 0) + (x.recentLedger ? 1 : 0)
    cands.sort((a: any, b: any) => score(b) - score(a) || (b.points ?? 0) - (a.points ?? 0))
    const st = cands[0]
    return st ? normEarn({ ...st, tasksDone: [...st.tasksDone] }) : freshEarn(user.id)
  }
  const claimCheckin: Ctx['claimCheckin'] = async (sessionToken) => {
    if (!user) return { err: 'Not signed in' }
    let out: { err?: string; amount?: number; streak?: number } = {}
    let proceed = false
    const snap = snapEarn()
    mutate(d => {
      const st = earnStateIn(d, user.id)
      const today = todayStr()
      if (st.lastCheckin === today) { out = { err: 'Already claimed today — come back tomorrow.' }; return }
      const y = new Date(); y.setDate(y.getDate() - 1)
      const yStr = y.getFullYear() + '-' + String(y.getMonth() + 1).padStart(2, '0') + '-' + String(y.getDate()).padStart(2, '0')
      st.streak = st.lastCheckin === yStr ? st.streak + 1 : 1
      st.lastCheckin = today
      proceed = true
      out = { amount: CHECKIN_REWARDS[(st.streak - 1) % CHECKIN_REWARDS.length], streak: st.streak }
    })
    if (!proceed) return out
    const { r, err } = await claimEarn('checkin', { sessionToken })
    if (err) { rollbackEarn(snap); return { err } }
    return { amount: r?.amount ?? 0, points: r?.points ?? 0, streak: r?.streak ?? out.streak, reducedRate: !!r?.reducedRate }
  }
  const watchAdRewardRun = async (sessionToken?: string) => {
    if (!user) return { err: 'Not signed in' }
    let left = 0
    let proceed = false
    const snap = snapEarn()
    mutate(d => {
      const st = earnStateIn(d, user.id)
      const perDay = st.adTasks?.perDay ?? DEFAULT_AD_TASKS_PER_DAY
      if (st.ads >= perDay) return
      st.ads++
      if (st.adTasks) st.adTasks = { ...st.adTasks, doneToday: st.ads, left: Math.max(0, perDay - st.ads) }
      proceed = true
      left = perDay - st.ads
    })
    if (!proceed) return { err: 'No ads left today — come back tomorrow.' }
    const { r, err } = await claimEarn('ad', { sessionToken })
    if (err) { rollbackEarn(snap); return { err } }
    return { amount: r?.amount ?? 0, points: r?.points ?? 0, left, reducedRate: !!r?.reducedRate }
  }
  const watchAdReward: Ctx['watchAdReward'] = async (sessionToken) => {
    if (adClaimBusy) return { err: 'Claim already in progress — please wait.' }
    adClaimBusy = true
    try { return await watchAdRewardRun(sessionToken) } finally { adClaimBusy = false }
  }
  const spinReward: Ctx['spinReward'] = async (sessionToken) => {
    if (!user) return { err: 'Not signed in' }
    let left = 0
    let proceed = false
    const snap = snapEarn()
    mutate(d => {
      const st = earnStateIn(d, user.id)
      if (st.spins >= SPINS_PER_DAY) return
      st.spins++
      proceed = true
      left = SPINS_PER_DAY - st.spins
    })
    if (!proceed) return { err: 'No free spins left today — come back tomorrow.' }
    // Server rolls first; prize/index drive the wheel animation. A
    // zero prize still records the attempt server-side.
    const { r, err } = await claimEarn('spin', { sessionToken })
    if (err) { rollbackEarn(snap); return { err } }
    const prize = r?.prize ?? r?.amount ?? 0
    const idx = typeof r?.index === 'number' ? r.index : WHEEL_PRIZES.indexOf(prize)
    return { prize, points: r?.points ?? prize, index: idx >= 0 ? idx : 0, left, reducedRate: !!r?.reducedRate }
  }
  const scratchDraw: Ctx['scratchDraw'] = async (sessionToken) => {
    if (!user) return { err: 'Not signed in' }
    let left = 0
    let proceed = false
    const snap = snapEarn()
    mutate(d => {
      const st = earnStateIn(d, user.id)
      if (st.scratches >= SCRATCH_PER_DAY) return
      st.scratches++
      proceed = true
      left = SCRATCH_PER_DAY - st.scratches
    })
    if (!proceed) return { err: 'No scratch cards left today — come back tomorrow.' }
    const { r, err } = await claimEarn('scratch', { sessionToken })
    if (err) { rollbackEarn(snap); return { err } }
    return { prize: r?.prize ?? r?.points ?? 0, points: r?.points ?? 0, left, reducedRate: !!r?.reducedRate }
  }
  const completeDailyTask: Ctx['completeDailyTask'] = async (taskId, sessionToken) => {
    if (!user) return { err: 'Not signed in' }
    const snap = snapEarn()
    mutate(d => {
      const st = earnStateIn(d, user.id)
      if (st.dailyTasks) st.dailyTasks = st.dailyTasks.map(x => x.id === taskId ? { ...x, claimed: true } : x)
    })
    const { r, err } = await claimEarn('daily', { taskId, sessionToken })
    if (err) { rollbackEarn(snap); return { err } }
    return { points: r?.points ?? 0, reducedRate: !!r?.reducedRate }
  }
  const completePromoTask: Ctx['completePromoTask'] = async (taskId, sessionToken) => {
    if (!user) return { err: 'Not signed in' }
    const { r, err } = await claimEarn('promo', { taskId, sessionToken })
    if (err) return { err }
    return { points: r?.points ?? 0 }
  }
  const startEarnSession: Ctx['startEarnSession'] = async (kind) => {
    try {
      const r = await apiPost('/v1/earn/session', { kind })
      return { sessionToken: r?.sessionToken, adEnabled: !!r?.adEnabled, adMinSeconds: r?.adMinSeconds ?? 8, adSnippet: r?.adSnippet ?? '' }
    } catch (e: any) { return { err: e.message } }
  }
  const convertPoints: Ctx['convertPoints'] = async (points) => {
    if (!user) return { err: 'Not signed in' }
    const payload: Record<string, unknown> = points != null ? { points } : {}
    try {
      const r = await apiPost('/v1/earn/convert', withIdem('earn-convert', payload))
      idemDone('earn-convert', payload)
      applyMoneyResult(r)
      return { points: r?.points ?? 0, amountUsdt: r?.amountUsdt ?? 0 }
    } catch (e: any) { return { err: e.message } }
  }
  const earnSessionHeartbeat: Ctx['earnSessionHeartbeat'] = async (sessionToken) => {
    try {
      const r = await apiPost('/v1/earn/session/heartbeat', { sessionToken })
      return { beats: r?.beats ?? 0 }
    } catch (e: any) { return { err: e.message } }
  }
  // Quiz v2: server session — start (after ad step), answer one by one,
  // points awarded by the server at the end / disqualified at 3 wrong.
  const startQuiz: Ctx['startQuiz'] = async (sessionToken) => {
    if (!user) return { err: 'Not signed in' }
    try {
      const r = await apiPost('/v1/earn/quiz/start', { lang, ...(sessionToken ? { sessionToken } : {}) })
      return { quiz: r?.quiz }
    } catch (e: any) { return { err: e.message } }
  }
  const answerQuiz: Ctx['answerQuiz'] = async (quizId, answer) => {
    if (!user) return { err: 'Not signed in' }
    try {
      const r = await apiPost('/v1/earn/quiz/answer', { quizId, answer })
      applyMoneyResult(r)
      persistPendingRef.current = dbRef.current; flushPersistRef.current()
      return { quiz: r?.quiz, wasCorrect: r?.wasCorrect, correctAnswer: r?.correctAnswer, points: r?.points, awardError: r?.awardError }
    } catch (e: any) { return { err: e.message } }
  }
  const claimQuiz: Ctx['claimQuiz'] = async (quizId) => {
    if (!user) return { err: 'Not signed in' }
    try {
      const r = await apiPost('/v1/earn/quiz/claim', { quizId })
      applyMoneyResult(r)
      persistPendingRef.current = dbRef.current; flushPersistRef.current()
      return { quiz: r?.quiz, points: r?.points ?? 0 }
    } catch (e: any) { return { err: e.message } }
  }
  const setLoanFee: Ctx['setLoanFee'] = async (loanId, amount) => {
    try { const r = await apiPost('/v1/loan/fee', { loanId, action: 'set', amount }); applyMoneyResult(r); return null }
    catch (e: any) { return e.message }
  }
  const submitLoanFee: Ctx['submitLoanFee'] = async (loanId, method, ref) => {
    if (!user) return 'Not signed in'
    const feePayload = { loanId, action: 'submit', method, ref }
    try { const r = await apiPost('/v1/loan/fee', withIdem('loan-fee-submit', feePayload)); idemDone('loan-fee-submit', feePayload); applyMoneyResult(r); return null }
    catch (e: any) { return e.message }
  }
  const confirmLoanFee: Ctx['confirmLoanFee'] = async (loanId) => {
    try { const r = await apiPost('/v1/loan/fee', { loanId, action: 'confirm' }); applyMoneyResult(r); return null }
    catch (e: any) { return e.message }
  }
  const decideLoan: Ctx['decideLoan'] = async (id, ok) => {
    mutate(d => { const ln = d.loans.find(x => x.id === id); if (ln) ln.status = ok ? 'active' : 'rejected' })
    noteDecision(id, ok ? 'active' : 'rejected')
    try { const r = await apiPost('/v1/admin/decide-loan', { id, ok }); applyMoneyResult(r); if (ok) toast({ kind: 'success', title: 'Loan approved & disbursed' }) }
    catch (e: any) { toast({ kind: 'error', title: e.message }); recentDecisionsRef.current.delete(id); void resyncAdmin() }
  }
  const repayLoan: Ctx['repayLoan'] = async (loan, amount) => {
    if (!user) return 'Not signed in'
    if (badAmount(amount)) return 'Enter a valid amount.'
    try {
      const repayPayload = { loanId: loan.id, amount }
      const r = await apiPost('/v1/loan/repay', withIdem('loan-repay', repayPayload))
      idemDone('loan-repay', repayPayload)
      applyMoneyResult(r)
      return null
    } catch (e: any) { return e.message }
  }
  const submitKyc: Ctx['submitKyc'] = async (p) => {
    if (!user) return 'Not signed in'
    try {
      const r = await apiPost('/v1/kyc/submit', p)
      // Mirror the submission onto the local record too, so the user sees
      // their own documents in Profile right away; the status itself is
      // synced back from the server state by applyMoneyResult.
      mutate(d => {
        const u = d.users.find(x => x.id === user.id)!
        u.kyc = 'pending'; u.kycDocType = p.docType; u.kycDocNumber = p.docNumber
        if (p.docPhoto) u.kycDocPhoto = p.docPhoto
        if (p.facePhoto) u.kycFacePhoto = p.facePhoto
        u.kycSubmittedAt = nowISO()
        notify(d, user.id, 'KYC submitted', 'Your documents and face scan were submitted for admin approval.', 'security')
        notifyAdmins(d, '🪪 New KYC submission', user.name + ' submitted KYC documents (' + p.docType + ') — review them in Users.', 'kyc', '/admin?tab=users&user=' + user.id)
      })
      applyMoneyResult(r)
      return null
    } catch (e: any) { return e.message }
  }
  const decideKyc: Ctx['decideKyc'] = async (userId2, ok, reason) => {
    const target = serverUidOf(userId2)
    if (!target) return 'That user is not on the server yet'
    // Optimistic badge first so the click registers instantly.
    mutate(d => { const u = d.users.find(x => x.id === userId2); if (u) u.kyc = ok ? 'verified' : 'unverified' })
    noteDecision('kyc:' + userId2, ok ? 'verified' : 'unverified')
    try {
      const r = await apiPost('/v1/admin/kyc/decide', { userId: target, ok, ...(reason ? { reason } : {}) })
      applyMoneyResult(r)
      mutate(d => {
        const u = d.users.find(x => x.id === userId2); if (!u) return
        u.kyc = ok ? 'verified' : 'unverified'
        audit(d, 'admin', ok ? 'kyc.verify' : 'kyc.reject', userId2)
        notify(d, userId2, ok ? 'KYC verified' : 'KYC rejected', ok ? 'Your identity is verified. All limits unlocked.' : 'Your KYC documents were not accepted. Please resubmit.', 'security')
      })
      return null
    } catch (e: any) { recentDecisionsRef.current.delete('kyc:' + userId2); void resyncAdmin(); return e.message }
  }
  const setUserStatus: Ctx['setUserStatus'] = (userId2, status) => {
    // Persist on the server so the status survives refresh and is
    // enforced by the API; mirror locally once the server id is known.
    // (A silent no-op here once made Freeze look applied, then revert.)
    const suid = serverUidOf(userId2)
    if (!suid) { toast({ kind: 'error', title: 'User not synced yet', body: 'This account has not synced with the server yet — wait a few seconds and try again.' }); return }
    mutate(d => {
      const u = d.users.find(x => x.id === userId2); if (u) { u.status = status; audit(d, 'admin', 'user.' + status, userId2) }
    })
    void (async () => {
      try { const r = await apiPost('/v1/admin/set-status', { userId: suid, status }); applyMoneyResult(r) }
      catch (e: any) { toast({ kind: 'error', title: 'Status change failed', body: e.message }) }
    })()
  }
  const adjustBalance: Ctx['adjustBalance'] = async (userId2, amount, title, note) => {
    const tUid = serverUidOf(userId2)
    if (!tUid) return 'That user is not on the server yet.' 
    try {
      // The admin-given title IS the statement title — it shows verbatim in
      // the customer's Transactions (the server records it on the tx).
      const r = await apiPost('/v1/admin/adjust', { userId: tUid, amount, title: title || 'Admin adjustment', note })
      applyMoneyResult(r)
      return null
    } catch (e: any) { return e.message }
  }
  const txHold: Ctx['txHold'] = async (txId) => {
    try { const r = await apiPost('/v1/admin/tx/hold', { txId }); applyMoneyResult(r); return null }
    catch (e: any) { return e.message }
  }
  const txUnhold: Ctx['txUnhold'] = async (txId) => {
    try { const r = await apiPost('/v1/admin/tx/unhold', { txId }); applyMoneyResult(r); return null }
    catch (e: any) { return e.message }
  }
  const txCancel: Ctx['txCancel'] = async (txId) => {
    try { const r = await apiPost('/v1/admin/tx/cancel', { txId }); applyMoneyResult(r); return null }
    catch (e: any) { return e.message }
  }
  const adminBuyCrypto: Ctx['adminBuyCrypto'] = async (userId2, symbol, usdtAmount, priceUsd) => {
    if (badAmount(usdtAmount) || badQty(priceUsd)) return 'Enter a valid amount.'
    const tUid = serverUidOf(userId2)
    if (!tUid) return 'That user is not on the server yet.'
    // Server buy semantics: for USDT the amount is BDT (the on-ramp), for
    // other coins it is USDT-denominated — translate the admin's USDT input.
    const amount = symbol === 'USDT' ? Math.round(usdtAmount * dbRef.current.settings.bdtPerUsd) : usdtAmount
    try {
      const r = await apiPost('/v1/admin/trade', { forUserId: tUid, side: 'buy', symbol, amount, priceUsd })
      applyMoneyResult(r)
      return null
    } catch (e: any) { return e.message }
  }
  const adminSellCrypto: Ctx['adminSellCrypto'] = async (userId2, symbol, coinAmount, priceUsd) => {
    if (badQty(coinAmount) || badQty(priceUsd)) return 'Enter a valid amount.'
    const tUid = serverUidOf(userId2)
    if (!tUid) return 'That user is not on the server yet.'
    try {
      const r = await apiPost('/v1/admin/trade', { forUserId: tUid, side: 'sell', symbol, coinAmount, priceUsd })
      applyMoneyResult(r)
      return null
    } catch (e: any) { return e.message }
  }
  const adminReleaseStake: Ctx['adminReleaseStake'] = async (userId2, stakeId) => {
    const tUid = serverUidOf(userId2)
    if (!tUid) { toast({ kind: 'error', title: 'That user is not on the server yet.' }); return }
    try { const r = await apiPost('/v1/admin/release-stake', { userId: tUid, stakeId }); applyMoneyResult(r) }
    catch (e: any) { toast({ kind: 'error', title: e.message }) }
  }
  const adminClearLocked: Ctx['adminClearLocked'] = async (userId2) => {
    const tUid = serverUidOf(userId2)
    if (!tUid) { toast({ kind: 'error', title: 'That user is not on the server yet.' }); return }
    try { const r = await apiPost('/v1/admin/clear-locked', { userId: tUid }); applyMoneyResult(r) }
    catch (e: any) { toast({ kind: 'error', title: e.message }) }
  }
  const updateProfile: Ctx['updateProfile'] = async (p) => {
    if (!user) return 'Not signed in'
    const prev = { name: user.name, phone: user.phone, photo: user.photo }
    // photo: null means "removed" — it must reach the server as null so
    // avatar_url is cleared; undefined would be dropped from the JSON body
    // and the old photo would return on the next server pull.
    mutate(d => { Object.assign(d.users.find(u => u.id === user.id)!, p, { photo: p.photo ?? undefined }) })
    if (p.name === undefined && p.phone === undefined && p.photo === undefined) return null
    try {
      const r = await apiPost('/v1/profile/update', { fullName: p.name, phone: p.phone, photo: p.photo })
      applyMoneyResult(r)
      return null // success toast only after the server confirms
    } catch (e: any) {
      mutate(d => { const du = d.users.find(u => u.id === user.id); if (du) Object.assign(du, prev) })
      return e?.message || 'Profile save failed. Please try again.'
    }
  }
  const changePassword: Ctx['changePassword'] = async (oldPw, newPw) => {
    if (!user) return 'Not signed in'
    const lk = lockError(user.id); if (lk) return lk
    if (newPw.length < 6) return 'Password must be at least 6 characters.'
    const fb = await loadFirebase().catch(() => null)
    if (!fb) return NETWORK_ERROR_MESSAGE
    await fb.auth.authStateReady().catch(() => {})
    const fbUser = fb.auth.currentUser
    if (fbUser) {
      // Firebase is the real password store: reauthenticate with the
      // current password (also cures requires-recent-login), and only
      // then update — a rejection is an honest error and the local copy
      // is never diverged by a local-only "success".
      try {
        await fb.reauthenticateWithCredential(fbUser, fb.EmailAuthProvider.credential(fbUser.email || user.email, oldPw))
      } catch (e: any) {
        if (e?.code === 'auth/network-request-failed') return 'Could not reach the authentication server. Check your connection and try again.'
        if (e?.code === 'auth/too-many-requests') return 'Too many failed attempts. Please wait a few minutes and try again.'
        return recordFail(user.id, 'Current password is incorrect.')
      }
      try { await fb.updatePassword(fbUser, newPw) }
      catch (e: any) {
        if (e?.code === 'auth/weak-password') return 'Password must be at least 6 characters.'
        if (e?.code === 'auth/network-request-failed') return 'Could not reach the authentication server. Check your connection and try again.'
        return 'Password change failed. Please try again.'
      }
    } else {
      // No live Firebase session (or a pre-Firebase local account): a
      // local-only password change would diverge from Firebase, so it is
      // refused honestly instead of faked.
      return 'Your sign-in session is not active on this device. Please log out, log in again, then change your password.'
    }
    recordSuccess(user.id)
    mutate(d => { d.users.find(u => u.id === user.id)!.passwordHash = '' })
    void apiPost('/v1/security/password-changed', {}).catch(() => {})
    return null
  }
  const changePin: Ctx['changePin'] = async (oldPin, newPin) => {
    if (!user) return 'Not signed in'
    if (!/^\d{4}$/.test(newPin)) return 'PIN must be exactly 4 digits.'
    try {
      // The server verifies the current PIN (no local hash anymore).
      const r = await apiPost('/v1/profile/pin', { oldPin, newPin })
      if (userIdRef.current !== user.id) return null
      recordSuccess(user.id)
      mutate(d => { const du = d.users.find(u => u.id === user.id); if (du) du.pinHash = '' })
      if (r.state) mutate(d => applyStateInto(d, user.id, r.state))
      return null
    } catch (e: any) {
      return e?.message || 'Could not change the PIN.' // server lockout only
    }
  }
  const stepUp: Ctx['stepUp'] = async (password) => {
    try { await apiPost('/v1/stepup', { password }); return null } catch (e: any) { return e?.message || 'Verification failed.' }
  }
  const revokeSession: Ctx['revokeSession'] = async (id) => {
    if (!user) return 'Not signed in'
    try {
      const r = await apiPost('/v1/sessions/revoke', { id })
      if (r.state && userIdRef.current === user.id) mutate(d => applyStateInto(d, user.id, r.state))
      return null
    } catch (e: any) { return e?.message || 'Could not sign out that device.' }
  }
  const joinCardWishlist: Ctx['joinCardWishlist'] = async () => {
    if (!user) return 'Not signed in'
    try {
      // Re-join after leaving (self or admin removal) is a fresh server
      // insert — the remove deleted the row, nothing blocks joining again.
      await apiPost('/v1/cards/wishlist', {})
      wishlistOverrideRef.current = { joined: true, at: Date.now() }
      removedWishlistRef.current.delete(user.id)
      if (user.fbUid) removedWishlistRef.current.delete(user.fbUid)
      mutate(d => { const lu = d.users.find(x => x.id === user.id); if (lu) lu.cardWishlistJoined = true })
      return null
    } catch (e: any) { return errCode(e) === 'kyc_required' ? 'kyc_required' : (e?.message || 'Could not join the wishlist.') }
  }
  const leaveCardWishlist: Ctx['leaveCardWishlist'] = async () => {
    if (!user) return 'Not signed in'
    try {
      await apiPost('/v1/cards/wishlist/remove', {})
      wishlistOverrideRef.current = { joined: false, at: Date.now() }
      removedWishlistRef.current.set(user.id, Date.now())
      if (user.fbUid) removedWishlistRef.current.set(user.fbUid, Date.now())
      mutate(d => { const lu = d.users.find(x => x.id === user.id); if (lu) lu.cardWishlistJoined = false; d.wishlist = (d.wishlist ?? []).filter((w: any) => w.userId !== user.id && w.userId !== user.fbUid) })
      return null
    } catch (e: any) { return e?.message || 'Could not leave the wishlist.' }
  }
  const adminRemoveWishlist: Ctx['adminRemoveWishlist'] = async (entry) => {
    try {
      // Overview rows may be re-keyed to the local id; the server wants
      // the account's server uid.
      const rec = dbRef.current.users.find(x => x.id === entry.userId || (x.fbUid && x.fbUid === entry.userId))
      const serverUid = rec?.fbUid ?? entry.userId
      await apiPost('/v1/admin/cards/wishlist/remove', { userId: serverUid })
      removedWishlistRef.current.set(entry.id, Date.now())
      removedWishlistRef.current.set(entry.userId, Date.now())
      removedWishlistRef.current.set(serverUid, Date.now())
      mutate(d => {
        d.wishlist = (d.wishlist ?? []).filter((w: any) => w.id !== entry.id && w.userId !== entry.userId && w.userId !== serverUid)
        const lu = d.users.find(x => x.id === entry.userId || (x.fbUid && x.fbUid === serverUid))
        if (lu) lu.cardWishlistJoined = false
      })
      return null
    } catch (e: any) { return e?.message || 'Could not remove from the wishlist.' }
  }
  const adminDeleteUser: Ctx['adminDeleteUser'] = async (u) => {
    try {
      await apiPost('/v1/admin/delete-user', { userId: u.fbUid ?? u.id })
      // Vanish immediately: prune local state in the same render and
      // remember the ids so a stale directory/overview payload generated
      // before the delete cannot resurrect the user on the next poll.
      deletedUsersRef.current.add(u.id)
      if (u.fbUid) deletedUsersRef.current.add(u.fbUid)
      mutate(d => pruneUserFromDb(d, new Set([u.id, ...(u.fbUid ? [u.fbUid] : [])])))
      return null
    } catch (e: any) { return e?.message || 'Delete failed' }
  }
  const markTicketRead: Ctx['markTicketRead'] = async (ticketId, asAdmin) => {
    try {
      const r = await apiPost('/v1/tickets/read', { ticketId, asAdmin })
      if (user && userIdRef.current !== user.id) return
      if (r.overview) mutate(d => applyOverviewInto(d, r.overview))
      else if (r.state && user) mutate(d => applyStateInto(d, user.id, r.state))
    } catch { /* read dots are cosmetic — never block the chat */ }
  }
  const toggleWatch: Ctx['toggleWatch'] = (symbol) => {
    if (!user) return
    mutate(d => {
      const list = d.watchlist[user.id] ?? []
      d.watchlist[user.id] = list.includes(symbol) ? list.filter(s => s !== symbol) : [...list, symbol]
    })
  }
  const markAllRead = () => { if (!user) return; mutate(d => d.notifications.forEach(n => { if (n.userId === user.id) n.read = true })); void apiPost('/v1/notifications/read', {}).catch(() => {}) }
  const markRead = (id: string) => { mutate(d => { const n = d.notifications.find(x => x.id === id); if (n) n.read = true }); void apiPost('/v1/notifications/read', { id }).catch(() => {}) }
  // Phase 3: news, banners and settings are server-authoritative — the
  // admin's edits go to the Worker and come back inside the overview, so
  // every device and every user sees the same content within seconds.
  // Admin content/settings saves AWAIT the server and return an error
  // string or null — callers toast success only on null (previously these
  // were fire-and-forget and success toasted even when the save failed).
  const adminSave = async (path: string, body: unknown): Promise<string | null> => {
    try { const r = await apiPost(path, body); applyMoneyResult(r); return null }
    catch (e: any) { return e?.message || 'Save failed. Please try again.' }
  }
  const publishNews: Ctx['publishNews'] = (n) => adminSave('/v1/admin/news', { item: n })
  const deleteNews: Ctx['deleteNews'] = (id) => adminSave('/v1/admin/news/delete', { id })
  const updateSettings: Ctx['updateSettings'] = (s) => {
    const clean = { ...s }
    ;(['minLoan', 'maxLoan', 'loanLimit'] as const).forEach(k => { if (typeof clean[k] === 'number') clean[k] = Math.round(clean[k]) })
    return adminSave('/v1/admin/settings', { settings: clean })
  }
  const toggleBanner: Ctx['toggleBanner'] = (id) => adminSave('/v1/admin/banners/toggle', { id })
  const saveBanner: Ctx['saveBanner'] = (b) => adminSave('/v1/admin/banners/save', b)
  const deleteBanner: Ctx['deleteBanner'] = (id) => adminSave('/v1/admin/banners/delete', { id })
  const moveBanner: Ctx['moveBanner'] = (id, dir) => adminSave('/v1/admin/banners/move', { id, dir })
  const checkUsername: Ctx['checkUsername'] = async (username) => {
    try { const r = await publicPost('/v1/username/check', { username }); return { available: !!r.available, valid: r.valid !== false } }
    catch { return null }
  }
  const addTicket: Ctx['addTicket'] = async (subject, message) => {
    if (!user) return 'Not signed in'
    try { const r = await apiPost('/v1/tickets', { subject, message }); applyMoneyResult(r); return null }
    catch (e: any) { return e.message }
  }
  const inflightSendsRef = useRef(new Map<string, number>())
  const replyTicket: Ctx['replyTicket'] = async (ticketId, text, as) => {
    if (!user || !text.trim()) return
    const tkNow = dbRef.current.tickets.find(x => x.id === ticketId)
    if (!tkNow) return
    // A resolved chat still accepts a 👍/👎 rating reply when it asked.
    const isRating = tkNow.status === 'resolved' && !!tkNow.ratingAsked && !tkNow.rating && ['👍', '👎'].includes(text.trim())
    if (tkNow.status === 'resolved' && !isRating) return
    // Double-fire guard: an identical send already in flight (rapid double
    // tap, Enter + click) is dropped instead of posting a second copy.
    const sendKey = ticketId + '|' + as + '|' + text.trim()
    const startedAt = inflightSendsRef.current.get(sendKey)
    if (startedAt && Date.now() - startedAt < 5000) return
    inflightSendsRef.current.set(sendKey, Date.now())
    // Optimistic append: the bubble shows instantly in the open chat; the
    // server stores it under this same id, so refreshes dedupe by id and
    // the pending copy survives state pulls that raced ahead of the send.
    const tempId = uid('MSG')
    mutate(d => {
      const tk = d.tickets.find(x => x.id === ticketId); if (!tk) return
      if (tk.status === 'resolved' && !(tk.ratingAsked && !tk.rating && ['👍', '👎'].includes(text.trim()))) return
      tk.messages.push({ id: tempId, from: as, text: text.trim(), at: nowISO(), pending: true })
      tk.updatedAt = nowISO()
      if (as === 'admin' && tk.status === 'pending') tk.status = 'processing'
    })
    await (async () => {
      try { const r = await apiPost('/v1/tickets/reply', { ticketId, text: text.trim(), asAdmin: as === 'admin', clientId: tempId }); applyMoneyResult(r) }
      catch (e: any) {
        mutate(d => {
          const tk = d.tickets.find(x => x.id === ticketId); if (!tk) return
          tk.messages = tk.messages.filter(m => m.id !== tempId)
        })
        toast({ kind: 'error', title: 'Message not sent', body: e.message })
      } finally { inflightSendsRef.current.delete(sendKey) }
    })()
  }
  const startChatVerify: Ctx['startChatVerify'] = async (ticketId) => {
    try { const r = await apiPost('/v1/admin/tickets/verify-start', { ticketId }); applyMoneyResult(r); return null }
    catch (e: any) { return e.message }
  }
  const setChatVerify: Ctx['setChatVerify'] = async (ticketId, verified) => {
    try { const r = await apiPost('/v1/admin/tickets/verify-set', { ticketId, verified }); applyMoneyResult(r); return null }
    catch (e: any) { return e.message }
  }
  const sendChatPin: Ctx['sendChatPin'] = async (ticketId) => {
    try { const r = await apiPost('/v1/admin/tickets/send-pin', { ticketId }); applyMoneyResult(r); return null }
    catch (e: any) { return e.message }
  }
  const deleteTicket: Ctx['deleteTicket'] = (ticketId) => {
    mutate(d => { d.tickets = d.tickets.filter(x => x.id !== ticketId) })
    void (async () => {
      try { const r = await apiPost('/v1/tickets/delete', { ticketId }); applyMoneyResult(r) }
      catch (e: any) { toast({ kind: 'error', title: 'Could not delete the chat', body: e.message }) }
    })()
  }
  const resolveTicket: Ctx['resolveTicket'] = (ticketId) => {
    void (async () => {
      try { const r = await apiPost('/v1/tickets/resolve', { ticketId }); applyMoneyResult(r) }
      catch {
        mutate(d => {
          const tk = d.tickets.find(x => x.id === ticketId); if (!tk || tk.status === 'resolved') return
          tk.status = 'resolved'; tk.updatedAt = nowISO()
        })
      }
    })()
  }
  const requestUpgrade: Ctx['requestUpgrade'] = async (toLevel) => {
    if (!user) return 'Not signed in'
    if (toLevel === 2 && user.kyc === 'unverified') return 'KYC required: submit your ID first (Profile → KYC verification).'
    if (toLevel !== user.level + 1) return 'You can only request the next level.'
    if (toLevel > 4) return 'You are already at the highest level.'
    if (dbRef.current.levelRequests.some(r => r.userId === user.id && r.status === 'pending')) return 'You already have a pending upgrade request.'
    const depReq = dbRef.current.levels.find(l => l.level === toLevel)?.depositRequired ?? 0
    if (depReq > 0) {
      const deposited = dbRef.current.deposits.filter(x => x.userId === user.id && x.status === 'approved').reduce((s2, x) => s2 + x.amount, 0)
      if (deposited < depReq) return 'Level ' + toLevel + ' requires total deposits of ' + fmtMoney(depReq) + '. You have deposited ' + fmtMoney(deposited) + ' so far — deposit ' + fmtMoney(depReq - deposited) + ' more from Add Money, then request again.'
    }
    try { const r = await apiPost('/v1/levels/request', { toLevel }); applyMoneyResult(r); return null }
    catch (e: any) { return e.message }
  }
  const decideUpgrade: Ctx['decideUpgrade'] = async (id, ok) => {
    mutate(d => {
      const r = d.levelRequests.find(x => x.id === id); if (!r) return
      r.status = ok ? 'approved' : 'rejected'
      if (ok) { const u = d.users.find(x => x.id === r.userId); if (u) u.level = r.toLevel }
    })
    noteDecision(id, ok ? 'approved' : 'rejected')
    try { const r = await apiPost('/v1/admin/levels/decide', { id, ok }); applyMoneyResult(r); if (ok) toast({ kind: 'success', title: 'Level upgraded' }) }
    catch (e: any) { toast({ kind: 'error', title: e.message }); recentDecisionsRef.current.delete(id); void resyncAdmin() }
  }
  const broadcast: Ctx['broadcast'] = async (title, body, email) => {
    try {
      const r = await apiPost('/v1/admin/broadcast', { title, body, email: !!email })
      applyMoneyResult(r)
      const num = (v: unknown) => typeof v === 'number' ? v : undefined
      return { sent: num(r?.sent), emailed: num(r?.emailed), emailQueued: num(r?.emailQueued), emailNotQueued: num(r?.emailNotQueued), skippedSuspended: num(r?.skippedSuspended) }
    } catch (e: any) { return e.message }
  }
  const setAdminScope: Ctx['setAdminScope'] = (userId2, scope) => {
    const suid = serverUidOf(userId2); if (!suid) return
    void (async () => {
      try { const r = await apiPost('/v1/admin/set-scope', { userId: suid, scope }); applyMoneyResult(r) }
      catch (e: any) { toast({ kind: 'error', title: e.message }) }
    })()
  }
  const setAdminRole: Ctx['setAdminRole'] = (userId2, role) => {
    const suid = serverUidOf(userId2); if (!suid) return
    void (async () => {
      try { const r = await apiPost('/v1/admin/set-role', { userId: suid, role }); applyMoneyResult(r) }
      catch (e: any) { toast({ kind: 'error', title: e.message }) }
    })()
  }
  const updateLevelDef: Ctx['updateLevelDef'] = async (level, patch) => {
    const clean = { ...patch }
    ;(['dailyLimit', 'monthlyLimit', 'loanLimit', 'depositRequired', 'feeDiscountPct'] as const).forEach(k => { if (typeof clean[k] === 'number') clean[k] = Math.round(clean[k] as number) })
    mutate(d => {
      const def = d.levels.find(x => x.level === level); if (!def) return
      Object.assign(def, clean); audit(d, 'admin', 'level.update', 'Level ' + level)
    })
    try { const r = await apiPost('/v1/admin/levels/def', { level, patch: clean }); applyMoneyResult(r); return null }
    catch (e: any) { void resyncAdmin(); return e?.message || 'Level save failed.' }
  }
  const setUserLevel: Ctx['setUserLevel'] = async (userId2, level) => {
    const suid = serverUidOf(userId2)
    if (!suid) return 'User not synced yet — this account has not synced with the server yet. Wait a few seconds and try again.'
    mutate(d => {
      const u = d.users.find(x => x.id === userId2); if (u) { u.level = level; audit(d, 'admin', 'level.set', `${userId2} → Level ${level}`); notify(d, userId2, 'Account level changed', 'An admin set your account to Level ' + level + '.', 'security') }
    })
    try { const r = await apiPost('/v1/admin/set-level', { userId: suid, level }); applyMoneyResult(r); return null }
    catch (e: any) { void resyncAdmin(); return e?.message || 'Level change failed.' }
  }
  const adminResetPin: Ctx['adminResetPin'] = async (userId2, pin) => {
    const suid = serverUidOf(userId2)
    if (!suid) return 'This account has not synced with the server yet — wait a few seconds and try again.'
    try {
      const r = await apiPost('/v1/admin/reset-pin', { userId: suid, pin })
      applyMoneyResult(r)
      // Resetting the signed-in user's OWN PIN: clear any local
      // failed-attempt lock (PIN checks are server-side now, so there is
      // no local hash to update).
      if (user && (userId2 === user.id || suid === (user.fbUid ?? user.id))) {
        mutate(d => { const du = d.users.find(x => x.id === user.id); if (du) { du.pinHash = ''; if (d.sec?.[du.id]) d.sec[du.id] = { fails: 0, lockedUntil: 0 } } })
      }
      return null
    } catch (e: any) { return e.message || 'PIN reset failed.' }
  }
  const setUserLoanLimit: Ctx['setUserLoanLimit'] = async (userId2, bdt) => {
    const suid = serverUidOf(userId2)
    if (!suid) return 'That user is not on the server yet — wait a few seconds and try again.'
    try {
      const r = await apiPost('/v1/admin/user-loan-limit', { userId: suid, limit: bdt })
      if (r?.overview && user && userIdRef.current === user.id) mutate(d => applyOverviewInto(d, r.overview))
      else if (r?.state && user && userIdRef.current === user.id) mutate(d => applyStateInto(d, user.id, r.state))
      // Local mirror only after the server accepted it.
      mutate(d => {
        const u = d.users.find(x => x.id === userId2); if (!u) return
        if (bdt === null) delete u.loanLimitOverride; else u.loanLimitOverride = bdt
        audit(d, 'admin', 'loanlimit.set', bdt === null ? userId2 + ' → level default' : userId2 + ' → ' + fmtMoney(bdt))
        notify(d, userId2, 'Loan limit updated', bdt === null ? 'Your loan limit now follows your account level.' : 'An admin set a personal loan limit on your account. Check the Loan section for your new limit.', 'info')
      })
      return null
    } catch (e: any) { return e?.message || 'Could not update the loan limit.' }
  }
  const resetDemo = () => {
    // Drop any debounced persist of the pre-reset DB so it can't flush
    // over the fresh seed written below.
    if (persistTimerRef.current) { clearTimeout(persistTimerRef.current); persistTimerRef.current = null }
    persistPendingRef.current = null
    const fresh = seedDB(); persistDB(fresh); setDb(fresh)
  }

  const value: Ctx = {
    db, user, theme, themePref, setThemePref, toggleTheme, toasts, toast, dismissToast, login, pendingBootstrap: pendingBootstrap ? { email: pendingBootstrap.email, username: pendingBootstrap.username, name: pendingBootstrap.name, phone: pendingBootstrap.phone, needsPin: pendingBootstrap.needsPin, reason: pendingBootstrap.reason } : null, completeBootstrap, cancelBootstrap, register, walletOf,
    addDeposit: guardBusy('Adding money…', addDeposit), decideDeposit, settleDepositExternal, requestWithdraw: guardBusy('Requesting cash out…', requestWithdraw), decideWithdraw, directWithdraw: guardBusy('Processing payment…', directWithdraw), stake: guardBusy('Staking…', stake), unstake: guardBusy('Unstaking…', unstake), swap: guardBusy('Swapping…', swap), sendMoney: guardBusy('Sending money…', sendMoney), verifyTxPin, buyCrypto: guardBusy('Buying crypto…', buyCrypto), sellCrypto: guardBusy('Selling crypto…', sellCrypto),
    applyLoan: guardBusy('Submitting loan application…', applyLoan), earnInfo, claimAppBonus, claimCheckin, watchAdReward, spinReward, scratchDraw, completeDailyTask, completePromoTask, startEarnSession, earnSessionHeartbeat, convertPoints, startQuiz, answerQuiz, claimQuiz, decideLoan, repayLoan: guardBusy('Processing repayment…', repayLoan), setLoanFee, submitLoanFee, confirmLoanFee, submitKyc, decideKyc, setUserStatus, adjustBalance, txHold, txUnhold, txCancel, adminBuyCrypto, adminSellCrypto, adminReleaseStake, adminClearLocked,
    updateProfile, changePassword, changePin, stepUp, revokeSession, joinCardWishlist, leaveCardWishlist, adminRemoveWishlist, adminDeleteUser, markTicketRead, toggleWatch, markAllRead, markRead,
    publishNews, deleteNews, updateSettings, toggleBanner, saveBanner, deleteBanner, moveBanner, checkUsername, addTicket, replyTicket, startChatVerify, setChatVerify, sendChatPin, deleteTicket, resolveTicket, broadcast, setAdminScope, setAdminRole, adminErrors, resetDemo, refreshServer, hydrated, ensureDirectory,
    requestUpgrade, decideUpgrade, updateLevelDef, setUserLevel, adminResetPin, setUserLoanLimit,
    locked, appInstalled, devicePinSet, fingerprintSet, setDevicePin, clearDevicePin, setupFingerprint, clearFingerprint, unlockWithPin, unlockWithFingerprint, unlockWithPassword, lockNow, signOut, requestEmailOtp, verifyEmailOtp, resetPasswordByGrant, resetPasswordByPin, verifyResetPin, requestRegOtp, confirmRegOtp, emailPrefs, setTxEmails, startEmailChange, verifyCurrentEmail, requestNewEmailOtp, confirmEmailChange, addUserPayMethod, updateUserPayMethod, removeUserPayMethod, lang, setLanguage, t, currency, currencyIsAuto, detectedCurrency: detected.code, setCurrency, fmtMoney, fmtAmount, toBDT, fromBDT,
  }
  return (
    <AppCtx.Provider value={value}>
      {children}
      {busyLabel && (
        <div className="fixed inset-0 z-[95] flex flex-col items-center justify-center gap-4 bg-slate-950/60 backdrop-blur-[2px]">
          <LogoLoader size={76} />
          <p className="text-sm font-bold text-white">{busyLabel}</p>
          <p className="text-xs text-slate-300 -mt-2">Please wait — do not press back or tap again</p>
        </div>
      )}
    </AppCtx.Provider>
  )
}
