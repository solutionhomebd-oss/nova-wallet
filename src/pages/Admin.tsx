import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { ArrowLeft, ArrowLeftRight, Bell, Check, CheckCheck, Copy, Download, LayoutDashboard, Megaphone, Menu, MessageCircle, Search, Send, Lock, Pause, Play, RotateCcw, Settings as SettingsIcon, ShieldCheck, Wallet, X, HandCoins, Gift, ScrollText, Loader2, Mail, Tag, History, AlertTriangle, Smartphone, Trash2, Eye, Bot, Paperclip, Bitcoin, Hourglass, FileText, Globe, Sprout, ThumbsUp, ThumbsDown, CreditCard, Landmark, Coins, Database } from 'lucide-react'
import { Bar, BarChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { useApp } from '../lib/store'
import { apiGet, apiPost, errCode } from '../lib/api'
import { Avatar, Badge, Btn, Card, Empty, Input, Modal, Select, TxDirIcon, iconBtnCls, statusTone, useBodyScrollLock, useConfirm } from '../components/ui'
import LogoLoader, { PageLoader } from '../components/LogoLoader'
import { fmtCrypto, fmtPrice, fmtUSDT, txAmountCls, txDirection, txSign, fmtUsdtBdt, usdtDecimals } from '../lib/utils'
import { fmtDateLocale, humanLabel, middleEllipsis } from '../lib/i18n'
import { COIN_META, useMarket } from '../lib/market'
import { CRYPTO_NETWORK_LABELS } from '../lib/localPayments'
const CRYPTO_COINS = ['USDT', 'USDC', 'DAI', 'BUSD', 'BTC', 'ETH', 'BNB', 'TRX', 'LTC', 'DOGE', 'XRP', 'SOL', 'ADA', 'DOT', 'MATIC', 'AVAX', 'LINK', 'ATOM', 'XLM', 'TON']
import type { AutoChecks, PayMethod } from '../lib/types'

import { TABS, SCOPE_TABS, AdminMenuNav, AdminVersionLabel } from '../components/AdminShell'

/* Admin place persistence (owner, 2026-12-23): refreshing while in any
   admin menu/submenu/option stays exactly there. The URL query is the
   primary record (?tab=, plus ?tx=/?search=/?kycfocus= deep-link params
   and ?section= on the user page) so it is shareable and back-button
   friendly; localStorage is the fallback when the URL carries no tab
   (e.g. landing on bare /admin). Notification ?tab= links keep working
   through the same param, including the content/finance aliases. */
const ADMIN_TAB_KEY = 'nw-admin-tab'
const normalizeAdminTab = (raw: string | null) => raw === 'content' ? 'news' : raw === 'finance' ? 'deposits' : raw
const validAdminTab = (raw: string | null): string | null => { const t = normalizeAdminTab(raw); return t && TABS.some(x => x.id === t) ? t : null }
const initialAdminTab = (): string => {
  try {
    return validAdminTab(new URLSearchParams(window.location.search).get('tab'))
      ?? validAdminTab(localStorage.getItem(ADMIN_TAB_KEY))
      ?? 'overview'
  } catch { return 'overview' }
}

/** Per-user feature blocks (server keys in extras.featureBlocks /
    overview blockedFeatures) with their admin-facing labels. */
const FEATURE_BLOCKS = [
  { key: 'cashout', label: 'Cash Out' },
  { key: 'loan', label: 'Loan' },
  { key: 'send', label: 'Send Money' },
  { key: 'payment', label: 'Payment' },
  { key: 'deposit', label: 'Deposit' },
  { key: 'trade', label: 'Trade & Swap' },
  { key: 'earn', label: 'Earn' },
] as const
type FeatureBlockKey = typeof FEATURE_BLOCKS[number]['key']
const featureBlockLabel = (key: string) => FEATURE_BLOCKS.find(f => f.key === key)?.label ?? key
/** KPI/stat amount: USDT suffix dropped (tile label carries it), fewer
    decimals on large values, tabular + clamp at render — never truncated. */
const fmtStatBdt = (bdt: number, rate: number) => { const u = bdt / (rate || 121); const dec = Math.abs(u) >= 10000 ? 0 : usdtDecimals(u); return u.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec }) }
/** Compact USDT for chart axes (1.2K / 3.4M) — raw BDT tick labels clipped. */
const fmtCompactUsdt = (bdt: number, rate: number) => new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(bdt / (rate || 121))
/** Sticky CTA footer for long admin dialogs (Modal has no size prop yet,
    data-heavy dialogs use size=lg; this pins CTAs in long forms). */
const modalFooterCls = 'sticky bottom-0 z-10 -mx-1 px-1 pt-3 pb-1 bg-white/95 dark:bg-slate-900/95 backdrop-blur'
/** Destructive/money decision flow: confirm modal naming user + amount,
    then disable + spinner on the row while the action is pending.
    Reject buttons use the outline style so Approve stays the only
    solid call to action. */
function useDecision() {
  const confirm = useConfirm()
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const ask = (key: string, title: string, body: string, confirmLabel: string, danger: boolean, run: () => unknown) => {
    if (busyKey) return
    confirm.confirm({
      title, body, confirmLabel, danger, variant: danger ? 'danger' : 'primary',
      onConfirm: async () => { setBusyKey(key); try { await run() } finally { setBusyKey(null) } },
    })
  }
  return { ask, busyKey, el: confirm.el }
}
/** Cap long admin lists at 30 rows with a Show more button (+30 each). */
function useListCaps() {
  const [caps, setCaps] = useState<Record<string, number>>({})
  const capN = (key: string) => caps[key] ?? 30
  const capMore = (key: string, total: number) => total > capN(key)
    ? <Btn variant="outline" className="w-full mt-2 min-h-11" onClick={() => setCaps(c => ({ ...c, [key]: capN(key) + 30 }))}>Show more ({total - capN(key)} more)</Btn>
    : null
  const reset = (key: string) => setCaps(c => ({ ...c, [key]: 30 }))
  return { capN, capMore, reset }
}

/** One CSV cell, spreadsheet-formula-injection safe: a value whose first
    non-space character is = + - @ (or that starts with tab/CR) is prefixed
    with an apostrophe so Excel/Sheets show it as text, never execute it.
    Every export (users, transactions, deposits, withdrawals, per-user
    statement) goes through this. */
const csvCell = (v: unknown): string => {
  let s = String(v ?? '')
  if (/^[\t\r]/.test(s) || /^\s*[=+\-@]/.test(s)) s = "'" + s
  return '"' + s.replace(/"/g, '""') + '"'
}
const emptyFeatureBlocks = (): Record<FeatureBlockKey, boolean> =>
  Object.fromEntries(FEATURE_BLOCKS.map(f => [f.key, false])) as Record<FeatureBlockKey, boolean>
const normalizeFeatureBlocks = (raw: any): Record<FeatureBlockKey, boolean> => {
  const out = emptyFeatureBlocks()
  for (const f of FEATURE_BLOCKS) out[f.key] = !!raw?.[f.key]
  return out
}


/** AI auto-check verdicts (flag-only): the server reads the document and
    compares faces after each KYC submission / loan application. The admin
    still decides — these chips just put the evidence in front of them. */
function AutoCheckChips({ c, loan }: { c?: AutoChecks; loan?: boolean }) {
  if (!c) return <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-2"><Bot size={13} className="inline -mt-0.5 mr-1" aria-hidden />AI auto-check pending…</p>
  if (c.error) return <p className="text-[11px] font-bold text-amber-600 dark:text-amber-400 mt-2"><Bot size={13} className="inline -mt-0.5 mr-1" aria-hidden />AI check unavailable — review the documents manually</p>
  const tone = (t: 'good' | 'bad' | 'warn' | 'flat') => t === 'good'
    ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
    : t === 'bad' ? 'bg-rose-100 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300'
    : t === 'warn' ? 'bg-amber-100 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300'
    : 'bg-slate-200/70 text-slate-500 dark:bg-slate-700 dark:text-slate-300'
  const chip = (t: 'good' | 'bad' | 'warn' | 'flat', text: string, key: number) => <span key={key} className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${tone(t)}`}>{text}</span>
  const items: [ 'good' | 'bad' | 'warn' | 'flat', string ][] = []
  if (loan) {
    if (c.kycVerified === false) items.push(['warn', 'No verified KYC'])
    if (c.kycNumberMatch) items.push([c.kycNumberMatch === 'match' ? 'good' : 'bad', c.kycNumberMatch === 'match' ? 'NID ✓ matches verified KYC' : 'NID differs from verified KYC'])
  }
  if (c.numberMatch) items.push([c.numberMatch === 'match' ? 'good' : c.numberMatch === 'mismatch' ? 'bad' : 'flat', 'Number ' + (c.numberMatch === 'match' ? '✓ matches' : c.numberMatch === 'mismatch' ? 'differs from document' : '— unread')])
  if (c.nameMatch) items.push([c.nameMatch === 'match' ? 'good' : c.nameMatch === 'partial' ? 'warn' : c.nameMatch === 'mismatch' ? 'bad' : 'flat', 'Name ' + (c.nameMatch === 'match' ? '✓ matches' : c.nameMatch === 'partial' ? '~ partly matches' : c.nameMatch === 'mismatch' ? 'differs from document' : '— unread')])
  if (c.faceMatch) items.push([c.faceMatch === 'match' ? 'good' : c.faceMatch === 'mismatch' ? 'bad' : 'warn', 'Face ' + (c.faceMatch === 'match' ? '✓ consistent' : c.faceMatch === 'mismatch' ? 'different person' : c.faceMatch === 'no_face' ? '— no clear face' : '~ uncertain')])
  if (c.docGenuine) items.push([c.docGenuine === 'yes' ? 'good' : c.docGenuine === 'no' ? 'bad' : 'flat', c.docGenuine === 'yes' ? 'Document ✓ looks genuine' : c.docGenuine === 'no' ? 'Document may not be an ID' : 'Document — unclear'])
  return (
    <div className="mt-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 px-3 py-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[10px] font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400 mr-0.5"><Bot size={12} className="inline -mt-0.5 mr-1" aria-hidden />AI check</span>
        {items.map(([t, text], i) => chip(t, text, i))}
      </div>
      {(c.extractedName || c.extractedNumber) && <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">Document reads: <b className="text-slate-500 dark:text-slate-300">{c.extractedName || '—'}</b> · <span className="font-mono">{c.extractedNumber || '—'}</span></p>}
      {c.faceDoc && <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">Face on document: {c.faceDoc} · Selfie: {c.faceSelfie}</p>}
      {c.faceNote && <p className="text-[11px] font-semibold text-amber-600 dark:text-amber-400 mt-0.5"><AlertTriangle size={12} className="inline -mt-0.5 mr-1" aria-hidden />{c.faceNote}</p>}
    </div>
  )
}


/* Earn overhaul admin card (2026-12-22): daily pool, points totals,
   top holders, recent ledger, weekly draw trigger, manual point
   adjustment and the ad-network snippet. Data from GET /v1/admin/earn
   (D1 source of truth); settings numbers live in the form above. */
function EarnAdminCard({ updateSettings, toast }: { updateSettings: (s: any) => Promise<string | null>; toast: (t: any) => void }) {
  const [data, setData] = useState<any>(null)
  const [err, setErr] = useState('')
  const [snippet, setSnippet] = useState<string | null>(null)
  const [busy, setBusy] = useState('')
  const [adjUser, setAdjUser] = useState('')
  const [adjPts, setAdjPts] = useState('')
  const [adjReason, setAdjReason] = useState('')
  const load = () => {
    apiGet('/v1/admin/earn').then(r => { setData(r?.earnAdmin ?? null); if (snippet === null) setSnippet(r?.earnAdmin?.config?.adSnippet ?? '') })
      .catch((e: any) => setErr(e.message))
  }
  useEffect(load, []) // eslint-disable-line react-hooks/exhaustive-deps
  const pts = (n: number) => Math.round(n).toLocaleString('en-US') + ' pts'
  const saveSnippet = async () => {
    setBusy('snippet')
    const e = await updateSettings({ earnAdSnippet: snippet ?? '' }).finally(() => setBusy(''))
    if (e) return toast({ kind: 'error', title: 'Ad snippet not saved', body: e })
    toast({ kind: 'success', title: 'Ad snippet saved', body: snippet ? 'Your ad code now shows before check-in, quiz and scratch claims.' : 'Snippet cleared — the built-in Adsterra unit will show.' })
    load()
  }
  const adjust = async () => {
    const deltaPts = Math.round(Number(adjPts))
    if (!adjUser.trim() || !deltaPts || !adjReason.trim()) return toast({ kind: 'error', title: 'Fill user ID, points and reason' })
    setBusy('adjust')
    try {
      await apiPost('/v1/admin/earn/adjust', { userId: adjUser.trim(), deltaPts, reason: adjReason.trim(), idempotencyKey: 'adm-earn-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10) })
      toast({ kind: 'success', title: 'Points adjusted', body: (deltaPts > 0 ? '+' : '') + deltaPts.toLocaleString('en-US') + ' pts' })
      setAdjPts(''); setAdjReason(''); load()
    } catch (e: any) { toast({ kind: 'error', title: e.message }) } finally { setBusy('') }
  }
  const triggerDraw = async () => {
    setBusy('draw')
    try {
      const r = await apiPost('/v1/admin/earn/draw', {})
      toast({ kind: 'success', title: r?.draw?.already ? 'Draw already done for last week' : 'Weekly draw complete', body: r?.draw?.winnerId ? 'Winner credited ' + pts(r.draw.prizePts ?? 0) : 'No eligible users last week.' })
      load()
    } catch (e: any) { toast({ kind: 'error', title: e.message }) } finally { setBusy('') }
  }
  return (
    <Card className="p-5 space-y-4 mt-4">
      <h3 className="font-extrabold">⭐ Earn points, pool &amp; draw</h3>
      {err && <p className="text-sm font-bold text-rose-500">{err}</p>}
      {!data && !err && <p className="text-sm text-slate-500 dark:text-slate-400">Loading earn data…</p>}
      {data && (
        <>
          <div className="grid grid-cols-1 min-[420px]:grid-cols-2 gap-3 text-sm">
            <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-3.5">
              <p className="text-[11px] font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400">Today's pool ({data.pool.day})</p>
              <p className="font-extrabold tabular-nums mt-1">{pts(data.pool.remainingPts)} left</p>
              <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">Budget {pts(data.pool.budgetPts)} · spent {pts(data.pool.spentPts)} · yesterday's fees {data.pool.feeIncomeBdt.toLocaleString('en-US')} BDT</p>
            </div>
            <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-3.5">
              <p className="text-[11px] font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400">Points outstanding</p>
              <p className="font-extrabold tabular-nums mt-1">{pts(data.totals.outstandingPts)}</p>
              <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">Earned {pts(data.totals.earnedPts)} · converted {pts(data.totals.convertedPts)} · {data.totals.usersWithPoints} users</p>
            </div>
          </div>
          <div>
            <p className="text-xs font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400 mb-2">Top point holders</p>
            {data.holders.length === 0 ? <p className="text-sm text-slate-500 dark:text-slate-400">No points yet.</p> : (
              <div className="space-y-1.5 lg:space-y-0 lg:grid lg:grid-cols-2 lg:gap-1.5">{data.holders.slice(0, 10).map((h: any) => (
                <button key={h.userId} onClick={() => setAdjUser(h.userId)} className="w-full min-h-11 flex items-center justify-between gap-3 text-sm rounded-xl px-3 py-2 bg-slate-50 dark:bg-slate-800/70 text-left">
                  <span className="font-bold truncate min-w-0">{h.name || h.username} <span className="text-slate-400 font-semibold">@{h.username}</span></span>
                  <span className="font-extrabold tabular-nums shrink-0">{pts(h.balance)}</span>
                </button>
              ))}</div>
            )}
          </div>
          <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-3">
            <p className="font-extrabold text-sm">Adjust a user's points (audited)</p>
            <Input label="User ID (tap a holder above to fill)" value={adjUser} onChange={e => setAdjUser(e.target.value)} />
            <div className="grid sm:grid-cols-2 gap-3">
              <Input label="Points (+ add / − remove)" type="number" value={adjPts} onChange={e => setAdjPts(e.target.value)} />
              <Input label="Reason (required)" value={adjReason} onChange={e => setAdjReason(e.target.value)} placeholder="e.g. Goodwill for a failed claim" />
            </div>
            <Btn className="w-full min-h-11" busy={busy === 'adjust'} disabled={!!busy} onClick={adjust}>Apply adjustment</Btn>
          </div>
          <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-3">
            <p className="font-extrabold text-sm">Weekly lucky draw</p>
            {data.draws.length === 0 ? <p className="text-xs text-slate-500 dark:text-slate-400">No draws yet. The draw runs automatically every week (cron); trigger it here if a week was missed.</p> : (
              <div className="space-y-1.5 text-sm">{data.draws.map((d: any) => (
                <p key={d.weekKey} className="flex justify-between gap-3"><span className="font-semibold">Week of {d.weekKey} · {d.eligibleCount} eligible</span><span className="font-bold tabular-nums">{d.status === 'drawn' ? pts(d.prizePts) + ' won' : 'No eligible users'}</span></p>
              ))}</div>
            )}
            <Btn variant="outline" className="w-full min-h-11" busy={busy === 'draw'} disabled={!!busy} onClick={triggerDraw}>Run last week's draw now</Btn>
          </div>
          <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-3">
            <p className="font-extrabold text-sm">Ad network code (Adsterra)</p>
            <p className="text-xs text-slate-500 dark:text-slate-400">Paste your ad unit code here — it shows before check-in, quiz and scratch claims, and the server enforces the minimum watch time. Leave empty to use the built-in Adsterra unit. Turn ads off entirely with the switch in the settings form above.</p>
            <textarea value={snippet ?? ''} onChange={e => setSnippet(e.target.value)} rows={5} spellCheck={false}
              className="w-full rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-4 py-3 text-xs font-mono"
              placeholder={'<script type="text/javascript">\n  atOptions = { ... };\n</script>\n<script src="https://..."></script>'} />
            <Btn className="w-full min-h-11" busy={busy === 'snippet'} disabled={!!busy || snippet === null} onClick={saveSnippet}>Save ad code</Btn>
          </div>
          <div>
            <p className="text-xs font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400 mb-2">Recent points activity</p>
            {data.recent.length === 0 ? <p className="text-sm text-slate-500 dark:text-slate-400">Nothing yet.</p> : (
              <div className="space-y-1.5 lg:space-y-0 lg:grid lg:grid-cols-2 lg:gap-x-6 lg:gap-y-1.5">{data.recent.slice(0, 15).map((r: any, i: number) => (
                <p key={i} className="flex justify-between gap-3 text-sm"><span className="truncate min-w-0"><b>@{r.username || '—'}</b> · {r.reason}</span><span className={`font-extrabold tabular-nums shrink-0 ${r.deltaPts >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'}`}>{r.deltaPts >= 0 ? '+' : ''}{pts(r.deltaPts)}</span></p>
              ))}</div>
            )}
          </div>
        </>
      )}
    </Card>
  )
}

/* Telegram channel notifications (owner request 2026-12-29): the bot
   posts to the public channel ONLY on real completed events (approved
   Add Money / Cash Out, points conversion), masked user, with a
   per-type hourly cap the admin controls. Token is write-only: the
   server returns hasToken + a hint, never the token itself; leaving
   the field empty on save keeps the stored token. */
type TgTypeKey = 'withdrawal' | 'redeem' | 'addmoney'
const TG_ROWS: { key: TgTypeKey; label: string }[] = [
  { key: 'withdrawal', label: 'Withdrawal' },
  { key: 'redeem', label: 'Points Redeem' },
  { key: 'addmoney', label: 'Add Money' },
]
function TelegramNotifyCard({ toast }: { toast: (t: any) => void }) {
  const [form, setForm] = useState<any>(null)
  const [token, setToken] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState('')
  const load = () => {
    apiGet('/v1/admin/telegram').then(r => setForm(r?.telegram ?? null))
      .catch((e: any) => setErr(e.message))
  }
  useEffect(load, []) // eslint-disable-line react-hooks/exhaustive-deps
  const save = async () => {
    if (!form) return
    setBusy('save')
    try {
      const r = await apiPost('/v1/admin/telegram/save', {
        telegram: { enabled: !!form.enabled, botToken: token.trim(), channel: String(form.channel || '').trim(), types: form.types },
      })
      setForm(r?.telegram ?? form); setToken('')
      toast({ kind: 'success', title: 'Telegram settings saved' })
    } catch (e: any) { toast({ kind: 'error', title: 'Telegram settings not saved', body: e.message }) }
    finally { setBusy('') }
  }
  const sendTest = async () => {
    setBusy('test')
    try {
      await apiPost('/v1/admin/telegram/test', {})
      toast({ kind: 'success', title: 'Test message sent', body: 'Check the Telegram channel.' })
    } catch (e: any) { toast({ kind: 'error', title: 'Test failed', body: e.message }) }
    finally { setBusy('') }
  }
  const setType = (key: TgTypeKey, patch: any) =>
    setForm((f: any) => ({ ...f, types: { ...f.types, [key]: { ...f.types[key], ...patch } } }))
  return (
    <Card className="p-5 space-y-4 mt-4">
      <h3 className="font-extrabold"><Send size={16} className="inline -mt-0.5 mr-1.5 text-sky-500" aria-hidden />Telegram Notifications</h3>
      <p className="text-xs text-slate-500 dark:text-slate-400">The bot posts to your channel only on real completed events — approved Add Money, completed Cash Out and points conversion — with the username masked. Nothing is posted on a schedule. Set how many of each notification may go per hour; extra events are skipped silently.</p>
      {err && <p className="text-sm font-bold text-rose-500">{err}</p>}
      {!form && !err && <p className="text-sm text-slate-500 dark:text-slate-400">Loading Telegram settings…</p>}
      {form && (
        <>
          <label className="flex items-center justify-between gap-3 rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 font-semibold text-sm">Enable Telegram notifications
            <input type="checkbox" checked={!!form.enabled} onChange={e => setForm((f: any) => ({ ...f, enabled: e.target.checked }))} className="w-5 h-5 shrink-0 accent-violet-600" /></label>
          <div className="grid sm:grid-cols-2 gap-4">
            <Input label="Bot token (from @BotFather)" type="password" value={token} onChange={e => setToken(e.target.value)}
              placeholder={form.hasToken ? `Saved (${form.tokenHint}) — leave empty to keep` : 'Paste the bot token'} autoComplete="off" />
            <Input label="Channel" value={form.channel ?? ''} onChange={e => setForm((f: any) => ({ ...f, channel: e.target.value }))} placeholder="@NovaWalletChannel" />
          </div>
          <div className="space-y-2">
            {TG_ROWS.map(row => (
              <div key={row.key} className="flex flex-wrap items-center gap-3 rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4">
                <label className="flex items-center gap-2.5 font-semibold text-sm flex-1 min-w-36">
                  <input type="checkbox" checked={!!form.types?.[row.key]?.on} onChange={e => setType(row.key, { on: e.target.checked })} className="w-5 h-5 accent-violet-600" />
                  {row.label}
                </label>
                <div className="w-40">
                  <Input label="Max per hour" type="number" min="0" step="1" value={form.types?.[row.key]?.maxPerHour ?? 20}
                    onChange={e => setType(row.key, { maxPerHour: Math.max(0, Math.floor(Number(e.target.value) || 0)) })} />
                </div>
              </div>
            ))}
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">Max per hour 0 = that notification never sends. The bot must be an admin of the channel with post permission.</p>
          <div className="grid sm:grid-cols-2 gap-3">
            <Btn className="w-full min-h-11" busy={busy === 'save'} disabled={!!busy} onClick={save}>Save Telegram settings</Btn>
            <Btn variant="outline" className="w-full min-h-11" busy={busy === 'test'} disabled={!!busy || !form.hasToken} title={!form.hasToken ? 'Save a bot token first' : undefined} onClick={sendTest}>Send test</Btn>
          </div>
        </>
      )}
    </Card>
  )
}

/* Users ▸ Coin (owner request 2026-12-22): every user's earn-points
   balance from D1 (GET /v1/admin/earn coinUsers), searchable, sortable,
   total outstanding; tap a row to open that user's details. */
function CoinTab({ db, openUser }: { db: any; openUser: (u: any) => void }) {
  const [data, setData] = useState<any>(null)
  const [err, setErr] = useState('')
  const [q, setQ] = useState('')
  const [sort, setSort] = useState<'balance' | 'name' | 'earned'>('balance')
  const load = () => { apiGet('/v1/admin/earn').then(r => setData(r?.earnAdmin ?? null)).catch((e: any) => setErr(e.message)) }
  useEffect(load, [])
  const pts = (n: number) => Math.round(n).toLocaleString('en-US') + ' pts'
  const perUsd = data?.pointsPerUsd ?? 1000
  const rows = (data?.coinUsers ?? []).filter((r: any) => (r.name + ' ' + r.username + ' ' + r.userId).toLowerCase().includes(q.trim().toLowerCase()))
  const sorted = [...rows].sort((a: any, b: any) => sort === 'name' ? (a.name || a.username).localeCompare(b.name || b.username) : sort === 'earned' ? b.totalEarned - a.totalEarned : b.balance - a.balance)
  const open = (r: any) => { const rec = db.users.find((u: any) => u.fbUid === r.userId || u.id === r.userId); if (rec) openUser(rec) }
  return (
    <div className="anim-fade-up space-y-4">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Card className="p-4"><p className="text-[11px] font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400">🪙 Total coin outstanding</p><p className="font-extrabold text-xl tabular-nums mt-1">{data ? pts(data.totals.outstandingPts) : '…'}</p><p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">{data ? '≈ ' + (data.totals.outstandingPts / perUsd).toFixed(2) + ' USDT' : ''}</p></Card>
        <Card className="p-4"><p className="text-[11px] font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400">Total earned</p><p className="font-extrabold text-xl tabular-nums mt-1">{data ? pts(data.totals.earnedPts) : '…'}</p></Card>
        <Card className="p-4"><p className="text-[11px] font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400">Converted to USDT</p><p className="font-extrabold text-xl tabular-nums mt-1">{data ? pts(data.totals.convertedPts) : '…'}</p></Card>
        <Card className="p-4"><p className="text-[11px] font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400">Users with coin</p><p className="font-extrabold text-xl tabular-nums mt-1">{data ? data.totals.usersWithPoints : '…'}</p><p className="text-xs text-slate-500 dark:text-slate-400">{perUsd.toLocaleString('en-US')} pts = 1 USDT</p></Card>
      </div>
      <div className="flex flex-wrap gap-2 items-center">
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search by name, username, ID…" aria-label="Search coin users" autoComplete="off" className="flex-1 min-w-0 basis-full min-[430px]:basis-auto rounded-2xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800/70 px-4 py-3 text-base min-h-11 outline-none focus:ring-2 focus:ring-violet-500" />
        {([['balance', 'Highest balance'], ['earned', 'Most earned'], ['name', 'Name A–Z']] as const).map(([k, label]) => (
          <button key={k} aria-pressed={sort === k} onClick={() => setSort(k)} className={'px-3.5 min-h-11 rounded-full text-xs font-extrabold transition ' + (sort === k ? 'bg-violet-600 text-white shadow' : 'bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-500')}>{label}</button>
        ))}
        <Btn variant="outline" className="min-h-11" onClick={load}>Refresh</Btn>
      </div>
      {err && <p className="text-sm font-bold text-rose-500">{err}</p>}
      {!data && !err && <p className="text-sm text-slate-500 dark:text-slate-400">Loading coin balances…</p>}
      {data && (sorted.length === 0
        ? <Card><Empty title="No users match" body="Try a different search." /></Card>
        : <div className="space-y-2 lg:space-y-0 lg:grid lg:grid-cols-2 xl:grid-cols-3 lg:gap-2 lg:items-start">{sorted.map((r: any) => (
            <Card key={r.userId} className="p-4">
              <button onClick={() => open(r)} className="w-full flex items-center gap-3 text-left" title="Open user details">
                <Avatar name={r.name || r.username} />
                <span className="flex-1 min-w-0">
                  <span className="font-bold truncate block">{r.name || r.username}</span>
                  <span className="text-xs text-slate-500 dark:text-slate-400 truncate block">@{r.username} · Level {r.level} · earned {pts(r.totalEarned)} · converted {pts(r.totalConverted)}</span>
                </span>
                <span className="text-right shrink-0">
                  <span className="font-extrabold tabular-nums block">🪙 {pts(r.balance)}</span>
                  <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400 tabular-nums">≈ {(r.balance / perUsd).toFixed(2)} USDT</span>
                </span>
              </button>
            </Card>
          ))}</div>)}
    </div>
  )
}

/* System Health (GET /v1/admin/health): live service status, money
   reconciliation, pending-queue aging, server errors, earn pool,
   database counts and security counters. Fetched when the Health tab
   opens (this component only mounts then) and on Refresh. A failed
   fetch shows an error card with retry — never a fake green; a failed
   refresh keeps the last good payload, labelled with its checked time.
   Amounts arrive in BDT and render USDT-primary (settings rate) with
   the ৳ figure small underneath, tabular and never truncated. Null
   numbers render as '—'. */
type HealthStatus = 'ok' | 'warn' | 'down' | 'unknown'
type HealthNum = number | null | undefined
interface HealthService { status?: HealthStatus | string | null; detail?: string | null; lastSentAt?: string | null; lastStatus?: string | null; subscriptions?: HealthNum }
interface AdminHealth {
  ok?: boolean
  checkedAt?: string | null
  services?: { api?: HealthService; d1?: HealthService; email?: HealthService; push?: HealthService; adsterra?: HealthService; firebase?: HealthService }
  reconciliation?: {
    balancesBdt?: HealthNum; ledgerBdt?: HealthNum; differenceBdt?: HealthNum; ok?: boolean | null; formula?: string | null
    breakdown?: { depositsBdt?: HealthNum; withdrawalsBdt?: HealthNum; feesBdt?: HealthNum; bonusesBdt?: HealthNum; loansNetBdt?: HealthNum; stakingNetBdt?: HealthNum; earnConvertedBdt?: HealthNum; adjustmentsBdt?: HealthNum }
  }
  pending?: { deposits?: { count?: HealthNum; oldestHours?: HealthNum }; cashouts?: { count?: HealthNum; oldestHours?: HealthNum }; kyc?: { count?: HealthNum; oldestHours?: HealthNum }; loans?: { count?: HealthNum; oldestHours?: HealthNum } }
  errors?: { last24h?: HealthNum; byEndpoint?: { endpoint?: string | null; count?: HealthNum }[] | null; recent?: { endpoint?: string | null; message?: string | null; createdAt?: string | null }[] | null }
  earn?: { poolTotalBdt?: HealthNum; poolSpentBdt?: HealthNum; poolRemainingBdt?: HealthNum; spentPct?: HealthNum; adSessionsToday?: HealthNum; pointsOutstanding?: HealthNum }
  db?: { users?: HealthNum; transactions?: HealthNum; notifications?: HealthNum; newUsers7d?: HealthNum; tx7d?: HealthNum }
  checks?: HealthChecks
  security?: { pinLockoutsToday?: HealthNum; failedLoginsToday?: HealthNum; registrationsToday?: HealthNum; registrations7dAvg?: HealthNum; burst?: boolean | null }
}

/* Detection checkbox beside every System Health item. System-detected
   healthy => auto-ticked, disabled, caption "System". Warn/unknown/
   down => admin may tick manually (acknowledge/verify), persisted
   server-side, caption "Admin" + time; untick removes it.
   An admin tick makes the item show OK (green badge/dot — owner,
   2026-12-23: admin verified it); the detail text underneath stays
   honest (e.g. "Unknown / not probed", mismatch numbers still shown),
   and unticking reverts the badge. */
type HealthChecks = Record<string, { by?: string; at?: string | null }>
interface HealthCheckCtl { checks: HealthChecks; busyKey: string | null; onToggle: (key: string, checked: boolean) => void }
/** True when the admin manually ticked this item (verified by admin). */
const healthAdminOk = (ctl: HealthCheckCtl, key: string) => !!ctl.checks[key]
/** Green OK badge shown once the admin ticks an item that has no status
 * badge of its own; items with one swap that badge to OK instead. */
function HealthOkBadge({ itemKey, ctl }: { itemKey: string; ctl: HealthCheckCtl }) {
  if (!healthAdminOk(ctl, itemKey)) return null
  return <Badge tone="green"><Check size={12} aria-hidden /> OK</Badge>
}
function HealthDetectCheck({ itemKey, label, systemOk, ctl, lang }: { itemKey: string; label: string; systemOk: boolean; ctl: HealthCheckCtl; lang: string }) {
  const admin = ctl.checks[itemKey]
  const busy = ctl.busyKey === itemKey
  const checked = systemOk || !!admin
  const caption = systemOk
    ? 'System'
    : admin
      ? 'Admin' + (admin.at ? ' · ' + fmtDateLocale(admin.at, lang, true) : '')
      : '—'
  return (
    <div className="shrink-0 flex flex-col items-end min-w-0 max-w-[46%]">
      <label
        className={`relative flex items-center justify-center w-11 h-11 -my-2 -mr-1.5 rounded-2xl select-none [-webkit-tap-highlight-color:transparent] ${systemOk ? 'cursor-default' : 'cursor-pointer active:scale-95 transition-transform'}`}
        title={systemOk ? label + ' — detected healthy by the system' : admin ? label + ' — verified by admin. Untick to remove.' : label + ' — tick to mark as verified by admin'}
      >
        <span className="sr-only">{label} verified</span>
        <input
          type="checkbox"
          checked={checked}
          disabled={systemOk || busy}
          onChange={e => ctl.onToggle(itemKey, e.target.checked)}
          aria-label={label + (systemOk ? ' — detected by system' : ' — mark detected by admin')}
          className="peer sr-only"
        />
        <span
          aria-hidden
          className={`grid place-items-center w-7 h-7 rounded-[9px] border-2 transition-all duration-300 peer-focus-visible:ring-2 peer-focus-visible:ring-violet-500 peer-focus-visible:ring-offset-2 dark:peer-focus-visible:ring-offset-slate-900 ${
            checked
              ? systemOk
                ? 'border-transparent bg-gradient-to-br from-emerald-400 to-teal-600 shadow-[0_4px_14px_-2px_rgba(16,185,129,0.65)] scale-100'
                : 'border-transparent bg-gradient-to-br from-violet-500 to-fuchsia-600 shadow-[0_4px_14px_-2px_rgba(139,92,246,0.65)] scale-100'
              : 'border-slate-300 dark:border-slate-600 bg-white/60 dark:bg-slate-800/60 shadow-inner scale-95'
          } ${busy ? 'opacity-60' : ''}`}
        >
          <svg viewBox="0 0 24 24" className="w-[18px] h-[18px]" fill="none" aria-hidden>
            <path
              d="M4.5 12.5l5 5L19.5 6.5"
              stroke="white"
              strokeWidth="3.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeDasharray="24"
              strokeDashoffset={checked ? 0 : 24}
              style={{ transition: 'stroke-dashoffset 0.35s ease 0.05s' }}
            />
          </svg>
        </span>
        {busy && <Loader2 size={14} className="absolute -left-1 animate-spin text-slate-400" aria-hidden />}
      </label>
      <p className={`text-[11px] font-semibold leading-tight text-right max-w-full break-words ${systemOk ? 'text-emerald-600 dark:text-emerald-400' : admin ? 'text-violet-600 dark:text-violet-400' : 'text-slate-400 dark:text-slate-500'}`}>{caption}</p>
    </div>
  )
}

function SystemHealthSection({ bdtPerUsd, lang, checkCtl, onChecksSync }: { bdtPerUsd: number; lang: string; checkCtl: HealthCheckCtl; onChecksSync: (c: HealthChecks) => void }) {
  const [data, setData] = useState<AdminHealth | null>(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(true)
  const busyRef = useRef(false)
  const load = async () => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      const r = await apiGet('/v1/admin/health')
      const payload = (r?.health ?? r) as AdminHealth | null
      if (!payload || typeof payload !== 'object' || (!payload.services && !payload.reconciliation && !payload.pending && !payload.errors)) {
        throw new Error('The server returned an empty health report.')
      }
      setData(payload); setErr('')
      if (payload.checks && typeof payload.checks === 'object') onChecksSync(payload.checks)
    } catch (e: any) {
      setErr(e?.message || 'Could not load system health.')
    } finally { busyRef.current = false; setBusy(false) }
  }
  useEffect(() => { void load() }, []) // eslint-disable-line react-hooks/exhaustive-deps -- fetch once when the Health tab opens; Refresh re-fetches

  const num = (v: HealthNum) => (v == null || !Number.isFinite(v) ? null : v)
  const count = (v: HealthNum) => { const n = num(v); return n == null ? '—' : Math.round(n).toLocaleString('en-US') }
  const when = (iso?: string | null) => (iso ? fmtDateLocale(iso, lang, true) : '—')
  const money = (v: HealthNum, cls = 'font-extrabold') => {
    const n = num(v)
    if (n == null) return <span className={`${cls} tabular-nums break-words`}>—</span>
    return (
      <span className="min-w-0">
        <span className={`block ${cls} tabular-nums break-words leading-tight`}>{fmtUsdtBdt(n, bdtPerUsd)}</span>
        <span className="block text-[11px] font-semibold text-slate-500 dark:text-slate-400 tabular-nums break-words">৳{n.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}</span>
      </span>
    )
  }
  const labelCls = 'text-[11px] font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400 break-words'
  const tileCls = 'rounded-2xl border border-slate-200/70 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/50 p-3.5 min-w-0'

  const statusOf = (s?: HealthService): HealthStatus => (s?.status === 'ok' || s?.status === 'warn' || s?.status === 'down' ? s.status : 'unknown')
  const statusMeta: Record<HealthStatus, { dot: string; tone: string; label: string }> = {
    ok: { dot: 'bg-emerald-500', tone: 'green', label: 'OK' },
    warn: { dot: 'bg-amber-500', tone: 'amber', label: 'Warning' },
    down: { dot: 'bg-rose-500', tone: 'red', label: 'Down' },
    unknown: { dot: 'bg-slate-400 dark:bg-slate-500', tone: 'slate', label: 'Unknown' },
  }
  const services: { key: string; name: string; svc?: HealthService; extra?: string }[] = data ? [
    { key: 'api', name: 'API server', svc: data.services?.api },
    { key: 'd1', name: 'Database (D1)', svc: data.services?.d1 },
    {
      key: 'email', name: 'Email', svc: data.services?.email,
      extra: 'Last sent: ' + when(data.services?.email?.lastSentAt) + (data.services?.email?.lastStatus ? ' · ' + data.services.email.lastStatus : ''),
    },
    {
      key: 'push', name: 'Push notifications', svc: data.services?.push,
      extra: 'Subscriptions: ' + count(data.services?.push?.subscriptions),
    },
    { key: 'adsterra', name: 'Adsterra ads', svc: data.services?.adsterra },
    { key: 'firebase', name: 'Firebase Auth', svc: data.services?.firebase },
  ] : []
  const effStatusOf = (s: { key: string; svc?: HealthService }): HealthStatus => healthAdminOk(checkCtl, 'service.' + s.key) ? 'ok' : statusOf(s.svc)
  const worst: HealthStatus = services.some(s => effStatusOf(s) === 'down') ? 'down'
    : services.some(s => effStatusOf(s) === 'warn') ? 'warn'
    : services.some(s => effStatusOf(s) === 'unknown') ? 'unknown' : 'ok'

  const rec = data?.reconciliation
  const breakdown: [string, HealthNum][] = rec?.breakdown ? ([
    ['Deposits', rec.breakdown.depositsBdt],
    ['Withdrawals', rec.breakdown.withdrawalsBdt],
    ['Fees', rec.breakdown.feesBdt],
    ['Bonuses', rec.breakdown.bonusesBdt],
    ['Loans (net)', rec.breakdown.loansNetBdt],
    ['Staking (net)', rec.breakdown.stakingNetBdt],
    ['Earn converted', rec.breakdown.earnConvertedBdt],
    ['Adjustments', rec.breakdown.adjustmentsBdt],
  ] as [string, HealthNum][]).filter(([, v]) => num(v) != null) : []

  const age = (hours: HealthNum) => {
    const h = num(hours)
    if (h == null) return '—'
    if (h < 1) return Math.max(1, Math.round(h * 60)) + 'm'
    if (h < 48) return (Math.round(h * 10) / 10).toLocaleString('en-US') + 'h'
    return (Math.round(h / 24 * 10) / 10).toLocaleString('en-US') + 'd (' + Math.round(h).toLocaleString('en-US') + 'h)'
  }
  const pendingTiles: { key: string; name: string; count?: HealthNum; oldestHours?: HealthNum }[] = data ? [
    { key: 'deposits', name: 'Deposits', ...data.pending?.deposits },
    { key: 'cashouts', name: 'Cash outs', ...data.pending?.cashouts },
    { key: 'kyc', name: 'KYC', ...data.pending?.kyc },
    { key: 'loans', name: 'Loans', ...data.pending?.loans },
  ] : []

  const errs = data?.errors
  const byEndpoint = (errs?.byEndpoint ?? []).filter(e => e && (e.endpoint || num(e.count) != null))
  const recentErrs = errs?.recent ?? []
  const earn = data?.earn
  const spentPct = num(earn?.spentPct)
  const sec = data?.security
  const regToday = num(sec?.registrationsToday)
  const regAvg = num(sec?.registrations7dAvg)
  const pendingOk = pendingTiles.every(t => { const c = num(t.count); const h = num(t.oldestHours); return c != null && (c === 0 || (h != null && h <= 24)) })
  const earnOk = spentPct != null && spentPct < 100
  const dbOk = num(data?.db?.users) != null
  const secOk = sec?.burst === false

  return (
    <section aria-label="System health" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="font-extrabold text-lg flex items-center gap-2 flex-wrap">System health
            {data && <Badge tone={statusMeta[worst].tone}>{worst === 'ok' ? 'All services OK' : statusMeta[worst].label}</Badge>}
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
            {data ? 'Checked ' + when(data.checkedAt) : busy ? 'Checking services…' : 'Not checked yet'}
            {busy && data ? ' · refreshing…' : ''}
          </p>
        </div>
        <Btn variant="outline" className="min-h-11 shrink-0" busy={busy} disabled={busy} onClick={() => void load()} aria-label="Refresh system health">
          {!busy && <RotateCcw size={15} aria-hidden />} Refresh
        </Btn>
      </div>

      {err && !data && (
        <Card className="p-5">
          <div className="rounded-2xl bg-rose-50 dark:bg-rose-500/10 px-4 py-3.5">
            <p className="font-extrabold text-rose-600 dark:text-rose-400 flex items-center gap-2"><AlertTriangle size={16} aria-hidden /> Could not load system health</p>
            <p className="text-sm text-slate-600 dark:text-slate-300 mt-1 break-words">{err}</p>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">Service status is unknown until this loads — nothing below is being shown as healthy.</p>
            <Btn variant="outline" className="min-h-11 mt-3" busy={busy} disabled={busy} onClick={() => void load()}>Retry</Btn>
          </div>
        </Card>
      )}
      {err && data && (
        <div className="rounded-2xl bg-amber-50 dark:bg-amber-500/10 px-4 py-3 flex flex-wrap items-center gap-3" role="alert">
          <p className="text-sm font-semibold text-amber-700 dark:text-amber-300 flex-1 min-w-0 break-words">
            <AlertTriangle size={14} className="inline -mt-0.5 mr-1" aria-hidden />Refresh failed: {err} Showing the last successful check ({when(data.checkedAt)}).
          </p>
          <Btn variant="outline" className="min-h-11 shrink-0" busy={busy} disabled={busy} onClick={() => void load()}>Retry</Btn>
        </div>
      )}

      {busy && !data && (
        <div aria-busy="true" aria-label="Loading system health" className="space-y-4">
          <div className="grid grid-cols-1 min-[430px]:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6 gap-3">
            {[0, 1, 2, 3, 4, 5].map(i => (
              <Card key={i} className="p-4"><div className="animate-pulse space-y-2.5"><div className="h-3 w-2/3 rounded bg-slate-200 dark:bg-slate-800" /><div className="h-5 w-1/2 rounded bg-slate-200 dark:bg-slate-800" /><div className="h-3 w-full rounded bg-slate-200 dark:bg-slate-800" /></div></Card>
            ))}
          </div>
          <div className="grid lg:grid-cols-2 gap-4">
            {[0, 1].map(i => (
              <Card key={i} className="p-5"><div className="animate-pulse space-y-3"><div className="h-4 w-1/3 rounded bg-slate-200 dark:bg-slate-800" /><div className="h-8 w-2/3 rounded bg-slate-200 dark:bg-slate-800" /><div className="h-3 w-full rounded bg-slate-200 dark:bg-slate-800" /><div className="h-3 w-5/6 rounded bg-slate-200 dark:bg-slate-800" /></div></Card>
            ))}
          </div>
          <p className="text-sm text-slate-500 dark:text-slate-400 flex items-center gap-2"><Loader2 size={15} className="animate-spin" aria-hidden /> Loading system health…</p>
        </div>
      )}

      {data && (
        <>
          {/* 1. Services */}
          <div className="grid grid-cols-1 min-[430px]:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6 gap-3">
            {services.map(({ key, name, svc, extra }) => {
              const rawSt = statusOf(svc)
              const st: HealthStatus = healthAdminOk(checkCtl, 'service.' + key) ? 'ok' : rawSt
              return (
                <Card key={key} className="p-4 min-w-0">
                  <div className="flex items-start justify-between gap-2 min-w-0">
                    <p className="font-extrabold text-sm flex items-center gap-2 min-w-0 pt-1">
                      <span className={`inline-block w-2.5 h-2.5 rounded-full shrink-0 ${statusMeta[st].dot}`} aria-hidden />
                      <span className="break-words min-w-0">{name}</span>
                    </p>
                    <HealthDetectCheck itemKey={'service.' + key} label={name} systemOk={rawSt === 'ok'} ctl={checkCtl} lang={lang} />
                  </div>
                  <p className="mt-2"><Badge tone={statusMeta[st].tone}>{statusMeta[st].label}</Badge></p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-2 break-words">{svc?.detail || 'No detail reported.'}</p>
                  {extra && <p className="text-xs font-semibold text-slate-500 dark:text-slate-400 mt-1.5 tabular-nums break-words">{extra}</p>}
                </Card>
              )
            })}
          </div>

          <div className="grid lg:grid-cols-2 gap-4 items-start">
            {/* 2. Money reconciliation */}
            <Card className="p-5 min-w-0">
              <div className="flex items-start justify-between gap-2">
              <h4 className="font-extrabold flex items-center gap-2 flex-wrap min-w-0 pt-1"><Wallet size={16} className="text-violet-500" aria-hidden /> Money reconciliation
                {rec?.ok === true
                  ? <Badge tone="green"><Check size={12} aria-hidden /> Balanced</Badge>
                  : healthAdminOk(checkCtl, 'reconciliation')
                    ? <Badge tone="green"><Check size={12} aria-hidden /> OK</Badge>
                    : rec?.ok === false
                      ? <Badge tone="red"><AlertTriangle size={12} aria-hidden /> Mismatch</Badge>
                      : <Badge tone="slate">Unknown</Badge>}
              </h4>
              <HealthDetectCheck itemKey="reconciliation" label="Money reconciliation" systemOk={rec?.ok === true} ctl={checkCtl} lang={lang} />
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 mb-4">Total user balances against what the ledger says they should be.</p>
              <div className="grid grid-cols-1 min-[430px]:grid-cols-3 gap-3">
                <div className={tileCls}><p className={labelCls}>User balances</p><div className="mt-1.5">{money(rec?.balancesBdt, 'font-extrabold text-lg')}</div></div>
                <div className={tileCls}><p className={labelCls}>Ledger total</p><div className="mt-1.5">{money(rec?.ledgerBdt, 'font-extrabold text-lg')}</div></div>
                <div className={`${tileCls} ${rec?.ok === false && !healthAdminOk(checkCtl, 'reconciliation') ? 'border-rose-300 dark:border-rose-500/40 bg-rose-50 dark:bg-rose-500/10' : rec?.ok === true || healthAdminOk(checkCtl, 'reconciliation') ? 'border-emerald-300 dark:border-emerald-500/40 bg-emerald-50 dark:bg-emerald-500/10' : ''}`}>
                  <p className={labelCls}>Difference</p>
                  <div className={`mt-1.5 flex items-start gap-1.5 ${rec?.ok === false && !healthAdminOk(checkCtl, 'reconciliation') ? 'text-rose-600 dark:text-rose-400' : rec?.ok === true || healthAdminOk(checkCtl, 'reconciliation') ? 'text-emerald-600 dark:text-emerald-400' : ''}`}>
                    {rec?.ok === false && !healthAdminOk(checkCtl, 'reconciliation') ? <AlertTriangle size={17} className="shrink-0 mt-0.5" aria-hidden /> : rec?.ok === true || healthAdminOk(checkCtl, 'reconciliation') ? <Check size={17} className="shrink-0 mt-0.5" aria-hidden /> : null}
                    {money(rec?.differenceBdt, 'font-extrabold text-lg')}
                  </div>
                </div>
              </div>
              {rec?.ok === false && !healthAdminOk(checkCtl, 'reconciliation') && <p className="text-xs font-bold text-rose-600 dark:text-rose-400 mt-3 break-words">Balances and ledger do not agree — investigate before approving payouts.</p>}
              {breakdown.length > 0 && (
                <div className="mt-4 space-y-1.5">
                  <p className={labelCls}>Ledger breakdown</p>
                  {breakdown.map(([name, v]) => (
                    <div key={name} className="flex items-start justify-between gap-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 px-3 py-2 min-w-0">
                      <span className="text-sm font-semibold break-words min-w-0">{name}</span>
                      <span className="text-right min-w-0">{money(v, 'font-bold text-sm')}</span>
                    </div>
                  ))}
                </div>
              )}
              {rec?.formula && <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-3 break-words tabular-nums">{rec.formula}</p>}
            </Card>

            {/* 3. Pending aging */}
            <Card className="p-5 min-w-0">
              <div className="flex items-start justify-between gap-2">
                <h4 className="font-extrabold flex items-center gap-2 flex-wrap min-w-0 pt-1"><Hourglass size={16} className="text-violet-500" aria-hidden /> Pending queues <HealthOkBadge itemKey="pending" ctl={checkCtl} /></h4>
                <HealthDetectCheck itemKey="pending" label="Pending queues" systemOk={pendingOk} ctl={checkCtl} lang={lang} />
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 mb-4">How many are waiting, and how long the oldest one has waited.</p>
              <div className="grid grid-cols-2 gap-3">
                {pendingTiles.map(t => {
                  const c = num(t.count); const h = num(t.oldestHours)
                  const tone = healthAdminOk(checkCtl, 'pending') ? null : c != null && c > 0 && h != null && h > 72 ? 'red' : c != null && c > 0 && h != null && h > 24 ? 'amber' : null
                  return (
                    <div key={t.key} className={`${tileCls} ${tone === 'red' ? 'border-rose-300 dark:border-rose-500/40 bg-rose-50 dark:bg-rose-500/10' : tone === 'amber' ? 'border-amber-300 dark:border-amber-500/40 bg-amber-50 dark:bg-amber-500/10' : ''}`}>
                      <p className={labelCls}>{t.name}</p>
                      <p className="font-extrabold text-2xl tabular-nums mt-1 break-words">{count(t.count)}</p>
                      <p className={`text-xs font-semibold mt-0.5 tabular-nums break-words ${tone === 'red' ? 'text-rose-600 dark:text-rose-400' : tone === 'amber' ? 'text-amber-700 dark:text-amber-300' : 'text-slate-500 dark:text-slate-400'}`}>
                        {c === 0 ? 'Nothing waiting' : 'Oldest: ' + age(t.oldestHours)}
                      </p>
                      {tone && <p className="mt-1.5"><Badge tone={tone}>{tone === 'red' ? 'Over 3 days' : 'Over 24h'}</Badge></p>}
                    </div>
                  )
                })}
              </div>
            </Card>
          </div>

          {/* 4. Server errors */}
          <Card className="p-5 min-w-0">
            <div className="flex items-start justify-between gap-2">
            <h4 className="font-extrabold flex items-center gap-2 flex-wrap min-w-0 pt-1"><AlertTriangle size={16} className="text-violet-500" aria-hidden /> Server errors
              {healthAdminOk(checkCtl, 'errors') && num(errs?.last24h) !== 0
                ? <Badge tone="green"><Check size={12} aria-hidden /> OK · {count(errs?.last24h)} in last 24h</Badge>
                : <Badge tone={num(errs?.last24h) == null ? 'slate' : (errs!.last24h as number) > 0 ? 'red' : 'green'}>{count(errs?.last24h)} in last 24h</Badge>}
            </h4>
            <HealthDetectCheck itemKey="errors" label="Server errors" systemOk={num(errs?.last24h) === 0} ctl={checkCtl} lang={lang} />
            </div>
            {num(errs?.last24h) === 0 && recentErrs.length === 0 ? (
              <div className="mt-3"><Empty title="No server errors in last 24h" body="The API has not recorded any server-side errors in the past day." /></div>
            ) : (
              <>
                {byEndpoint.length > 0 && (
                  <div className="flex flex-wrap gap-2 mt-4">
                    {byEndpoint.map((e, i) => (
                      <span key={(e.endpoint ?? 'endpoint') + '-' + i} className="inline-flex items-center gap-2 rounded-full border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 pl-3 pr-1.5 py-1 max-w-full">
                        <span className="text-xs font-bold font-mono break-all min-w-0">{e.endpoint || 'Unknown endpoint'}</span>
                        <Badge tone="red">{count(e.count)}</Badge>
                      </span>
                    ))}
                  </div>
                )}
                {recentErrs.length > 0 ? (
                  <div className="space-y-2 lg:space-y-0 lg:grid lg:grid-cols-2 lg:gap-2 lg:items-start mt-4">
                    {recentErrs.slice(0, 20).map((e, i) => (
                      <div key={i} className="rounded-2xl border border-slate-200/70 dark:border-slate-800 p-3.5 min-w-0">
                        <p className="font-bold text-sm font-mono break-all">{e.endpoint || 'Unknown endpoint'}</p>
                        <p className="text-sm text-rose-500 dark:text-rose-400 mt-1 break-all">{e.message || 'No message recorded.'}</p>
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 tabular-nums">{when(e.createdAt)}</p>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-slate-500 dark:text-slate-400 mt-4">
                    {num(errs?.last24h) == null ? 'Server error count is unavailable right now.' : 'No recent error details were returned.'}
                  </p>
                )}
                {recentErrs.length > 20 && <p className="text-xs text-slate-500 dark:text-slate-400 mt-3 tabular-nums">Showing the latest 20 of {recentErrs.length.toLocaleString('en-US')} recent errors.</p>}
              </>
            )}
          </Card>

          <div className="grid lg:grid-cols-2 gap-4 items-start">
            {/* 5. Earn pool */}
            <Card className="p-5 min-w-0">
              <div className="flex items-start justify-between gap-2">
                <h4 className="font-extrabold flex items-center gap-2 flex-wrap min-w-0 pt-1"><Coins size={16} className="text-violet-500" aria-hidden /> Earn pool <HealthOkBadge itemKey="earn" ctl={checkCtl} /></h4>
                <HealthDetectCheck itemKey="earn" label="Earn pool" systemOk={earnOk} ctl={checkCtl} lang={lang} />
              </div>
              <div className="flex items-end justify-between gap-3 mt-4">
                <p className={labelCls}>Pool spent</p>
                <p className="font-extrabold text-lg tabular-nums break-words">{spentPct == null ? '—' : (Math.round(spentPct * 10) / 10).toLocaleString('en-US') + '%'}</p>
              </div>
              <div className="h-3 rounded-full bg-slate-200/80 dark:bg-slate-800 overflow-hidden mt-1.5" role="progressbar" aria-label="Earn pool spent" aria-valuemin={0} aria-valuemax={100} aria-valuenow={spentPct == null ? undefined : Math.min(100, Math.max(0, spentPct))} aria-valuetext={spentPct == null ? 'Unknown' : undefined}>
                {spentPct != null && <div className={`h-full rounded-full transition-all ${healthAdminOk(checkCtl, 'earn') ? 'bg-emerald-500' : spentPct >= 100 ? 'bg-rose-500' : spentPct >= 80 ? 'bg-amber-500' : 'bg-gradient-to-r from-violet-600 to-indigo-600'}`} style={{ width: Math.min(100, Math.max(0, spentPct)) + '%' }} />}
              </div>
              <div className="grid grid-cols-1 min-[430px]:grid-cols-3 gap-3 mt-4">
                <div className={tileCls}><p className={labelCls}>Total pool</p><div className="mt-1.5">{money(earn?.poolTotalBdt)}</div></div>
                <div className={tileCls}><p className={labelCls}>Spent</p><div className="mt-1.5">{money(earn?.poolSpentBdt)}</div></div>
                <div className={tileCls}><p className={labelCls}>Remaining</p><div className="mt-1.5">{money(earn?.poolRemainingBdt)}</div></div>
                <div className={tileCls}><p className={labelCls}>Ad sessions today</p><p className="font-extrabold text-lg tabular-nums mt-1 break-words">{count(earn?.adSessionsToday)}</p></div>
                <div className={tileCls}><p className={labelCls}>Points outstanding</p><p className="font-extrabold text-lg tabular-nums mt-1 break-words">{num(earn?.pointsOutstanding) == null ? '—' : count(earn?.pointsOutstanding) + ' pts'}</p></div>
              </div>
            </Card>

            <div className="space-y-4 min-w-0">
              {/* 6. Database */}
              <Card className="p-5 min-w-0">
                <div className="flex items-start justify-between gap-2">
                  <h4 className="font-extrabold flex items-center gap-2 flex-wrap min-w-0 pt-1"><Database size={16} className="text-violet-500" aria-hidden /> Database <HealthOkBadge itemKey="database" ctl={checkCtl} /></h4>
                  <HealthDetectCheck itemKey="database" label="Database" systemOk={dbOk} ctl={checkCtl} lang={lang} />
                </div>
                <div className="grid grid-cols-2 min-[430px]:grid-cols-3 gap-3 mt-4">
                  <div className={tileCls}><p className={labelCls}>Users</p><p className="font-extrabold text-lg tabular-nums mt-1 break-words">{count(data.db?.users)}</p></div>
                  <div className={tileCls}><p className={labelCls}>Transactions</p><p className="font-extrabold text-lg tabular-nums mt-1 break-words">{count(data.db?.transactions)}</p></div>
                  <div className={tileCls}><p className={labelCls}>Notifications</p><p className="font-extrabold text-lg tabular-nums mt-1 break-words">{count(data.db?.notifications)}</p></div>
                  <div className={tileCls}><p className={labelCls}>New users (7d)</p><p className="font-extrabold text-lg tabular-nums mt-1 break-words">{num(data.db?.newUsers7d) == null ? '—' : '+' + count(data.db?.newUsers7d)}</p></div>
                  <div className={tileCls}><p className={labelCls}>Transactions (7d)</p><p className="font-extrabold text-lg tabular-nums mt-1 break-words">{num(data.db?.tx7d) == null ? '—' : '+' + count(data.db?.tx7d)}</p></div>
                </div>
              </Card>

              {/* 7. Security */}
              <Card className="p-5 min-w-0">
                <div className="flex items-start justify-between gap-2">
                <h4 className="font-extrabold flex items-center gap-2 flex-wrap min-w-0 pt-1"><ShieldCheck size={16} className="text-violet-500" aria-hidden /> Security
                  {healthAdminOk(checkCtl, 'security') && sec?.burst !== false
                    ? <Badge tone="green"><Check size={12} aria-hidden /> OK</Badge>
                    : sec?.burst === true
                      ? <Badge tone="red"><AlertTriangle size={12} aria-hidden /> Registration burst</Badge>
                      : sec?.burst === false
                        ? <Badge tone="green">No burst</Badge>
                        : <Badge tone="slate">Burst unknown</Badge>}
                </h4>
                <HealthDetectCheck itemKey="security" label="Security" systemOk={secOk} ctl={checkCtl} lang={lang} />
                </div>
                <div className="grid grid-cols-2 gap-3 mt-4">
                  <div className={tileCls}><p className={labelCls}>PIN lockouts today</p><p className="font-extrabold text-lg tabular-nums mt-1 break-words">{count(sec?.pinLockoutsToday)}</p></div>
                  <div className={tileCls}><p className={labelCls}>Failed password checks today</p><p className="font-extrabold text-lg tabular-nums mt-1 break-words">{count(sec?.failedLoginsToday)}</p></div>
                  <div className={tileCls}><p className={labelCls}>Registrations today</p><p className="font-extrabold text-lg tabular-nums mt-1 break-words">{count(sec?.registrationsToday)}</p></div>
                  <div className={tileCls}><p className={labelCls}>Registrations (7d avg/day)</p><p className="font-extrabold text-lg tabular-nums mt-1 break-words">{regAvg == null ? '—' : (Math.round(regAvg * 10) / 10).toLocaleString('en-US')}</p></div>
                </div>
                {regToday != null && regAvg != null && (
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-3 tabular-nums break-words">
                    Today is {regAvg > 0 ? (Math.round(regToday / regAvg * 10) / 10).toLocaleString('en-US') + '× the 7-day daily average' : 'against a 7-day daily average of 0'}.
                  </p>
                )}
                {sec?.burst === true && !healthAdminOk(checkCtl, 'security') && <p className="text-xs font-bold text-rose-600 dark:text-rose-400 mt-2 break-words">Registrations are spiking — check for fake-account abuse.</p>}
              </Card>
            </div>
          </div>
        </>
      )}
    </section>
  )
}

export default function Admin() {
  const { user, db, t: tr, lang, decideDeposit, decideWithdraw, decideLoan, setLoanFee, confirmLoanFee, decideKyc, stepUp, txHold, txUnhold, txCancel, publishNews, deleteNews, updateSettings, toggleBanner, saveBanner, deleteBanner, moveBanner, toast, resetDemo, decideUpgrade, updateLevelDef, setUserLevel, markRead, markAllRead, broadcast, adminErrors, refreshServer, adminRemoveWishlist } = useApp()
  const usdt = (bdt: number) => fmtUsdtBdt(bdt, db.settings.bdtPerUsd)
  const byDateDesc = <T extends { createdAt: string; id?: string }>(arr: T[]): T[] => [...arr].sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')) || String(b.id ?? '').localeCompare(String(a.id ?? '')))
  useMarket(30_000)
  const navigate = useNavigate()
  const decision = useDecision()
  const { capN, capMore, reset: resetCap } = useListCaps()
  const [searchParams, setSearchParams] = useSearchParams()
  const [tab, setTab] = useState<string>(initialAdminTab)
  const [menuOpen, setMenuOpen] = useState(false)
  // Menu navigation pushes a history entry so Back returns to the
  // previous tab; the sync effects below keep URL, state and the
  // localStorage fallback in agreement (refresh stays on this tab).
  const goTab = (id: string) => {
    setMenuOpen(false)
    if (id === tab) return
    const p = new URLSearchParams(searchParams); p.set('tab', id)
    setSearchParams(p)
    setTab(id)
  }
  // Back/forward or a notification deep link changed ?tab= => follow it.
  useEffect(() => {
    const t = validAdminTab(searchParams.get('tab'))
    if (t && t !== tab) setTab(t)
  }, [searchParams]) // eslint-disable-line react-hooks/exhaustive-deps
  // Tab changed in state (menu, scope guard, in-page button) => record
  // it in the URL (replace, no extra history) + localStorage fallback.
  useEffect(() => {
    try { localStorage.setItem(ADMIN_TAB_KEY, tab) } catch { /* private mode */ }
    if (validAdminTab(searchParams.get('tab')) !== tab) {
      const p = new URLSearchParams(searchParams); p.set('tab', tab)
      setSearchParams(p, { replace: true })
    }
  }, [tab]) // eslint-disable-line react-hooks/exhaustive-deps
  // Drawer open (mobile/tablet) => background page must not scroll.
  useBodyScrollLock(menuOpen, 1024)
  // Users ▸ KYC Verification submenu (sidebar/drawer) + the user a KYC
  // badge click wants highlighted once the KYC tab opens.
  const [kycFocus, setKycFocus] = useState<string | null>(null)
  useEffect(() => {
    if (tab !== 'kyc' || !kycFocus) return
    const t = setTimeout(() => document.getElementById('kyc-card-' + kycFocus)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 120)
    return () => clearTimeout(t)
  }, [tab, kycFocus])
  // RBAC: a scoped admin only sees their tabs (the server enforces too).
  const myScope = user?.adminScope ?? 'full'
  // The overview payload (balances, deposits, ledger…) is only served to
  // finance/full scopes now — support/content admins would see a broken
  // wall of fake zeros, so hide Overview for them even though SCOPE_TABS
  // lists it. Support lands on Support Chat, content on News.
  const visibleTabs = TABS.filter(t => (myScope === 'full' || (SCOPE_TABS[myScope] ?? []).includes(t.id)) && (t.id !== 'overview' || myScope === 'full' || myScope === 'finance'))
  useEffect(() => { if (!visibleTabs.some(t => t.id === tab)) setTab(myScope === 'support' ? 'support' : myScope === 'content' ? 'news' : visibleTabs[0]?.id ?? 'support') }, [tab, myScope]) // eslint-disable-line react-hooks/exhaustive-deps
  // Opening Admin forces a full pull (directory + overview) instead of
  // waiting for the 60s heavy-poll cadence.
  useEffect(() => { refreshServer() }, []) // eslint-disable-line react-hooks/exhaustive-deps
  // Phase 3 UI state: feature switches, broadcast composer, global
  // search and the System Health API probe.
  const [feat, setFeat] = useState<any>(null)
  useEffect(() => { if (tab === 'features') { const f = { deposits: true, withdrawals: true, trading: true, loans: true, registration: true, ...(db.settings.features ?? {}) }; setFeat(f); setFeatSeed(JSON.stringify(f)) } }, [tab]) // eslint-disable-line react-hooks/exhaustive-deps -- re-seed from server settings each time the tab opens
  const [bcTitle, setBcTitle] = useState(''); const [bcBody, setBcBody] = useState(''); const [bcBusy, setBcBusy] = useState(false)
  const [bcEmail, setBcEmail] = useState(false); const [bcArm, setBcArm] = useState(false)
  // Database restore (full admin only): pick a backup JSON, type RESTORE
  // to confirm, then POST it. The parsed backup is held in memory only.
  const restoreFileRef = useRef<HTMLInputElement>(null)
  const [restoreName, setRestoreName] = useState('')
  const [restoreData, setRestoreData] = useState<any>(null)
  const [restoreConfirm, setRestoreConfirm] = useState('')
  const [restoreBusy, setRestoreBusy] = useState(false)
  const [blobCache, setBlobCache] = useState<Record<string, string>>({})
  // Cards wishlist removal (finance/full): entry awaiting confirm + busy.
  const [wlRemove, setWlRemove] = useState<any>(null); const [wlBusy, setWlBusy] = useState(false)
  const [saveKey, setSaveKey] = useState('')
  const runSave = async (key: string, fn: () => Promise<unknown>) => { if (saveKey) return; setSaveKey(key); try { await fn() } finally { setSaveKey('') } }
  const loadReceipt = async (id: string) => {
    try { const r = await apiGet('/v1/admin/deposit-receipt/' + encodeURIComponent(id)); if (r?.receipt) setBlobCache(c => ({ ...c, ['dep:' + id]: r.receipt })) }
    catch { toast({ kind: 'error', title: 'Could not load receipt' }) }
  }
  const loadLoanPhoto = async (id: string) => {
    try { const r = await apiGet('/v1/admin/loan-photo/' + encodeURIComponent(id)); setBlobCache(c => ({ ...c, ...(r?.photo ? { ['loan:' + id]: r.photo } : {}), ...(r?.idPhoto ? { ['loanid:' + id]: r.idPhoto } : {}) })) }
    catch { toast({ kind: 'error', title: 'Could not load photo' }) }
  }
  const pickRestoreFile = async (f: File | undefined) => {
    setRestoreConfirm('')
    if (!f) { setRestoreName(''); setRestoreData(null); return }
    try {
      const parsed = JSON.parse(await f.text())
      // The download saves the backup object itself; tolerate a saved
      // { backup: {...} } response wrapper too.
      const backup = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && parsed.backup && typeof parsed.backup === 'object' && !Array.isArray(parsed.backup)
        ? parsed.backup : parsed
      if (!backup || typeof backup !== 'object' || Array.isArray(backup) || !Object.keys(backup).length) throw new Error('That file does not look like a NovaWallet backup.')
      setRestoreName(f.name); setRestoreData(backup)
      toast({ kind: 'info', title: 'Backup file loaded', body: f.name + ' — type RESTORE below to enable the restore button.' })
    } catch (e: any) {
      setRestoreName(''); setRestoreData(null)
      toast({ kind: 'error', title: 'Could not read that backup file', body: e?.message || 'The file is not valid JSON.' })
    }
  }
  const runRestore = async () => {
    if (!restoreData || restoreConfirm !== 'RESTORE' || restoreBusy) return
    setRestoreBusy(true)
    try {
      const r = await apiPost('/v1/admin/restore', { confirm: 'RESTORE', backup: restoreData })
      const detail = [r?.message, r?.detail].find(v => typeof v === 'string' && v)
        || (r?.restored && typeof r.restored === 'object'
          ? Object.entries(r.restored).map(([k, v]) => k + ': ' + v).join(' · ')
          : typeof r?.restored === 'number' ? r.restored + ' records restored' : '')
      toast({ kind: 'success', title: 'Database restored', body: detail || 'The backup has been applied. Fresh data is being pulled now.' })
      setRestoreName(''); setRestoreData(null); setRestoreConfirm('')
      if (restoreFileRef.current) restoreFileRef.current.value = ''
      refreshServer()
    } catch (e: any) {
      const detail = typeof e?.data?.detail === 'string' && e.data.detail !== e.message ? e.data.detail : undefined
      toast({ kind: 'error', title: e?.message || 'Restore failed', body: detail })
    } finally { setRestoreBusy(false) }
  }
  const [searchOpen, setSearchOpen] = useState(false); const [searchQ, setSearchQ] = useState('')
  const [apiHealth, setApiHealth] = useState<any>(null)
  useEffect(() => { if (tab !== 'health') return; setApiHealth(null); apiGet('/health').then(r => setApiHealth(r)).catch(() => setApiHealth({ ok: false })) }, [tab])
  // System Health detection checkboxes: manual admin ticks persist
  // server-side (platform_settings.health_checks); system-OK items
  // auto-tick in the UI and need no stored state.
  const [healthChecks, setHealthChecks] = useState<HealthChecks>({})
  const [healthCheckBusy, setHealthCheckBusy] = useState<string | null>(null)
  useEffect(() => {
    if (tab !== 'health') return
    apiGet('/v1/admin/health-checks').then(r => { if (r?.checks && typeof r.checks === 'object') setHealthChecks(r.checks) }).catch(() => { /* section payload also carries checks */ })
  }, [tab])
  const toggleHealthCheck = async (key: string, checked: boolean) => {
    if (healthCheckBusy) return
    const prev = healthChecks
    setHealthChecks(c => { const n = { ...c }; if (checked) n[key] = { by: 'admin', at: new Date().toISOString() }; else delete n[key]; return n })
    setHealthCheckBusy(key)
    try {
      const r = await apiPost('/v1/admin/health-check', { key, checked })
      if (r?.checks && typeof r.checks === 'object') setHealthChecks(r.checks)
    } catch (e: any) {
      setHealthChecks(prev)
      toast({ kind: 'error', title: 'Could not save the check', body: e?.message || 'Please try again.' })
    } finally { setHealthCheckBusy(null) }
  }
  const healthCheckCtl: HealthCheckCtl = { checks: healthChecks, busyKey: healthCheckBusy, onToggle: (k, c) => void toggleHealthCheck(k, c) }
  const [emailLog, setEmailLog] = useState<any[] | null>(null)
  const [testMailBusy, setTestMailBusy] = useState(false)
  const loadEmailLog = () => { apiGet('/v1/admin/overview').then(r => setEmailLog(r?.overview?.emailLog ?? [])).catch(() => setEmailLog([])) }
  useEffect(() => { if (tab === 'emaillog') { setEmailLog(null); loadEmailLog() } }, [tab])
  const sendTestMail = async () => {
    if (testMailBusy) return
    setTestMailBusy(true)
    try { await apiPost('/v1/admin/test-email', {}); toast({ kind: 'success', title: 'Test email sent', body: 'Check your inbox — delivery is working.' }); loadEmailLog() }
    catch (e: any) { toast({ kind: 'error', title: e.message || 'Test email failed' }) }
    finally { setTestMailBusy(false) }
  }
  const downloadCsv = (name: string, rows: Record<string, any>[]) => {
    if (!rows.length) return toast({ kind: 'error', title: 'Nothing to export yet' })
    const keys = Object.keys(rows[0])
    const csv = [keys.map(csvCell).join(','), ...rows.map(r => keys.map(k => csvCell(r[k])).join(','))].join('\n')
    // UTF-8 BOM so Excel renders non-ASCII names (e.g. Bengali) correctly.
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' })); a.download = name; a.click(); URL.revokeObjectURL(a.href)
  }
  // Success-after-confirm: store actions that return a promise are awaited
  // and only toast success when they resolve without an error string.
  // Sync fire-and-forget actions can't confirm, so they get NO success
  // toast (the store toasts server errors itself; the change appears on
  // resync) — previously success toasted instantly, even on failure.
  const settleAction = async (ret: unknown): Promise<boolean> => {
    if (!ret || typeof (ret as any).then !== 'function') return true
    const r = await ret
    if (typeof r === 'string' && r) { toast({ kind: 'error', title: r }); return false }
    return true
  }
  const confirmToast = async (ret: unknown, success: { kind: 'success' | 'info'; title: string; body?: string }): Promise<boolean> => {
    const isAsync = !!ret && typeof (ret as any).then === 'function'
    const ok = await settleAction(ret)
    if (ok && isAsync) toast(success)
    return ok
  }
  const [notifOpen, setNotifOpen] = useState(false)
  const [userQ, setUserQ] = useState('')
  const [userTagFilter, setUserTagFilter] = useState<string | null>(null)
  const [txQ, setTxQ] = useState(''); const [selTxId, setSelTxId] = useState<string | null>(null); const [txCancelArm, setTxCancelArm] = useState(false)
  const copyTxId = async (id: string) => { try { await navigator.clipboard.writeText(id); toast({ kind: 'success', title: 'Transaction ID copied', body: id }) } catch { toast({ kind: 'error', title: 'Copy failed', body: id }) } }
  const txq = txQ.trim().toLowerCase()
  const filteredTxs = !txq ? byDateDesc(db.txs) : byDateDesc(db.txs).filter(tx => tx.id.toLowerCase().includes(txq) || tx.title.toLowerCase().includes(txq) || (tx.counterparty ?? '').toLowerCase().includes(txq) || (db.users.find(u => u.id === tx.userId)?.name.toLowerCase().includes(txq) ?? false))
  // User details now live on their own page (same pattern as the chat).
  const openUser = (u: any) => navigate('/admin/users/' + u.id)
  const selTx = selTxId ? db.txs.find(t => t.id === selTxId) ?? null : null
  useEffect(() => { setTxCancelArm(false) }, [selTxId])
  // KYC photos live on the server (too heavy for the directory sync) —
  // the KYC Verification tab fetches them on demand per submission.
  const [kycPhotos, setKycPhotos] = useState<Record<string, { docPhoto?: string; facePhoto?: string } | 'loading'>>({})
  const [kycStepUpFor, setKycStepUpFor] = useState<any>(null)
  const [kycStepPw, setKycStepPw] = useState('')
  const [kycStepBusy, setKycStepBusy] = useState(false)
  const [manualFor, setManualFor] = useState<any>(null)
  const [manualReason, setManualReason] = useState('')
  const [manualBusy, setManualBusy] = useState(false)
  const loadKycPhotos = (u: any) => {
    if (kycPhotos[u.id]) return
    setKycPhotos(m => ({ ...m, [u.id]: 'loading' }))
    const uid = u.fbUid ?? u.id
    apiGet('/v1/admin/kyc/' + uid).then(r => setKycPhotos(m => ({ ...m, [u.id]: { docPhoto: r?.kyc?.docPhoto ?? u.kycDocPhoto, facePhoto: r?.kyc?.facePhoto ?? u.kycFacePhoto } }))).catch((e: any) => {
      if (errCode(e) === 'step_up_required') {
        // Identity documents need a fresh password check first (step-up);
        // ask for the password, then retry. The view itself is audit-logged.
        setKycPhotos(m => { const n = { ...m }; delete n[u.id]; return n })
        setKycStepPw(''); setKycStepUpFor(u)
        return
      }
      setKycPhotos(m => ({ ...m, [u.id]: { docPhoto: u.kycDocPhoto, facePhoto: u.kycFacePhoto } }))
    })
  }
  const submitKycStepUp = async () => {
    if (!kycStepUpFor || !kycStepPw) return
    setKycStepBusy(true)
    const err = await stepUp(kycStepPw)
    setKycStepBusy(false)
    if (err) return toast({ kind: 'error', title: 'Password check failed', body: err })
    const u = kycStepUpFor; setKycStepUpFor(null); setKycStepPw('')
    loadKycPhotos(u)
  }
  const submitManualVerify = async () => {
    if (!manualFor) return
    if (!manualReason.trim()) return toast({ kind: 'error', title: 'A reason is required', body: 'Manual verification without documents must say why — it is written to the audit log.' })
    setManualBusy(true)
    const err = await decideKyc(manualFor.id, true, manualReason.trim())
    setManualBusy(false)
    if (err) return toast({ kind: 'error', title: 'Manual verification failed', body: err })
    setManualFor(null); setManualReason('')
    toast({ kind: 'success', title: 'Verified manually — reason saved to the audit log' })
  }
  // Deep links from notifications: /admin?tab=finance|loans|levels|users|support — and
  // ?user=<id> opens that customer straight away (KYC / new-user alerts).
  // ?tab= itself is handled by initialAdminTab + the sync effects above;
  // the option params below are also the refresh-persistence record for
  // the open search / transaction / KYC highlight, so they are applied
  // whenever they arrive (mount, notification click, back button) and
  // removed from the URL when the admin closes that option.
  const dropParam = (key: string) => {
    if (!searchParams.has(key)) return
    const p = new URLSearchParams(searchParams); p.delete(key)
    setSearchParams(p, { replace: true })
  }
  const closeSearch = () => { setSearchOpen(false); dropParam('search') }
  const openSearch = () => {
    setSearchOpen(true)
    if (!searchParams.has('search')) { const p = new URLSearchParams(searchParams); p.set('search', '1'); setSearchParams(p, { replace: true }) }
  }
  const closeTx = () => { setSelTxId(null); dropParam('tx') }
  const openTx = (id: string) => {
    setSelTxId(id)
    if (searchParams.get('tx') !== id) { const p = new URLSearchParams(searchParams); p.set('tx', id); setSearchParams(p, { replace: true }) }
  }
  const handledDeepRef = useRef('')
  useEffect(() => {
    const uidParam = searchParams.get('user')
    const txParam = searchParams.get('tx')
    const kycFocusParam = searchParams.get('kycfocus')
    const searchParam = searchParams.get('search')
    const sig = [uidParam ?? '', txParam ?? '', kycFocusParam ?? '', searchParam ?? ''].join('|')
    if (sig === '|||' || handledDeepRef.current === sig) return
    handledDeepRef.current = sig
    if (searchParam) setSearchOpen(true)
    if (uidParam) { navigate('/admin/users/' + uidParam); return }
    if (txParam) setSelTxId(txParam)
    if (kycFocusParam) setKycFocus(kycFocusParam)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams])
  const pendingLevels = db.levelRequests.filter(r => r.status === 'pending').length
  const [newsForm, setNewsForm] = useState<any>(null)
  const [bannerForm, setBannerForm] = useState<any>(null)
  const [setForm, setSetForm] = useState({ ...db.settings })
  // Re-seed the settings form from the latest server settings every time
  // the tab opens AND when hydration lands while the form is still
  // pristine (untouched since seeding) — the mount-time snapshot went
  // stale and Save clobbered newer fees changed elsewhere. A dirty form
  // is never overwritten; Save sends only fields changed vs the seed.
  const [setSeed, setSetSeed] = useState(() => JSON.stringify(db.settings))
  useEffect(() => { if (tab === 'settings') { setSetForm({ ...db.settings }); setSetSeed(JSON.stringify(db.settings)) } }, [tab]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (tab !== 'settings') return
    if (JSON.stringify(setForm) === setSeed && JSON.stringify(db.settings) !== setSeed) { setSetForm({ ...db.settings }); setSetSeed(JSON.stringify(db.settings)) }
  }, [db.settings, tab]) // eslint-disable-line react-hooks/exhaustive-deps
  const [pmList, setPmList] = useState<PayMethod[] | null>(null)
  const [pmSeed, setPmSeed] = useState('')
  useEffect(() => { if (tab === 'payments') { setPmList(db.settings.payMethods.map(m => ({ ...m }))); setPmSeed(JSON.stringify(db.settings.payMethods)) } }, [tab]) // eslint-disable-line react-hooks/exhaustive-deps -- fresh list each time the tab opens
  useEffect(() => {
    if (tab !== 'payments' || !pmList) return
    if (JSON.stringify(pmList) === pmSeed && JSON.stringify(db.settings.payMethods) !== pmSeed) { setPmList(db.settings.payMethods.map(m => ({ ...m }))); setPmSeed(JSON.stringify(db.settings.payMethods)) }
  }, [db.settings.payMethods, tab]) // eslint-disable-line react-hooks/exhaustive-deps
  // Features form: same pristine-reseed on hydration.
  const [featSeed, setFeatSeed] = useState('')
  useEffect(() => {
    if (tab !== 'features' || !feat) return
    const live = JSON.stringify({ deposits: true, withdrawals: true, trading: true, loans: true, registration: true, ...(db.settings.features ?? {}) })
    if (JSON.stringify(feat) === featSeed && live !== featSeed) { setFeat(JSON.parse(live)); setFeatSeed(live) }
  }, [db.settings.features, tab]) // eslint-disable-line react-hooks/exhaustive-deps
  const [pmEdit, setPmEdit] = useState<{ idx: number | null; draft: PayMethod } | null>(null)
  const [pmDel, setPmDel] = useState<PayMethod | null>(null)
  const savePm = () => {
    if (!pmEdit || !pmList) return
    const d = pmEdit.draft
    if (!d.label.trim()) return toast({ kind: 'error', title: d.kind === 'crypto' ? 'Enter the coin / asset' : d.kind === 'bank' ? 'Enter the bank name' : d.kind === 'mfs' ? 'Enter the provider name' : 'Enter a name' })
    const live = db.settings.payMethods
    // Owner's rule (2026-12-21): only ONE Binance Pay and ONE Bank account
    // can be added — edit the existing one instead. Crypto/MFS unlimited.
    if ((d.kind === 'binance' || d.kind === 'bank') && live.some(m => m.id !== d.id && m.kind === d.kind))
      return toast({ kind: 'error', title: d.kind === 'binance' ? 'Only one Binance Pay account can be added — edit the existing one.' : 'Only one Bank account can be added — edit the existing one.' })
    const dup = live.some(m => m.id !== d.id && m.kind === d.kind && (m.label ?? '').trim().toLowerCase() === d.label.trim().toLowerCase() && (d.kind === 'crypto' ? (m.network ?? '') === (d.network ?? '') : ((d.accountNumber ?? '') !== '' && (m.accountNumber ?? '') === (d.accountNumber ?? ''))))
    if (dup) return toast({ kind: 'error', title: 'Already added', body: 'This payment method is already in the list.' })
    // Apply the edit onto the LIVE list (by id), never the tab-open
    // snapshot — a method added/removed elsewhere must not be clobbered.
    const next = pmEdit.idx === null ? [...live, d] : live.map(m => m.id === d.id ? d : m)
    void confirmToast(updateSettings({ payMethods: next }) as unknown, { kind: 'success', title: 'Payment method saved', body: 'Add Money now shows the updated list.' }).then(ok => { if (ok) { setPmList(next.map(m => ({ ...m }))); setPmSeed(JSON.stringify(next)) } })
    setPmEdit(null)
  }
  const deletePm = () => {
    if (!pmDel || !pmList) return
    const next = db.settings.payMethods.filter(m => m.id !== pmDel.id)
    void confirmToast(updateSettings({ payMethods: next }) as unknown, { kind: 'success', title: 'Payment method removed', body: 'Customers no longer see it in Add Money.' }).then(ok => { if (ok) { setPmList(next.map(m => ({ ...m }))); setPmSeed(JSON.stringify(next)) } })
    setPmDel(null)
  }
  const [levelForms, setLevelForms] = useState<Record<number, any>>({})
  const [feeInputs, setFeeInputs] = useState<Record<string, string>>({})

  const stats = useMemo(() => {
    const plain = db.users.filter(u => u.role === 'user')
    return {
      users: plain.length, active: plain.filter(u => u.status === 'active').length,
      totalBalance: db.wallets.reduce((s, w) => s + w.available + w.locked, 0),
      deposits: db.deposits.filter(d => d.status === 'approved').reduce((s, d) => s + d.amount, 0),
      withdrawals: db.withdrawals.filter(d => d.status === 'completed').reduce((s, d) => s + d.amount, 0),
      transfers: db.txs.filter(t => t.category === 'send' && t.status === 'completed').reduce((s, t) => s + t.amount, 0),
      fees: db.txs.reduce((s, t) => s + (t.status === 'completed' ? t.fee : 0), 0),
      // db.referralEarnings is never populated — real payouts are the completed 'referral' transactions.
      refPaid: db.txs.filter(t => t.category === 'referral' && t.status === 'completed').reduce((sum, t) => sum + t.amount, 0),
      pendingDeposits: db.deposits.filter(d => d.status === 'pending'),
      pendingWithdrawals: db.withdrawals.filter(d => d.status === 'pending'),
      pendingLoans: db.loans.filter(d => d.status === 'pending'),
      pendingKyc: db.users.filter(u => u.kyc === 'pending'),
    }
  }, [db])
  const tabBadges: Record<string, number> = {
    deposits: stats.pendingDeposits.length,
    withdrawals: stats.pendingWithdrawals.length,
    kyc: stats.pendingKyc.length,
    loans: stats.pendingLoans.length,
    levels: pendingLevels,
    support: db.tickets.filter(t => t.status === 'pending').length,
  }
  const chartData = useMemo(() => {
    const days: Record<string, { ts: number; volume: number }> = {}
    db.txs.forEach(t => { if (t.status !== 'completed') return; const d = new Date(t.createdAt); const k = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }); const dayTs = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); days[k] = days[k] ?? { ts: dayTs, volume: 0 }; days[k].volume += t.amount })
    return Object.entries(days).sort((a, b) => a[1].ts - b[1].ts).slice(-7).map(([name, v]) => ({ name, volume: v.volume }))
  }, [db.txs])
  const myNotifs = byDateDesc(db.notifications.filter(n => n.userId === user?.id))
  const myUnread = myNotifs.filter(n => !n.read).length
  const openNotif = (n: typeof myNotifs[number]) => {
    markRead(n.id); setNotifOpen(false)
    const link = n.link ?? ''
    const tabM = link.match(/tab=([a-z]+)/); const userM = link.match(/user=([A-Za-z0-9-]+)/)
    const kindTab: Record<string, string> = { support: 'support', deposit: 'deposits', withdraw: 'withdrawals', loan: 'loans', kyc: 'kyc', upgrade: 'levels' }
    const rawTarget = tabM?.[1] ?? kindTab[n.kind] ?? 'overview'
    const target = rawTarget === 'content' ? 'news' : rawTarget === 'finance' ? 'deposits' : rawTarget
    if (TABS.some(x => x.id === target)) goTab(target)
    if (userM) { const du = db.users.find(x => x.id === userM[1]); if (du) openUser(du) }
  }
  if (!user) return null
  const nameOf = (id: string) => db.users.find(u => u.id === id)?.name ?? id

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      {decision.el}
      <header className="sticky top-0 z-30 bg-white/85 dark:bg-slate-950/85 backdrop-blur-xl border-b border-slate-200/60 dark:border-slate-800" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
        <div className="nw-admin-wrap nw-admin-gutter nw-header-inner h-16 md:h-[4.5rem] flex items-center gap-2 sm:gap-3">
          <button onClick={() => setMenuOpen(true)} aria-label="Open menu" className={`${iconBtnCls} bg-slate-100 dark:bg-slate-800 lg:hidden`}><Menu size={18} /></button>
          <h1 className="font-extrabold text-base sm:text-lg flex items-center gap-2 min-w-0 flex-1"><ShieldCheck size={20} className="text-amber-500 shrink-0" /> <span className="truncate">Admin Panel</span></h1>
          <div className="ml-auto flex shrink-0 gap-1.5 sm:gap-2">
            <button onClick={openSearch} aria-label="Search" className={`${iconBtnCls} bg-slate-100 dark:bg-slate-800`}><Search size={18} /></button>
            <button onClick={() => setNotifOpen(true)} aria-label="Notifications" className={`${iconBtnCls} relative bg-slate-100 dark:bg-slate-800`}><Bell size={18} />{myUnread > 0 && <span className="absolute -top-0.5 -right-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-rose-500 text-white text-[10px] font-extrabold inline-flex items-center justify-center">{myUnread}</span>}</button>
            <Link to="/" aria-label="Back to user app" title="Back to user app" className={`${iconBtnCls} bg-slate-100 dark:bg-slate-800`}><ArrowLeft size={18} /></Link>
          </div>
        </div>
      </header>

      <Modal open={searchOpen} onClose={closeSearch} title="Search everything" size="lg">
        {(() => {
          const sq = searchQ.trim().toLowerCase()
          const sUsers = sq ? db.users.filter(u => (u.name + ' ' + u.email + ' ' + u.username + ' ' + u.id).toLowerCase().includes(sq)).slice(0, 5) : []
          const sTxs = sq ? byDateDesc(db.txs.filter(t => (t.id + ' ' + t.title + ' ' + (t.method ?? '') + ' ' + (t.counterparty ?? '')).toLowerCase().includes(sq))).slice(0, 5) : []
          return (
            <div className="space-y-4">
              <Input placeholder="Name, email, username, transaction ID…" value={searchQ} onChange={e => setSearchQ(e.target.value)} />
              {sq && sUsers.length === 0 && sTxs.length === 0 && <Empty title="No matches" body="Try a name, an email or a transaction ID like TXN-…" />}
              {sUsers.length > 0 && <div>
                <p className="text-[11px] font-extrabold uppercase tracking-[0.15em] text-slate-500 dark:text-slate-400 mb-2">Users</p>
                <div className="space-y-1.5">{sUsers.map(u => (
                  <button key={u.id} onClick={() => { closeSearch(); setSearchQ(''); openUser(u) }} className="w-full flex items-center gap-3 rounded-2xl border border-slate-200/70 dark:border-slate-800 p-3 text-left hover:border-violet-300 transition">
                    <Avatar name={u.name} photo={u.photo} />
                    <span className="flex-1 min-w-0"><span className="block font-bold text-sm truncate">{u.name}</span><span className="block text-xs text-slate-500 dark:text-slate-400 truncate">{u.email} · @{u.username}</span></span>
                    <span className="shrink-0"><Badge tone={u.role === 'admin' ? 'amber' : 'slate'}>{u.role === 'admin' ? 'Admin' : 'Level ' + u.level}</Badge></span>
                  </button>
                ))}</div>
              </div>}
              {sTxs.length > 0 && <div>
                <p className="text-[11px] font-extrabold uppercase tracking-[0.15em] text-slate-500 dark:text-slate-400 mb-2">Transactions</p>
                <div className="space-y-1.5">{sTxs.map(t => (
                  <button key={t.id} onClick={() => { closeSearch(); setSearchQ(''); openTx(t.id) }} className="w-full flex items-center gap-3 rounded-2xl border border-slate-200/70 dark:border-slate-800 p-3 text-left hover:border-violet-300 transition">
                    <TxDirIcon dir={txDirection(t.category, t.amount)} />
                    <span className="flex-1 min-w-0"><span className="block font-bold text-sm truncate">{t.title}</span><span className="block text-xs text-slate-500 dark:text-slate-400 truncate">{t.id} · {fmtDateLocale(t.createdAt, lang, true)}</span></span>
                    <span className={`font-extrabold text-sm shrink-0 whitespace-nowrap ${txAmountCls(txDirection(t.category, t.amount))}`}>{txSign(txDirection(t.category, t.amount))}{usdt(Math.abs(t.amount))}</span>
                  </button>
                ))}</div>
              </div>}
            </div>
          )
        })()}
      </Modal>

      <Modal open={notifOpen} onClose={() => setNotifOpen(false)} title="Admin notifications" size="lg">
        <div className="space-y-2">
          {myUnread > 0 && <button onClick={markAllRead} className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-slate-200 dark:border-slate-700 px-3.5 py-2 text-xs font-bold text-violet-600 dark:text-violet-400 active:scale-95 transition"><CheckCheck size={14} /> Mark all read ({myUnread})</button>}
          {myNotifs.length === 0 ? <Empty title="No notifications" body="Deposit, KYC, upgrade, loan and support alerts will appear here." /> : myNotifs.slice(0, capN('notifs')).map(n => (
            <button key={n.id} onClick={() => openNotif(n)} className="w-full text-left">
              <div className={`rounded-2xl border border-slate-200/70 dark:border-slate-800 p-3.5 flex gap-3 items-start ${!n.read ? 'border-l-4 border-l-violet-500 bg-violet-50/50 dark:bg-violet-500/5' : 'opacity-75'}`}>
                <div className="p-2 rounded-xl bg-violet-100 dark:bg-violet-500/15 text-violet-600 shrink-0"><Bell size={15} /></div>
                <div className="flex-1 min-w-0"><p className="font-bold text-sm break-words">{n.title} {!n.read && <span className="ml-1 inline-block w-2 h-2 rounded-full bg-rose-500" />}</p><p className="text-sm text-slate-500 dark:text-slate-400 break-words">{n.body}</p><p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 capitalize">{n.kind} · {fmtDateLocale(n.createdAt, lang, true)}</p></div>
              </div>
            </button>
          ))}
          {capMore('notifs', myNotifs.length)}
        </div>
      </Modal>

      {menuOpen && <div className="fixed inset-0 z-40 bg-slate-950/60 backdrop-blur-sm lg:hidden" onClick={() => setMenuOpen(false)} />}
      <div className="nw-admin-wrap lg:flex lg:items-start">
        {/* Sidebar menu — a slide-in drawer on mobile (hamburger in the header), a fixed sidebar on desktop */}
        <aside className={`nw-admin-sidebar nw-admin-gutter fixed inset-y-0 left-0 z-50 flex w-72 md:w-80 lg:w-72 xl:w-80 shrink-0 flex-col overflow-y-auto border-r border-slate-200/60 dark:border-slate-800 bg-white dark:bg-slate-900 py-4 shadow-2xl transition-transform duration-300 lg:sticky lg:top-[4.5rem] lg:z-auto lg:h-[calc(100dvh-4.5rem)] lg:bg-white/70 lg:dark:bg-slate-900/40 lg:backdrop-blur-xl lg:shadow-none ${menuOpen ? 'translate-x-0' : '-translate-x-full'} lg:translate-x-0`} style={{ paddingTop: 'calc(1rem + env(safe-area-inset-top))', paddingBottom: 'calc(1rem + env(safe-area-inset-bottom))' }}>
          <div className="flex items-center justify-between px-3 pb-2">
            <p className="text-[11px] font-extrabold uppercase tracking-[0.18em] text-slate-500 dark:text-slate-400">Menu</p>
            <button onClick={() => setMenuOpen(false)} aria-label="Close menu" className={`${iconBtnCls} -my-2 bg-slate-100 dark:bg-slate-800 lg:hidden`}><X size={16} /></button>
          </div>
          <nav className="space-y-1">
            <AdminMenuNav tabs={visibleTabs} badges={tabBadges} active={tab} onGo={goTab} />
          </nav>
          <div className="mt-auto pt-4">
            <AdminVersionLabel />
            <div className="flex items-center gap-3 rounded-2xl bg-slate-100/80 dark:bg-slate-800/70 p-3">
              <Avatar name={user.name} photo={user.photo} />
              <div className="flex-1 min-w-0"><p className="font-extrabold text-sm truncate">{user.name}</p><p className="text-xs text-slate-500 dark:text-slate-400 truncate">{user.email}</p></div>
              <Badge tone="amber">Admin</Badge>
            </div>
          </div>
        </aside>
        <main className="nw-admin-gutter flex-1 min-w-0 w-full py-6 md:py-8 pb-16">
        {tab === 'overview' && (
          <div className="space-y-4 anim-fade-up">
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              {[['Registered customers', stats.users], ['Active users', stats.active], ['Total wallet balance · USDT', fmtStatBdt(stats.totalBalance, db.settings.bdtPerUsd)], ['Revenue (fees) · USDT', fmtStatBdt(Math.round(stats.fees), db.settings.bdtPerUsd)],
                ['Total deposits · USDT', fmtStatBdt(stats.deposits, db.settings.bdtPerUsd)], ['Total withdrawals · USDT', fmtStatBdt(stats.withdrawals, db.settings.bdtPerUsd)], ['Total transfers · USDT', fmtStatBdt(stats.transfers, db.settings.bdtPerUsd)], ['Referral commissions paid · USDT', fmtStatBdt(stats.refPaid, db.settings.bdtPerUsd)],
                ['Pending deposits', stats.pendingDeposits.length], ['Pending withdrawals', stats.pendingWithdrawals.length], ['Pending loans', stats.pendingLoans.length], ['Pending KYC', stats.pendingKyc.length],
              ].map(([k, v]) => (
                <Card key={k as string} className="p-3.5 sm:p-4 min-w-0"><p className="text-[11px] uppercase font-bold text-slate-500 dark:text-slate-400 break-words">{k}</p><p className="font-extrabold mt-1 tabular-nums break-words leading-tight text-[clamp(0.95rem,4.5vw,1.25rem)]">{v}</p></Card>
              ))}
            </div>
            <Card className="p-5">
              <h3 className="font-extrabold mb-3">Transaction volume (completed) · USDT</h3>
              <div className="h-52 min-w-0"><ResponsiveContainer width="100%" height="100%"><BarChart data={chartData} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}><XAxis dataKey="name" fontSize={10} interval="preserveStartEnd" minTickGap={28} tickMargin={8} /><YAxis fontSize={10} width={42} tickFormatter={(v: any) => fmtCompactUsdt(Number(v), db.settings.bdtPerUsd)} /><Tooltip formatter={(v: any) => [usdt(Number(v)), 'Volume']} /><Bar dataKey="volume" fill="#8b5cf6" radius={[8, 8, 0, 0]} maxBarSize={44} /></BarChart></ResponsiveContainer></div>
            </Card>
            <Card className="p-5">
              <h3 className="font-extrabold mb-2">Recent transactions</h3>
              {byDateDesc(db.txs).slice(0, 8).map(t => (
                <div key={t.id} className="flex items-center gap-3 py-2 border-b border-slate-100 dark:border-slate-800 last:border-0 text-sm">
                  <div className="flex-1 min-w-0"><p className="font-semibold truncate">{t.title}</p><p className="text-xs text-slate-500 dark:text-slate-400 truncate">{nameOf(t.userId)} · {t.id} · {fmtDateLocale(t.createdAt, lang, true)}</p></div>
                  <span className="font-bold shrink-0 whitespace-nowrap">{usdt(t.amount)}</span><span className="shrink-0 hidden min-[430px]:inline-flex"><Badge tone={statusTone(t.status)}>{humanLabel(tr, 'st', t.status)}</Badge></span>
                </div>
              ))}
            </Card>
          </div>
        )}

        {tab === 'deposits' && (
          <div className="space-y-6 anim-fade-up">
                        <section>
              <h3 className="font-extrabold mb-3">Deposit requests</h3>
              {db.deposits.length === 0 ? <Card><Empty title="No deposit requests" /></Card> : <div className="space-y-2 lg:space-y-0 lg:grid lg:grid-cols-2 lg:gap-2 lg:items-start">{byDateDesc(db.deposits).slice(0, capN('deposits')).map(d => (
                <Card key={d.id} className="p-4 flex flex-wrap items-center gap-3">
                  <div className="basis-full sm:basis-auto sm:flex-1 min-w-0"><p className="font-bold break-words">{usdt(d.amount)} · {d.method} — {nameOf(d.userId)}</p><p className="text-xs text-slate-500 dark:text-slate-400 break-all">{d.id} · TrxID {d.trxId}{d.receipt && !d.receipt.startsWith('data:image') ? ' · Receipt: ' + d.receipt : ''} · {fmtDateLocale(d.createdAt, lang, true)}</p>
                  {(() => { const rc = d.receipt?.startsWith('data:image') ? d.receipt : blobCache['dep:' + d.id]; return rc ? <a href={rc} target="_blank" rel="noreferrer" className="inline-block mt-1.5"><img loading="lazy" decoding="async" src={rc} alt="Payment receipt" className="h-20 w-auto max-w-full sm:max-w-[220px] rounded-xl border border-slate-200 dark:border-slate-700 object-contain bg-slate-50 dark:bg-slate-800" /><span className="block text-[11px] font-bold text-violet-600 mt-1"><Paperclip size={12} className="inline -mt-0.5 mr-1" aria-hidden />View receipt</span></a> : d.hasReceipt ? <button onClick={() => void loadReceipt(d.id)} className="mt-1.5 inline-flex min-h-11 items-center text-[11px] font-bold text-violet-600"><Paperclip size={12} className="inline -mt-0.5 mr-1" aria-hidden />Load receipt</button> : null })()}<p className="mt-1 flex gap-1.5 flex-wrap"><span className={`text-[10px] font-extrabold px-2 py-0.5 rounded-full ${d.verification === 'auto' ? 'bg-violet-100 text-violet-700 dark:bg-violet-500/15 dark:text-violet-300' : 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400'}`}>{d.verification === 'auto' ? 'AUTO-VERIFY (tagged — admin-reviewed for now)' : 'MANUAL REVIEW'}</span>{d.providerRef && <span className="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">PROVIDER {d.providerRef}</span>}</p></div>
                  <Badge tone={statusTone(d.status)}>{humanLabel(tr, 'st', d.status)}</Badge>
                  {d.status === 'pending' && <><Btn variant="success" className="min-h-11" busy={decision.busyKey === 'dep-' + d.id} disabled={!!decision.busyKey} onClick={() => decision.ask('dep-' + d.id, 'Approve deposit?', 'Approve ' + usdt(d.amount) + ' deposit from ' + nameOf(d.userId) + ' via ' + d.method + '? The amount will be credited to their wallet.', 'Approve', false, () => decideDeposit(d.id, true))}><Check size={15} /> Approve</Btn><Btn variant="outline" className="min-h-11 !text-rose-600 dark:!text-rose-400 !border-rose-300 dark:!border-rose-500/40" busy={decision.busyKey === 'depr-' + d.id} disabled={!!decision.busyKey} onClick={() => decision.ask('depr-' + d.id, 'Reject deposit?', 'Reject ' + usdt(d.amount) + ' deposit from ' + nameOf(d.userId) + ' via ' + d.method + '? Nothing will be credited.', 'Reject', true, () => decideDeposit(d.id, false))}><X size={15} /> Reject</Btn></>}
                </Card>
              ))}</div>}
              {capMore('deposits', db.deposits.length)}
            </section>
            <Card className="p-5">
              <h3 className="font-extrabold mb-2">Ledger integrity</h3>
              <p className="text-sm text-slate-500">Completed transactions: <b>{db.txs.filter(t => t.status === 'completed').length}</b> · Fees collected: <b className="text-emerald-600">{usdt(Math.round(stats.fees))}</b> · Referral commissions paid: <b className="text-emerald-600">{usdt(stats.refPaid)}</b></p>
              <p className="text-sm text-slate-500 mt-1">Every money movement is recorded on the server with its amount, fee and status, so balances can be reconciled against the transaction history.</p>
              <p className="text-sm text-slate-500 mt-1">Balances are never edited directly outside audited adjustments (see Users tab), which are recorded in the statement like any other movement.</p>
            </Card>
          </div>
        )}

        {tab === 'withdrawals' && (
          <div className="space-y-6 anim-fade-up">
            <section>
              <h3 className="font-extrabold mb-3">Withdrawal requests</h3>
              {db.withdrawals.length === 0 ? <Card><Empty title="No withdrawal requests" /></Card> : <div className="space-y-2 lg:space-y-0 lg:grid lg:grid-cols-2 lg:gap-2 lg:items-start">{byDateDesc(db.withdrawals).slice(0, capN('withdrawals')).map(d => (
                <Card key={d.id} className="p-4 flex flex-wrap items-center gap-3">
                  <div className="basis-full sm:basis-auto sm:flex-1 min-w-0"><p className="font-bold break-words">{usdt(d.amount)} · {d.method} — {nameOf(d.userId)}</p><p className="text-xs text-slate-500 dark:text-slate-400 break-all">{d.id} → {d.destination} · fee {usdt(d.fee)} · payable {usdt(d.amount - d.fee)} · {fmtDateLocale(d.createdAt, lang, true)}</p></div>
                  <Badge tone={statusTone(d.status)}>{humanLabel(tr, 'st', d.status)}</Badge>
                  {d.status === 'pending' && <><Btn variant="success" className="min-h-11" busy={decision.busyKey === 'wd-' + d.id} disabled={!!decision.busyKey} onClick={() => decision.ask('wd-' + d.id, 'Complete cash out?', 'Pay out ' + usdt(d.amount - d.fee) + ' (of ' + usdt(d.amount) + ') to ' + nameOf(d.userId) + ' via ' + d.method + ' → ' + d.destination + '? Make sure the external payment is sent first.', 'Complete', false, () => decideWithdraw(d.id, true))}><Check size={15} /> Complete</Btn><Btn variant="outline" className="min-h-11 !text-rose-600 dark:!text-rose-400 !border-rose-300 dark:!border-rose-500/40" busy={decision.busyKey === 'wdr-' + d.id} disabled={!!decision.busyKey} onClick={() => decision.ask('wdr-' + d.id, 'Reject cash out?', 'Reject ' + usdt(d.amount) + ' cash out for ' + nameOf(d.userId) + ' via ' + d.method + '? The locked amount returns to their balance.', 'Reject', true, () => decideWithdraw(d.id, false))}><X size={15} /> Reject</Btn></>}
                </Card>
              ))}</div>}
              {capMore('withdrawals', db.withdrawals.length)}
            </section>
          </div>
        )}

        {tab === 'users' && (() => {
          const allTags = [...new Set(db.users.flatMap(u => u.adminTags ?? []))].sort((a, b) => a.localeCompare(b))
          const shownUsers = db.users.filter(u => (u.name + u.email + u.username + u.id).toLowerCase().includes(userQ.toLowerCase()) && (!userTagFilter || (u.adminTags ?? []).includes(userTagFilter)))
          return (
          <div className="anim-fade-up">
            <input value={userQ} onChange={e => { setUserQ(e.target.value); resetCap('users') }} placeholder="Search users by name, email, username, ID…" aria-label="Search users" autoComplete="off" className="w-full rounded-2xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800/70 px-4 py-3 mb-4 text-base min-h-11 outline-none focus:ring-2 focus:ring-violet-500" />
            {allTags.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mb-4">
                <button aria-pressed={!userTagFilter} onClick={() => { setUserTagFilter(null); resetCap('users') }} className={'px-3.5 min-h-11 rounded-full text-xs font-extrabold transition ' + (!userTagFilter ? 'bg-violet-600 text-white shadow' : 'bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-500')}>All</button>
                {allTags.map(tg => (
                  <button key={tg} aria-pressed={userTagFilter === tg} onClick={() => { setUserTagFilter(userTagFilter === tg ? null : tg); resetCap('users') }} className={'px-3.5 min-h-11 rounded-full text-xs font-extrabold transition ' + (userTagFilter === tg ? 'bg-violet-600 text-white shadow' : 'bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-500')}>{tg} ({db.users.filter(u => (u.adminTags ?? []).includes(tg)).length})</button>
                ))}
              </div>
            )}
            <div className="space-y-2 lg:space-y-0 lg:grid lg:grid-cols-2 xl:grid-cols-3 lg:gap-2 lg:items-start">
              {shownUsers.length === 0 ? <Card><Empty title="No users match" body={userTagFilter ? 'No user carries the “' + userTagFilter + '” tag with this search.' : 'Try a different search.'} /></Card> : shownUsers.slice(0, capN('users')).map(u => (
                  <Card key={u.id} className="p-4">
                    <div className="flex items-center gap-3 cursor-pointer" onClick={() => openUser(u)} title="Open user details">
                      <Avatar name={u.name} photo={u.photo} />
                      <div className="flex-1 min-w-0">
                        <p className="font-bold truncate">{u.name}</p>
                        <p className="text-xs text-slate-500 dark:text-slate-400 truncate">{u.email}</p>
                        {((u.adminTags?.length ?? 0) > 0 || (u.blockedFeatures?.length ?? 0) > 0) && (
                          <div className="flex flex-wrap gap-1.5 mt-1.5">
                            {(u.adminTags ?? []).map(tg => <span key={tg} className="px-2 py-0.5 rounded-full bg-violet-100 text-violet-700 dark:bg-violet-500/15 dark:text-violet-300 text-[11px] font-extrabold">{tg}</span>)}
                            {(u.blockedFeatures?.length ?? 0) > 0 && <Badge tone="red">Blocked: {(u.blockedFeatures ?? []).map(featureBlockLabel).join(', ')}</Badge>}
                          </div>
                        )}
                      </div>
                      <span className="shrink-0"><Badge tone={u.kyc === 'verified' ? 'green' : 'amber'}>{u.kyc === 'verified' ? 'Verified' : 'Unverified'}</Badge></span>
                    </div>
                  </Card>
              ))}
            </div>
              {capMore('users', shownUsers.length)}
          </div>
          )
        })()}

        {tab === 'coin' && <CoinTab db={db} openUser={openUser} />}

        {tab === 'kyc' && (() => {
          const pending = db.users.filter(u => u.kyc === 'pending')
          const verified = db.users.filter(u => u.kyc === 'verified')
          const none = db.users.filter(u => u.kyc !== 'pending' && u.kyc !== 'verified')
          const docLabel = (t?: string) => t === 'passport' ? 'Passport' : t === 'driving' ? 'Driving Licence' : 'National ID'
          return (
            <div className="anim-fade-up space-y-5">
              <div className="grid grid-cols-3 gap-2 sm:gap-3">
                <Card className="p-2.5 sm:p-4 min-w-0"><p className="text-[10px] sm:text-[11px] font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400 leading-tight break-words">Pending review</p><p className="font-extrabold mt-1 tabular-nums break-words leading-tight text-[clamp(0.9rem,4.5vw,1.25rem)]">{pending.length}</p><p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Waiting for a decision</p></Card>
                <Card className="p-2.5 sm:p-4 min-w-0"><p className="text-[10px] sm:text-[11px] font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400 leading-tight break-words">Verified</p><p className="font-extrabold mt-1 tabular-nums break-words leading-tight text-[clamp(0.9rem,4.5vw,1.25rem)]">{verified.length}</p><p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Identity confirmed</p></Card>
                <Card className="p-2.5 sm:p-4 min-w-0"><p className="text-[10px] sm:text-[11px] font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400 leading-tight break-words">Not submitted</p><p className="font-extrabold mt-1 tabular-nums break-words leading-tight text-[clamp(0.9rem,4.5vw,1.25rem)]">{none.length}</p><p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">No documents yet</p></Card>
              </div>
              <section>
                <h3 className="font-extrabold mb-3"><Hourglass size={17} className="inline -mt-0.5 mr-1.5 text-amber-500" aria-hidden />Waiting for review</h3>
                {pending.length === 0 ? <Empty title="No pending submissions" body="New KYC submissions will appear here with their documents and face photo." /> : (
                  <div className="space-y-2 lg:space-y-0 lg:grid lg:grid-cols-2 lg:gap-2 lg:items-start">{pending.slice(0, capN('kycPending')).map(u => {
                    const photos = kycPhotos[u.id]
                    return (
                      <div key={u.id} id={'kyc-card-' + u.id}>
                      <Card className={`p-4 ${kycFocus === u.id ? 'ring-2 ring-violet-500' : ''}`}>
                        <div className="flex flex-wrap items-center gap-3">
                          <Avatar name={u.name} photo={u.photo} />
                          <div className="flex-1 min-w-0 basis-[calc(100%-52px)] sm:basis-auto"><p className="font-bold truncate">{u.name}</p><p className="text-xs text-slate-500 dark:text-slate-400 break-all">@{u.username} · {u.email}</p>
                            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 break-all"><FileText size={13} className="inline -mt-0.5 mr-1" aria-hidden />{docLabel(u.kycDocType)} · <span className="font-mono">{u.kycDocNumber ?? '—'}</span>{u.kycSubmittedAt ? ' · submitted ' + fmtDateLocale(u.kycSubmittedAt, lang, true) : ''}</p></div>
                          <Badge tone="amber">pending</Badge>
                        </div>
                        <AutoCheckChips c={u.kycAutoChecks} />
                        {photos === undefined ? (
                          <Btn variant="outline" className="mt-3 min-h-11" onClick={() => loadKycPhotos(u)}>View documents & face photo</Btn>
                        ) : photos === 'loading' ? <div className="mt-3 flex items-center gap-2.5"><LogoLoader size={22} /><span className="text-xs text-slate-500 dark:text-slate-400">Loading photos…</span></div> : (
                          <div className="flex flex-wrap gap-3 mt-3 items-start">
                            {(photos.docPhoto || u.kycDocPhoto) && <figure className="flex-1 min-w-0 basis-[220px] lg:basis-[340px] max-w-full"><a href={photos.docPhoto || u.kycDocPhoto} target="_blank" rel="noreferrer" className="block"><img loading="lazy" decoding="async" src={photos.docPhoto || u.kycDocPhoto} alt="KYC document" className="h-40 sm:h-48 lg:h-64 w-full object-contain bg-slate-50 dark:bg-slate-800 rounded-xl border border-slate-200 dark:border-slate-700" /></a><figcaption className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 text-center">{docLabel(u.kycDocType)}</figcaption></figure>}
                            {(photos.facePhoto || u.kycFacePhoto) && <figure className="flex-1 min-w-0 basis-[160px] lg:basis-[240px] max-w-full"><a href={photos.facePhoto || u.kycFacePhoto} target="_blank" rel="noreferrer" className="block"><img loading="lazy" decoding="async" src={photos.facePhoto || u.kycFacePhoto} alt="KYC face scan" className="h-40 sm:h-48 lg:h-64 w-full object-contain bg-slate-50 dark:bg-slate-800 rounded-xl border border-slate-200 dark:border-slate-700" /></a><figcaption className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 text-center">Face photo</figcaption></figure>}
                            {!photos.docPhoto && !photos.facePhoto && !u.kycDocPhoto && !u.kycFacePhoto && <p className="text-xs text-slate-500 dark:text-slate-400">No photos found on the server for this submission.</p>}
                          </div>
                        )}
                        <div className="flex gap-2 mt-3">
                          <Btn variant="success" className="min-h-11" busy={decision.busyKey === 'kyc-' + u.id} disabled={!!decision.busyKey} onClick={() => decision.ask('kyc-' + u.id, 'Verify KYC?', 'Mark ' + u.name + ' (@' + u.username + ') as KYC verified? This unlocks Level 2 features, loans and the referral bonus.', 'Verify KYC', false, async () => { const e = await decideKyc(u.id, true); if (e) toast({ kind: 'error', title: e }) })}><Check size={15} /> Verify KYC</Btn>
                          <Btn variant="outline" className="min-h-11 !text-rose-600 dark:!text-rose-400 !border-rose-300 dark:!border-rose-500/40" busy={decision.busyKey === 'kycr-' + u.id} disabled={!!decision.busyKey} onClick={() => decision.ask('kycr-' + u.id, 'Reject KYC?', 'Reject the KYC submission from ' + u.name + ' (@' + u.username + ')? They will need to submit documents again.', 'Reject', true, async () => { const e = await decideKyc(u.id, false); if (e) toast({ kind: 'error', title: e }) })}><X size={15} /> Reject</Btn>
                        </div>
                      </Card>
                      </div>
                    )
                  {capMore('kycPending', pending.length)}
                  })}</div>
                )}
              </section>
              <section>
                <h3 className="font-extrabold mb-3"><ShieldCheck size={17} className="inline -mt-0.5 mr-1.5 text-emerald-500" aria-hidden />Verified users</h3>
                {verified.length === 0 ? <Empty title="No verified users yet" body="Users you verify will be listed here with their document details." /> : (
                  <div className="space-y-2 lg:space-y-0 lg:grid lg:grid-cols-2 lg:gap-2 lg:items-start">{verified.slice(0, capN('kycVerified')).map(u => (
                    <div key={u.id} id={'kyc-card-' + u.id}>
                    <Card className={`p-4 ${kycFocus === u.id ? 'ring-2 ring-violet-500' : ''}`}><div className="flex flex-wrap items-center gap-3">
                      <Avatar name={u.name} photo={u.photo} />
                      <div className="flex-1 min-w-0 basis-[calc(100%-52px)] sm:basis-auto"><p className="font-bold truncate">{u.name}</p><p className="text-xs text-slate-500 dark:text-slate-400 break-all">@{u.username} · {u.email}</p>
                        {u.kycDocType === 'manual' ? <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5"><ShieldCheck size={13} className="inline -mt-0.5 mr-1" aria-hidden />Verified by NovaWallet — manual verification, no documents submitted</p> : u.kycDocType && <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 break-all"><FileText size={13} className="inline -mt-0.5 mr-1" aria-hidden />{docLabel(u.kycDocType)} · <span className="font-mono">{u.kycDocNumber}</span>{u.kycSubmittedAt ? ' · submitted ' + fmtDateLocale(u.kycSubmittedAt, lang, true) : ''}</p>}</div>
                      <Badge tone="green">Verified</Badge>
                    </div></Card>
                    </div>
                  ))}</div>
                )}
                  {capMore('kycVerified', verified.length)}
              </section>
              {none.length > 0 && (
                <section>
                  <h3 className="font-extrabold mb-1">Unverified — not submitted</h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mb-3">These users never submitted documents. If you know a customer personally, you can verify them manually — their profile will then show a plain <b>“Verified”</b> badge.</p>
                  <div className="space-y-2 lg:space-y-0 lg:grid lg:grid-cols-2 lg:gap-2 lg:items-start">{none.slice(0, capN('kycNone')).map(u => (
                    <div key={u.id} id={'kyc-card-' + u.id}>
                    <Card className={`p-4 ${kycFocus === u.id ? 'ring-2 ring-violet-500' : ''}`}><div className="flex flex-wrap items-center gap-3">
                      <Avatar name={u.name} photo={u.photo} />
                      <div className="flex-1 min-w-0 basis-[calc(100%-52px)] sm:basis-auto"><p className="font-bold truncate">{u.name}</p><p className="text-xs text-slate-500 dark:text-slate-400 break-all">@{u.username} · {u.email}</p></div>
                      <Btn variant="success" className="min-h-11" onClick={() => { setManualReason(''); setManualFor(u) }}>Verify manually</Btn>
                      <Badge tone="slate">Not submitted</Badge>
                    </div></Card>
                    </div>
                  ))}</div>
                  {capMore('kycNone', none.length)}
                </section>
              )}
            </div>
          )
        })()}

        {tab === 'loans' && (
          <div className="anim-fade-up space-y-2">
            {db.loans.length === 0 ? <Card><Empty title="No loan applications" /></Card> : <div className="space-y-2 lg:space-y-0 lg:grid lg:grid-cols-2 lg:gap-2 lg:items-start">{byDateDesc(db.loans).slice(0, capN('loans')).map(l => (
              <Card key={l.id} className="p-4">
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex-1 min-w-0 basis-full sm:basis-auto"><p className="font-bold break-words">{l.id} · {usdt(l.amount)} — {nameOf(l.userId)}</p><p className="text-xs text-slate-500 dark:text-slate-400 break-words">{l.months} mo · {l.ratePct}% · EMI {usdt(l.emi)} · Total {usdt(l.totalPayable)} · Paid {usdt(l.paid)} · {fmtDateLocale(l.createdAt, lang, true)}</p>
                    {l.status === 'active' && l.paid < l.totalPayable * 0.3 && <p className="text-xs text-amber-600 font-bold mt-0.5">Watch: low repayment progress</p>}</div>
                  <Badge tone={statusTone(l.status)}>{humanLabel(tr, 'st', l.status)}</Badge>
                  {l.status === 'pending' && <><Btn variant="success" className="min-h-11" busy={decision.busyKey === 'loan-' + l.id} disabled={!!decision.busyKey} onClick={() => decision.ask('loan-' + l.id, 'Approve & disburse loan?', 'Disburse ' + usdt(l.amount) + ' to ' + nameOf(l.userId) + ' over ' + l.months + ' months (EMI ' + usdt(l.emi) + ')? The money leaves the platform balance immediately.', 'Approve & disburse', false, () => decideLoan(l.id, true))}>Approve & disburse</Btn><Btn variant="outline" className="min-h-11 !text-rose-600 dark:!text-rose-400 !border-rose-300 dark:!border-rose-500/40" busy={decision.busyKey === 'loanr-' + l.id} disabled={!!decision.busyKey} onClick={() => decision.ask('loanr-' + l.id, 'Reject loan?', 'Reject the ' + usdt(l.amount) + ' loan application from ' + nameOf(l.userId) + '?', 'Reject', true, () => decideLoan(l.id, false))}>Reject</Btn></>}
                </div>
                {l.applicantName && (
                  <div className="mt-3 rounded-2xl bg-slate-50 dark:bg-slate-800/60 p-3.5 flex gap-3.5">
                    <div className="flex flex-col gap-2 shrink-0">
                      {(() => { const ph = l.photo || blobCache['loan:' + l.id]; const idp = l.idPhoto || blobCache['loanid:' + l.id]; return <>{ph && <img loading="lazy" decoding="async" src={ph} alt={l.applicantName} title="Applicant photo" className="w-16 h-16 rounded-2xl object-cover" />}{idp && <img loading="lazy" decoding="async" src={idp} alt="ID photo" title="ID photo" className="w-16 h-16 sm:w-20 sm:h-20 rounded-2xl object-contain bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700" />}{!ph && (l.hasPhoto || l.hasIdPhoto) && <button onClick={() => void loadLoanPhoto(l.id)} className="inline-flex min-h-11 items-center text-[11px] font-bold text-violet-600">Load photos</button>}</> })()}
                      {l.idPhoto && <img loading="lazy" decoding="async" src={l.idPhoto} alt="ID document" title={l.idType ?? 'ID'} className="w-16 h-16 sm:w-20 sm:h-20 rounded-2xl object-contain bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700" />}
                    </div>
                    <div className="grid sm:grid-cols-2 gap-x-5 gap-y-1 text-[13px] flex-1 min-w-0">
                      <p className="min-w-0 break-all"><span className="text-slate-500 dark:text-slate-400">Name:</span> <b>{l.applicantName}</b></p>
                      <p className="min-w-0 break-all"><span className="text-slate-500 dark:text-slate-400">Phone:</span> <b>{l.phone}</b></p>
                      <p className="min-w-0 break-all"><span className="text-slate-500 dark:text-slate-400">WhatsApp:</span> <b>{l.whatsapp}</b></p>
                      <p className="min-w-0 break-all"><span className="text-slate-500 dark:text-slate-400">{l.idType ?? 'NID'}:</span> <b>{l.nid}</b></p>
                      <p className="min-w-0 break-all"><span className="text-slate-500 dark:text-slate-400">Guarantor:</span> <b>{l.guarantorName}</b></p>
                      <p className="min-w-0 break-all"><span className="text-slate-500 dark:text-slate-400">Guarantor mobile:</span> <b>{l.guarantorPhone}</b></p>
                    </div>
                  </div>
                )}
                {(l.autoChecks || l.status === 'pending') && <AutoCheckChips c={l.autoChecks} loan />}
                <div className="mt-3 flex flex-wrap items-center gap-2.5 rounded-2xl border-2 border-dashed border-slate-200 dark:border-slate-700 px-3.5 py-3">
                  <p className="font-extrabold text-sm">Processing fee</p>
                  {l.processingFee ? <>
                    <span className="font-bold">{usdt(l.processingFee)}</span>
                    <Badge tone={l.feeStatus === 'paid' ? 'green' : l.feeStatus === 'submitted' ? 'violet' : 'amber'}>{l.feeStatus === 'paid' ? '✓ Paid' : l.feeStatus === 'submitted' ? 'Submitted — check & confirm' : 'Unpaid'}</Badge>
                    {l.feeStatus === 'submitted' && <span className="text-xs text-slate-500 break-all min-w-0">via {l.feeMethod} · Ref: <b className="font-mono">{l.feeTxRef}</b></span>}
                    {l.feeStatus === 'submitted' && <Btn variant="success" className="min-h-11" busy={saveKey === 'fee-' + l.id} disabled={!!saveKey} onClick={() => void runSave('fee-' + l.id, () => confirmToast(confirmLoanFee(l.id) as unknown, { kind: 'success', title: 'Fee marked as paid' }))}>Confirm fee paid</Btn>}
                  </> : <>
                    <div className="w-full min-[430px]:w-[150px]"><Input type="number" placeholder="Amount (USDT)" value={feeInputs[l.id] ?? ''} onChange={e => setFeeInputs(f => ({ ...f, [l.id]: e.target.value }))} /></div>
                    <Btn variant="outline" className="min-h-11" onClick={() => { const a = Number(feeInputs[l.id]); if (!a || a <= 0) return toast({ kind: 'error', title: 'Enter a fee amount' }); void confirmToast(setLoanFee(l.id, Math.round(a * db.settings.bdtPerUsd)) as unknown, { kind: 'success', title: 'Processing fee set', body: 'It now shows in the Loan section with a Pay button.' }) }}>Set fee</Btn>
                  </>}
                </div>
              </Card>
            ))}</div>}
            {capMore('loans', db.loans.length)}
            <Card className="p-5 text-sm text-slate-500">Loan config (limits, rate) lives in Settings. The payment options customers see for processing fees also live in Settings — one shared list with the main website (Add Money).</Card>
          </div>
        )}

        {tab === 'referrals' && (
          <div className="anim-fade-up space-y-4">
            <div className="grid grid-cols-3 gap-2 sm:gap-3">
              <Card className="p-2.5 sm:p-4 text-center min-w-0"><p className="text-[10px] sm:text-[11px] uppercase font-bold text-slate-500 dark:text-slate-400 leading-tight break-words">Commission rate (paid)</p><p className="font-extrabold mt-1 tabular-nums break-words leading-tight text-[clamp(0.9rem,4.5vw,1.25rem)]">{Number((db.settings.referralPct * 0.1).toFixed(2))}%</p><p className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">setting {db.settings.referralPct} × 0.1</p></Card>
              <Card className="p-2.5 sm:p-4 text-center min-w-0"><p className="text-[10px] sm:text-[11px] uppercase font-bold text-slate-500 dark:text-slate-400 leading-tight break-words">Total paid · USDT</p><p className="font-extrabold mt-1 tabular-nums break-all leading-tight text-[clamp(0.85rem,4vw,1.25rem)]">{fmtStatBdt(stats.refPaid, db.settings.bdtPerUsd)}</p></Card>
              <Card className="p-2.5 sm:p-4 text-center min-w-0"><p className="text-[10px] sm:text-[11px] uppercase font-bold text-slate-500 dark:text-slate-400 leading-tight break-words">Referred users</p><p className="font-extrabold mt-1 tabular-nums break-words leading-tight text-[clamp(0.9rem,4.5vw,1.25rem)]">{Math.max(db.users.reduce((sum, u) => sum + (u.referralTotal ?? u.referralCount ?? 0), 0), db.users.filter(u => u.referredBy).length)}</p></Card>
            </div>
            <Card className="p-5">
              <h3 className="font-extrabold mb-2">Suspicious referral check</h3>
              <p className="text-sm text-slate-500">Self-referrals are blocked at registration. Duplicate email/username signups are rejected. Accounts flagged: <b>{db.users.filter(u => u.status === 'suspended').length}</b> suspended.</p>
              <div className="mt-3 space-y-1.5">{byDateDesc(db.txs.filter(t => t.category === 'referral' && t.status === 'completed')).slice(0, 20).map(t => <p key={t.id} className="text-sm break-words">{nameOf(t.userId)} earned {usdt(t.amount)} · {t.title} · {fmtDateLocale(t.createdAt, lang, true)}</p>)}</div>
            </Card>
          </div>
        )}

        {tab === 'broadcast' && (
          <div className="anim-fade-up max-w-xl lg:max-w-2xl">
            <Card className="p-5">
              <h3 className="font-extrabold flex items-center gap-2"><Send size={17} className="text-violet-500" /> Broadcast to all users</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 mb-4">Sends a notification to every account ({db.users.length} users). It appears in their notification list on every device — use it for maintenance notices and announcements.</p>
              <div className="space-y-3">
                <Input label="Title" placeholder="Scheduled maintenance tonight" value={bcTitle} onChange={e => { setBcTitle(e.target.value); setBcArm(false) }} />
                <Input label="Message" placeholder="The app will be unavailable from 2:00–2:30 AM. Your funds are safe." value={bcBody} onChange={e => { setBcBody(e.target.value); setBcArm(false) }} />
                <label className="flex items-center gap-2 text-sm font-semibold cursor-pointer"><input type="checkbox" checked={bcEmail} onChange={e => { setBcEmail(e.target.checked); setBcArm(false) }} className="accent-violet-600 w-4 h-4" /> Also send by email</label>
                <p className="text-xs text-slate-500 dark:text-slate-400">Recipients: <b className="text-slate-600 dark:text-slate-200">{db.users.length} users</b>{bcEmail ? ' — each also gets an email at their account address.' : ' — in-app notification only.'}</p>
                <Btn className="w-full min-h-11" variant={bcArm ? 'danger' : 'primary'} busy={bcBusy} disabled={bcBusy || !bcTitle.trim() || !bcBody.trim()} title={!bcTitle.trim() || !bcBody.trim() ? 'Write a title and a message first' : undefined} onClick={async () => { if (!bcTitle.trim() || !bcBody.trim()) return toast({ kind: 'error', title: 'Write a title and a message' }); if (!bcArm) { setBcArm(true); setTimeout(() => setBcArm(false), 4000); return } setBcBusy(true); const r = await broadcast(bcTitle.trim(), bcBody.trim(), bcEmail); setBcBusy(false); setBcArm(false); if (typeof r === 'string') return toast({ kind: 'error', title: r }); setBcTitle(''); setBcBody(''); setBcEmail(false); const rx = r as typeof r & { emailQueued?: number; emailNotQueued?: number; skippedSuspended?: number }; const parts: string[] = []; if (r.sent !== undefined) parts.push('Delivered to ' + r.sent + ' user' + (r.sent === 1 ? '' : 's')); if (rx.emailQueued !== undefined) parts.push(rx.emailQueued + ' email' + (rx.emailQueued === 1 ? '' : 's') + ' queued'); if (rx.emailNotQueued) parts.push(rx.emailNotQueued + ' email' + (rx.emailNotQueued === 1 ? '' : 's') + ' NOT queued'); if (rx.skippedSuspended) parts.push(rx.skippedSuspended + ' suspended account' + (rx.skippedSuspended === 1 ? '' : 's') + ' skipped'); if (rx.emailQueued === undefined && r.emailed !== undefined) parts.push(r.emailed + ' emailed'); toast({ kind: 'success', title: 'Broadcast sent', body: parts.length ? parts.join(' · ') + '.' : 'Every user will see it in their notifications.' }) }}>{bcBusy ? 'Sending…' : bcArm ? 'Tap again to confirm — send to ' + db.users.length + ' users' + (bcEmail ? ' + email' : '') + '?' : 'Send broadcast'}</Btn>
              </div>
            </Card>
          </div>
        )}

        {tab === 'news' && (
          <div className="anim-fade-up">
            <section>
              <div className="flex flex-wrap items-center justify-between gap-2 mb-3"><h3 className="font-extrabold">News</h3><Btn onClick={() => setNewsForm({ title: '', category: 'Bitcoin', excerpt: '', body: '', source: 'Nova Market Desk', featured: false, gradient: 'from-violet-500 to-purple-700', coin: 'BTC' })}>+ Publish news</Btn></div>
              <div className="space-y-2 lg:space-y-0 lg:grid lg:grid-cols-2 lg:gap-2 lg:items-start">{db.news.slice(0, capN('news')).map(n => (
                <Card key={n.id} className="p-4 flex flex-wrap items-center gap-3">
                  <div className="flex-1 min-w-0"><p className="font-bold truncate">{n.title}</p><p className="text-xs text-slate-500 dark:text-slate-400">{n.category} · {n.source} · {fmtDateLocale(n.date, lang, true)}{n.featured ? ' · Featured' : ''}</p></div>
                  <Btn variant="ghost" className="min-h-11" onClick={() => setNewsForm({ ...n })}>Edit</Btn>
                  <Btn variant="outline" className="min-h-11 !text-rose-600 dark:!text-rose-400 !border-rose-300 dark:!border-rose-500/40" busy={decision.busyKey === 'news-' + n.id} disabled={!!decision.busyKey} onClick={() => decision.ask('news-' + n.id, 'Delete news?', 'Delete “' + n.title + '”? It will disappear from the News page for every user.', 'Delete', true, () => confirmToast(deleteNews(n.id) as unknown, { kind: 'info', title: 'News deleted' }))}>Delete</Btn>
                </Card>
              ))}</div>
              {capMore('news', db.news.length)}
            </section>
          </div>
        )}

        {tab === 'banners' && (
          <div className="anim-fade-up">
            <section>
              <div className="flex items-center justify-between mb-3"><h3 className="font-extrabold flex items-center gap-2"><Megaphone size={17} /> Promotional banners</h3><Btn onClick={() => setBannerForm({ title: '', subtitle: '', gradient: 'from-violet-600 via-purple-600 to-indigo-600', active: true })}>+ Add banner</Btn></div>
              {db.banners.length === 0 && <Card><Empty title="No banners yet — add your first promotion" /></Card>}
              <div className="space-y-2 lg:space-y-0 lg:grid lg:grid-cols-2 lg:gap-2 lg:items-start">{db.banners.slice(0, capN('banners')).map(b => (
                <div key={b.id} className={`rounded-3xl bg-gradient-to-br ${b.gradient} text-white p-4 flex flex-wrap items-center gap-3`}>
                  <div className="flex-1 min-w-0"><p className="font-extrabold break-words">{b.title}</p><p className="text-white/80 text-sm break-words">{b.subtitle}</p></div>
                  <div className="flex flex-col gap-1.5 shrink-0">
                    <button onClick={() => void confirmToast(toggleBanner(b.id) as unknown, { kind: 'success', title: b.active ? 'Banner hidden' : 'Banner shown' })} className="rounded-full bg-white/20 px-3 min-h-11 text-xs font-bold">{b.active ? 'Active — tap to hide' : 'Hidden — tap to show'}</button>
                    <div className="flex gap-1.5">
                      <button onClick={() => void confirmToast(moveBanner(b.id, 'up') as unknown, { kind: 'success', title: 'Banner moved up' })} className="flex-1 rounded-full bg-white/20 px-3 min-h-11 text-xs font-bold">↑ Up</button>
                      <button onClick={() => void confirmToast(moveBanner(b.id, 'down') as unknown, { kind: 'success', title: 'Banner moved down' })} className="flex-1 rounded-full bg-white/20 px-3 min-h-11 text-xs font-bold">↓ Down</button>
                    </div>
                    <div className="flex gap-1.5">
                      <button onClick={() => setBannerForm({ ...b })} className="flex-1 rounded-full bg-white/20 px-3 min-h-11 text-xs font-bold">Edit</button>
                      <button disabled={!!decision.busyKey} onClick={() => decision.ask('banner-' + b.id, 'Delete banner?', 'Delete the banner “' + b.title + '”? It will stop showing on every user\'s Home screen.', 'Delete', true, () => confirmToast(deleteBanner(b.id) as unknown, { kind: 'info', title: 'Banner deleted' }))} className="flex-1 rounded-full bg-rose-500/80 px-3 min-h-11 text-xs font-bold disabled:opacity-50">{decision.busyKey === 'banner-' + b.id ? 'Deleting…' : 'Delete'}</button>
                    </div>
                  </div>
                </div>
              ))}</div>
              {capMore('banners', db.banners.length)}
            </section>
          </div>
        )}

        {tab === 'levels' && (
          <div className="anim-fade-up space-y-6">
            <section>
              <h3 className="font-extrabold mb-3">Upgrade requests</h3>
              {db.levelRequests.length === 0 ? <Card><Empty title="No upgrade requests" /></Card> : <div className="space-y-2 lg:space-y-0 lg:grid lg:grid-cols-2 lg:gap-2 lg:items-start">{db.levelRequests.slice(0, capN('levelReq')).map(r => (
                <Card key={r.id} className="p-4 flex flex-wrap items-center gap-3">
                  <div className="flex-1 min-w-0 basis-full sm:basis-auto"><p className="font-bold break-words">{nameOf(r.userId)} — Level {r.fromLevel} → Level {r.toLevel}</p><p className="text-xs text-slate-500 dark:text-slate-400 break-all">{r.id} · {fmtDateLocale(r.createdAt, lang, true)}</p></div>
                  <Badge tone={statusTone(r.status)}>{humanLabel(tr, 'st', r.status)}</Badge>
                  {r.status === 'pending' && <><Btn variant="success" className="min-h-11" busy={decision.busyKey === 'up-' + r.id} disabled={!!decision.busyKey} onClick={() => decision.ask('up-' + r.id, 'Approve upgrade?', 'Upgrade ' + nameOf(r.userId) + ' from Level ' + r.fromLevel + ' to Level ' + r.toLevel + '?', 'Approve', false, () => decideUpgrade(r.id, true))}><Check size={15} /> Approve</Btn><Btn variant="outline" className="min-h-11 !text-rose-600 dark:!text-rose-400 !border-rose-300 dark:!border-rose-500/40" busy={decision.busyKey === 'upr-' + r.id} disabled={!!decision.busyKey} onClick={() => decision.ask('upr-' + r.id, 'Reject upgrade?', 'Reject the Level ' + r.toLevel + ' upgrade request from ' + nameOf(r.userId) + '?', 'Reject', true, () => decideUpgrade(r.id, false))}><X size={15} /> Reject</Btn></>}
                </Card>
              ))}</div>}
              {capMore('levelReq', db.levelRequests.length)}
            </section>
            <section>
              <h3 className="font-extrabold mb-3">Level definitions (managed here, applied everywhere)</h3>
              {db.levels.map(l => {
                const f = levelForms[l.level] ?? l
                const upd = (k: string, v: any) => setLevelForms(prev => ({ ...prev, [l.level]: { ...f, [k]: v } }))
                return (
                  <Card key={l.level} className="p-4 mb-3">
                    <div className="flex items-center gap-3 mb-3">
                      <span className={`w-10 h-10 rounded-xl bg-gradient-to-br ${l.gradient} text-white flex items-center justify-center font-extrabold`}>{l.level}</span>
                      <p className="font-extrabold">Level {l.level}</p>
                      <Badge tone="slate">{db.users.filter(u => u.level === l.level && u.role === 'user').length} users</Badge>
                    </div>
                    <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-3">
                      <Input label="Tagline" value={f.tagline} onChange={e => upd('tagline', e.target.value)} />
                      <Input label="Daily limit (USDT)" type="number" value={Math.round(f.dailyLimit / db.settings.bdtPerUsd * 100) / 100} onChange={e => upd('dailyLimit', Math.round(Number(e.target.value) * db.settings.bdtPerUsd))} />
                      <Input label="Monthly limit (USDT)" type="number" value={Math.round(f.monthlyLimit / db.settings.bdtPerUsd * 100) / 100} onChange={e => upd('monthlyLimit', Math.round(Number(e.target.value) * db.settings.bdtPerUsd))} />
                      <Input label="Loan limit (USDT)" type="number" value={Math.round(f.loanLimit / db.settings.bdtPerUsd * 100) / 100} onChange={e => upd('loanLimit', Math.round(Number(e.target.value) * db.settings.bdtPerUsd))} />
                      <Input label="Required total deposit (USDT)" type="number" value={Math.round((f.depositRequired ?? 0) / db.settings.bdtPerUsd * 100) / 100} onChange={e => upd('depositRequired', Math.round(Number(e.target.value) * db.settings.bdtPerUsd))} />
                      <Input label="Fee discount %" type="number" value={f.feeDiscountPct} onChange={e => upd('feeDiscountPct', Number(e.target.value))} />
                    </div>
                    <Input label="Requirement" className="mt-3" value={f.requirement} onChange={e => upd('requirement', e.target.value)} />
                    <Btn className="mt-3 min-h-11" busy={saveKey === 'level-' + l.level} disabled={!!saveKey} onClick={() => void runSave('level-' + l.level, () => confirmToast(updateLevelDef(l.level, f) as unknown, { kind: 'success', title: 'Level ' + l.level + ' updated' }))}>Save Level {l.level}</Btn>
                  </Card>
                )
              })}
            </section>
            <section>
              <h3 className="font-extrabold mb-3">Set a user's level directly</h3>
              <div className="space-y-2 lg:space-y-0 lg:grid lg:grid-cols-2 xl:grid-cols-3 lg:gap-2 lg:items-start">
              {db.users.filter(u => u.role === 'user').slice(0, capN('levelUsers')).map(u => (
                <Card key={u.id} className="p-3.5 flex flex-wrap items-center gap-3">
                  <Avatar name={u.name} size={36} photo={u.photo} />
                  <div className="flex-1 min-w-0 basis-[calc(100%-48px)] min-[430px]:basis-auto"><p className="font-bold text-sm truncate">{u.name}</p><p className="text-xs text-slate-500 dark:text-slate-400 truncate">@{u.username} · KYC {u.kyc}</p></div>
                  <select aria-label={'Level for ' + u.name} value={u.level} onChange={e => void confirmToast(setUserLevel(u.id, Number(e.target.value)) as unknown, { kind: 'success', title: u.name + ' → Level ' + e.target.value })} className="basis-full min-[430px]:basis-auto min-h-11 max-w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2 text-sm font-bold">
                    {[1, 2, 3, 4].map(n => <option key={n} value={n}>Level {n}</option>)}
                  </select>
                </Card>
              ))}
              </div>
              {capMore('levelUsers', db.users.filter(u => u.role === 'user').length)}
            </section>
          </div>
        )}

        {tab === 'wishlist' && (
          <div className="anim-fade-up">
            <div className="flex items-center justify-between mb-3"><h3 className="font-extrabold">Cards wishlist</h3><Badge tone="violet">{(db.wishlist ?? []).length} joined</Badge></div>
            {(db.wishlist ?? []).length === 0 ? <Card><Empty title="No card requests yet" body="KYC-verified users who tap Notify me on the Cards page will appear here." /></Card> : <div className="space-y-2 lg:space-y-0 lg:grid lg:grid-cols-2 xl:grid-cols-3 lg:gap-2 lg:items-start">{(db.wishlist ?? []).slice(0, capN('wishlist')).map(w => (
              <Card key={w.id} className="p-4 flex items-center gap-3">
                <Avatar name={w.name || w.email} />
                <div className="flex-1 min-w-0"><p className="font-bold truncate">{w.name}</p><p className="text-xs text-slate-500 dark:text-slate-400 truncate">{w.email} · @{w.username}</p></div>
                <span className="text-xs text-slate-500 dark:text-slate-400 shrink-0 hidden min-[430px]:block">{fmtDateLocale(w.createdAt, lang, true)}</span>
                {(myScope === 'full' || myScope === 'finance') && (
                  <button type="button" title="Remove from wishlist" aria-label={'Remove ' + (w.name || w.username) + ' from the Cards wishlist'} onClick={() => setWlRemove(w)} className="shrink-0 inline-flex h-11 w-11 min-h-11 min-w-11 items-center justify-center rounded-xl text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-500/10"><Trash2 size={17} /></button>
                )}
              </Card>
            ))}</div>}
            {capMore('wishlist', (db.wishlist ?? []).length)}
            <Modal open={!!wlRemove} onClose={() => setWlRemove(null)} title="Remove from Cards wishlist?">
              <p className="text-sm text-slate-500 leading-relaxed"><b>{wlRemove?.name || wlRemove?.username}</b> (@{wlRemove?.username}) will be removed from the Cards wishlist and notified. They can join again any time from the Cards page.</p>
              <div className="flex gap-2 mt-5">
                <Btn variant="ghost" className="flex-1 min-h-11" disabled={wlBusy} onClick={() => setWlRemove(null)}>Cancel</Btn>
                <Btn variant="danger" className="flex-1 min-h-11" busy={wlBusy} disabled={wlBusy} onClick={async () => { if (!wlRemove) return; setWlBusy(true); const err = await adminRemoveWishlist(wlRemove); setWlBusy(false); if (err) { toast({ kind: 'error', title: err }); return } setWlRemove(null); toast({ kind: 'success', title: 'Removed from wishlist', body: (wlRemove.name || wlRemove.username) + ' was removed from the Cards wishlist.' }) }}>{wlBusy ? <Loader2 size={16} className="animate-spin" /> : 'Remove'}</Btn>
              </div>
            </Modal>
          </div>
        )}

        {tab === 'support' && <SupportChat />}
        {tab === 'txs' && (
          <div className="space-y-3">
            <Card className="p-4">
              <Input label="Search by Transaction ID" placeholder="Paste or type the Transaction ID, e.g. TXN-…" value={txQ} onChange={e => { setTxQ(e.target.value); resetCap('txs') }} />
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-2">Built for customer support — every transaction carries its own ID. Search also matches the customer name, title or counterparty. {filteredTxs.length} transaction(s) found.</p>
            </Card>
            {filteredTxs.length === 0 ? <Card><Empty title="No transactions match that search" /></Card> : filteredTxs.slice(0, capN('txs')).map(tx => { const tu = db.users.find(u => u.id === tx.userId); const dir = txDirection(tx.category, tx.amount); return (
              <button key={tx.id} onClick={() => openTx(tx.id)} className="w-full text-left">
                <Card className="p-4 hover:border-violet-300 transition">
                  <div className="flex items-start gap-3">
                    <TxDirIcon dir={dir} />
                    <div className="flex-1 min-w-0">
                      <p className="font-bold truncate">{tx.title}</p>
                      <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 truncate">{tu?.name ?? tx.userId} · {fmtDateLocale(tx.createdAt, lang, true)}</p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono mt-0.5 break-all">{tx.id}</p>
                    </div>
                    <div className="text-right shrink-0"><p className={`font-extrabold ${txAmountCls(dir)}`}>{txSign(dir)}{usdt(Math.abs(tx.amount))}</p><div className="mt-1"><Badge tone={statusTone(tx.status)}>{humanLabel(tr, 'st', tx.status)}</Badge></div></div>
                  </div>
                </Card>
              </button>
            ) })}
            {capMore('txs', filteredTxs.length)}
          </div>
        )}
        {tab === 'audit' && (
          <div className="anim-fade-up space-y-2">
            {db.audit.length === 0 ? <Empty title="No audit entries yet" body="Admin actions — approvals, settings changes, role updates — are recorded here automatically." /> : <div className="space-y-2 lg:space-y-0 lg:grid lg:grid-cols-2 lg:gap-2 lg:items-start">{db.audit.slice(0, capN('audit')).map(a => (
              <Card key={a.id} className="p-4 text-sm min-w-0">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                  <p className="font-bold break-words min-w-0">{a.action} <span className="text-slate-500 dark:text-slate-400 font-normal">by {nameOf(a.actor)}</span></p>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 shrink-0">{fmtDateLocale(a.createdAt, lang, true)}</p>
                </div>
                {a.detail && <p className="text-slate-500 dark:text-slate-400 break-all mt-1">{a.detail}</p>}
              </Card>
            ))}</div>}
            {capMore('audit', db.audit.length)}
          </div>
        )}

        {tab === 'payments' && pmList && (
          <div className="anim-fade-up space-y-4">
            <Card className="p-5">
              <h3 className="font-extrabold">Payment Methods</h3>
              <p className="text-sm text-slate-500 mt-1 leading-relaxed">The Binance, crypto, bank and MFS accounts customers send money to. Add Money shows them in four channels — a channel with nothing added here shows &quot;Currently Unavailable&quot; to customers. This list syncs from the database everywhere.</p>
              <Btn className="w-full py-3 mt-4" onClick={() => { const usedFor = (coin: string) => new Set(pmList.filter(m => m.kind === 'crypto' && (m.label ?? '').trim().toLowerCase() === coin.toLowerCase()).map(m => m.network ?? '')); const coin = CRYPTO_COINS.find(c => usedFor(c).size < CRYPTO_NETWORK_LABELS.length) ?? 'USDT'; const net = CRYPTO_NETWORK_LABELS.find(n => !usedFor(coin).has(n)) ?? CRYPTO_NETWORK_LABELS[3]; setPmEdit({ idx: null, draft: { id: 'pm' + Date.now(), kind: 'crypto', label: coin, network: net, accountName: '', accountNumber: '', verification: 'manual' } }) }}>＋ Add payment method</Btn>
            </Card>
            {pmList.length === 0 ? <Card className="p-5"><Empty title="No payment methods yet" body="Add your first bank account or crypto wallet so customers can deposit." /></Card> : (
              <div className="grid gap-2 lg:grid-cols-2 lg:items-start">
                {pmList.slice(0, capN('pm')).map((pm, i) => (
                  <Card key={pm.id} className="flex flex-wrap items-center gap-3 p-4">
                    <span className={`w-11 h-11 rounded-2xl flex items-center justify-center text-xl shrink-0 ${pm.kind === 'crypto' ? 'bg-amber-100 dark:bg-amber-500/15' : pm.kind === 'binance' ? 'bg-yellow-100 dark:bg-yellow-500/15' : pm.kind === 'mfs' ? 'bg-pink-100 dark:bg-pink-500/15' : 'bg-violet-100 dark:bg-violet-500/15'}`}>{pm.kind === 'crypto' ? <Bitcoin size={20} className="text-amber-600 dark:text-amber-400" aria-hidden /> : pm.kind === 'binance' ? <Coins size={20} className="text-yellow-600 dark:text-yellow-400" aria-hidden /> : pm.kind === 'mfs' ? <Smartphone size={20} className="text-pink-600 dark:text-pink-400" aria-hidden /> : <Landmark size={20} className="text-violet-600 dark:text-violet-400" aria-hidden />}</span>
                    <div className="flex-1 min-w-0 basis-[calc(100%-56px)] min-[430px]:basis-auto">
                      <p className="font-bold break-words" title={pm.label || undefined}>{pm.label + (pm.network ? ' · ' + pm.network : '')}</p>
                      <p className="text-xs text-slate-500 dark:text-slate-400 break-all" title={pm.accountNumber || undefined}>{(pm.accountName ? pm.accountName + ' · ' : '') + (pm.accountNumber ? middleEllipsis(pm.accountNumber, 18, 10) : 'No number/address set') + (pm.branch ? ' · ' + pm.branch : '')}</p>
                    </div>
                    <div className="flex gap-2 basis-full min-[430px]:basis-auto shrink-0">
                      <Btn variant="outline" className="flex-1 min-[430px]:flex-none shrink-0 min-h-11" onClick={() => setPmEdit({ idx: i, draft: { ...pm } })}>Edit</Btn>
                      <Btn variant="danger" className="flex-1 min-[430px]:flex-none shrink-0 min-h-11" onClick={() => setPmDel(pm)}>Delete</Btn>
                    </div>
                  </Card>
                ))}
              </div>
            )}
            {capMore('pm', pmList.length)}
            <Modal open={!!pmEdit} onClose={() => setPmEdit(null)} title={pmEdit?.idx === null ? 'Add payment method' : 'Edit payment method'} size="lg" footer={<div className="flex gap-2"><Btn className="flex-1 min-h-11" busy={saveKey === 'pm'} disabled={!!saveKey} onClick={savePm}>Save</Btn><Btn variant="ghost" className="flex-1 min-h-11" onClick={() => setPmEdit(null)}>Cancel</Btn></div>}>
              {pmEdit && (() => { const d = pmEdit.draft; const selfIdx = pmEdit.idx; const setD = (patch: Partial<PayMethod>) => setPmEdit(cur => cur ? { ...cur, draft: { ...cur.draft, ...patch } } : cur)
                const coinUsedCount = (c: string) => pmList.filter((m, j) => m.kind === 'crypto' && j !== selfIdx && (m.label ?? '').trim().toLowerCase() === c.toLowerCase()).length
                const coinOptions = [...new Set([d.label, ...CRYPTO_COINS])].filter(c => !!c && (c === d.label || coinUsedCount(c) < CRYPTO_NETWORK_LABELS.length))
                const usedNetworks = new Set(pmList.filter((m, j) => m.kind === 'crypto' && j !== selfIdx && (m.label ?? '').trim().toLowerCase() === (d.label ?? '').trim().toLowerCase()).map(m => m.network ?? ''))
                const networkOptions = CRYPTO_NETWORK_LABELS.filter(n => !usedNetworks.has(n) || n === (d.network ?? ''))
                return (
                  <div className="space-y-3.5">
                    <Select label="Type" value={d.kind} onChange={(e: any) => { const k = e.target.value; setD(k === 'crypto' ? { kind: k, label: 'USDT', network: CRYPTO_NETWORK_LABELS[3] } : k === 'binance' ? { kind: k, label: 'Binance Pay', network: 'Pay ID' } : k === 'mfs' ? { kind: k, label: 'bKash', network: 'Personal' } : { kind: k, label: '', network: undefined }) }}>
                      <option value="binance">◆ Binance</option>
                      <option value="crypto">₿ Crypto wallet</option>
                      <option value="bank">Bank account</option>
                      <option value="mfs">MFS (bKash / Nagad / Rocket)</option>
                    </Select>
                    <Select label="Verification" value={d.verification ?? 'manual'} onChange={(e: any) => setD({ verification: e.target.value })}>
                      <option value="manual">Manual review — admin approves each deposit</option>
                      <option value="auto">Auto-verify — settles automatically once a provider is connected</option>
                    </Select>
                    {(d.verification ?? 'manual') === 'auto' && <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">Auto deposits are tagged and routed separately in the Finance queue with their normalized reference, ready for a bank API / gateway / SMS-webhook matcher. Until a provider is connected they still wait in the queue — nothing is auto-approved yet.</p>}
                    {d.kind === 'bank' ? (
                      <div className="grid sm:grid-cols-2 gap-3.5">
                        <Input label="Bank name" placeholder="e.g. BRAC Bank" value={d.label} onChange={e => setD({ label: e.target.value })} />
                        <Input label="Account name / title" placeholder="e.g. NovaWallet" value={d.accountName ?? ''} onChange={e => setD({ accountName: e.target.value })} />
                        <Input label="Account number" placeholder="e.g. 1501200000001" value={d.accountNumber ?? ''} onChange={e => setD({ accountNumber: e.target.value })} />
                        <Input label="Branch" placeholder="e.g. Sylhet Branch" value={d.branch ?? ''} onChange={e => setD({ branch: e.target.value })} />
                        <Input label="Routing No" placeholder="e.g. 060261234" value={d.routing ?? ''} onChange={e => setD({ routing: e.target.value })} />
                        <Input label="SWIFT Code" placeholder="e.g. BRAKBDDH" value={d.swift ?? ''} onChange={e => setD({ swift: e.target.value })} />
                      </div>
                    ) : d.kind === 'binance' ? (
                      <div className="grid sm:grid-cols-2 gap-3.5">
                        <Input label="Name" placeholder="e.g. Binance Pay" value={d.label} onChange={e => setD({ label: e.target.value })} />
                        <Select label="Transfer type" value={d.network ?? 'Pay ID'} onChange={(e: any) => setD({ network: e.target.value })}>
                          <option>Pay ID</option>
                          <option>UID</option>
                          <option>Email</option>
                        </Select>
                        <Input label={d.network === 'UID' ? 'Binance UID' : d.network === 'Email' ? 'Binance email' : 'Binance Pay ID'} placeholder={d.network === 'Email' ? 'e.g. payments@novawallet.pp.ua' : 'e.g. 123456789'} value={d.accountNumber ?? ''} onChange={e => setD({ accountNumber: e.target.value })} />
                        <Input label="Account name (optional)" placeholder="e.g. NovaWallet" value={d.accountName ?? ''} onChange={e => setD({ accountName: e.target.value })} />
                      </div>
                    ) : d.kind === 'mfs' ? (
                      <div className="grid sm:grid-cols-2 gap-3.5">
                        <Input label="Provider" placeholder="e.g. bKash, Nagad, Rocket" value={d.label} onChange={e => setD({ label: e.target.value })} />
                        <Select label="Account type" value={d.network ?? 'Personal'} onChange={(e: any) => setD({ network: e.target.value })}>
                          <option>Personal</option>
                          <option>Agent</option>
                          <option>Merchant</option>
                        </Select>
                        <Input label="Number" placeholder="e.g. 01XXXXXXXXX" value={d.accountNumber ?? ''} onChange={e => setD({ accountNumber: e.target.value })} />
                        <Input label="Account name (optional)" placeholder="e.g. NovaWallet" value={d.accountName ?? ''} onChange={e => setD({ accountName: e.target.value })} />
                      </div>
                    ) : (
                      <div className="grid sm:grid-cols-2 gap-3.5">
                        <Select label="Coin / asset" value={d.label} onChange={(e: any) => { const label = e.target.value; const taken = new Set(pmList.filter((m, j) => m.kind === 'crypto' && j !== selfIdx && (m.label ?? '').trim().toLowerCase() === label.trim().toLowerCase()).map(m => m.network ?? '')); setD({ label, ...(taken.has(d.network ?? '') ? { network: CRYPTO_NETWORK_LABELS.find(n => !taken.has(n)) ?? d.network } : {}) }) }}>
                          {coinOptions.map(c => <option key={c}>{c}</option>)}
                        </Select>
                        <Select label="Network / transfer system" value={d.network ?? CRYPTO_NETWORK_LABELS[3]} onChange={(e: any) => setD({ network: e.target.value })}>
                          {networkOptions.map(n => <option key={n}>{n}</option>)}
                        </Select>
                        <Input label="Wallet name (optional)" placeholder="e.g. NovaWallet" value={d.accountName ?? ''} onChange={e => setD({ accountName: e.target.value })} />
                        <Input label="Wallet address" placeholder="Paste the receiving address" value={d.accountNumber ?? ''} onChange={e => setD({ accountNumber: e.target.value })} />
                      </div>
                    )}
                    {d.kind === 'crypto' && <p className="text-xs text-slate-500 dark:text-slate-400">Coins and chains already added are hidden from these dropdowns — each coin + chain can be added only once.</p>}
                  </div>
                ) })()}
            </Modal>
            <Modal open={!!pmDel} onClose={() => setPmDel(null)} title="Delete payment method?">
              <p className="text-sm text-slate-500 dark:text-slate-400 break-words">Remove <b>{pmDel?.kind === 'crypto' ? (pmDel?.label + (pmDel?.network ? ' · ' + pmDel.network : '')) : pmDel?.label}</b> from the list? Customers will no longer see it in Add Money. This takes effect immediately.</p>
              <div className="flex gap-2 mt-5">
                <Btn variant="danger" className="flex-1 py-3" onClick={deletePm}>Delete</Btn>
                <Btn variant="ghost" className="flex-1 py-3" onClick={() => setPmDel(null)}>Cancel</Btn>
              </div>
            </Modal>
          </div>
        )}

        {tab === 'reports' && (() => {
          const since30 = Date.now() - 30 * 864e5
          const in30 = (iso: string) => new Date(iso).getTime() > since30
          const sum = (rows: any[], f: (r: any) => number) => rows.reduce((s, r) => s + f(r), 0)
          const depA = db.deposits.filter(d => d.status === 'approved')
          const wdA = db.withdrawals.filter(w => w.status === 'completed')
          const feeTotal = db.txs.filter(t => t.status === 'completed').reduce((s, t) => s + (t.fee || 0), 0)
          const fee30 = db.txs.filter(t => t.status === 'completed' && in30(t.createdAt)).reduce((s, t) => s + (t.fee || 0), 0)
          const stats: [string, string, string][] = [
            ['Deposits approved (30d)', usdt(sum(depA.filter(d => in30(d.createdAt)), d => d.amount)), 'All time ' + usdt(sum(depA, d => d.amount))],
            ['Withdrawals paid (30d)', usdt(sum(wdA.filter(w => in30(w.createdAt)), w => w.amount)), 'All time ' + usdt(sum(wdA, w => w.amount))],
            ['Fee revenue (30d)', usdt(fee30), 'All time ' + usdt(feeTotal)],
            ['New users (30d)', String(db.users.filter(u => in30(u.createdAt)).length), 'Total ' + db.users.length + ' users'],
          ]
          return (
            <div className="anim-fade-up space-y-4">
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                {stats.map(([label, value, sub]) => (
                  <Card key={label} className="p-3.5 sm:p-4 min-w-0"><p className="text-[11px] font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400 break-words">{label}</p><p className="font-extrabold mt-1 tabular-nums break-words leading-tight text-[clamp(0.95rem,4.5vw,1.25rem)]">{value}</p><p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 break-words">{sub}</p></Card>
                ))}
              </div>
              <Card className="p-5">
                <h3 className="font-extrabold flex items-center gap-2"><Download size={17} className="text-violet-500" /> Export data (CSV)</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 mb-4">Downloads open in Excel or Google Sheets — handy for accounting and tax records.</p>
                <div className="grid sm:grid-cols-2 gap-2">
                  <Btn variant="outline" onClick={() => downloadCsv('novawallet-transactions.csv', byDateDesc(db.txs).map(t => ({ id: t.id, date: t.createdAt, user: db.users.find(u => u.id === t.userId)?.email ?? t.userId, category: t.category, title: t.title, amount_usdt: Math.round(t.amount / db.settings.bdtPerUsd * 1e6) / 1e6, fee_usdt: Math.round((t.fee || 0) / db.settings.bdtPerUsd * 1e6) / 1e6, status: t.status })))}>Transactions ({db.txs.length})</Btn>
                  <Btn variant="outline" onClick={() => downloadCsv('novawallet-users.csv', db.users.map(u => ({ id: u.id, name: u.name, username: u.username, email: u.email, role: u.role, level: u.level, kyc: u.kyc, status: u.status, joined: u.createdAt })))}>Users ({db.users.length})</Btn>
                  <Btn variant="outline" onClick={() => downloadCsv('novawallet-deposits.csv', byDateDesc(db.deposits).map(d => ({ id: d.id, date: d.createdAt, user: db.users.find(u => u.id === d.userId)?.email ?? d.userId, method: d.method, amount_usdt: Math.round(d.amount / db.settings.bdtPerUsd * 1e6) / 1e6, trx_id: d.trxId, status: d.status })))}>Deposits ({db.deposits.length})</Btn>
                  <Btn variant="outline" onClick={() => downloadCsv('novawallet-withdrawals.csv', byDateDesc(db.withdrawals).map(w => ({ id: w.id, date: w.createdAt, user: db.users.find(u => u.id === w.userId)?.email ?? w.userId, method: w.method, amount_usdt: Math.round(w.amount / db.settings.bdtPerUsd * 1e6) / 1e6, fee_usdt: Math.round(w.fee / db.settings.bdtPerUsd * 1e6) / 1e6, destination: w.destination, status: w.status })))}>Withdrawals ({db.withdrawals.length})</Btn>
                </div>
              </Card>
            </div>
          )
        })()}

        {tab === 'health' && (
          <div className="anim-fade-up space-y-4">
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <Card className="p-4"><div className="flex items-start justify-between gap-2"><p className="text-[11px] font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400 pt-1 min-w-0 break-words">API server</p><HealthDetectCheck itemKey="summary.api" label="API server" systemOk={apiHealth?.ok === true} ctl={healthCheckCtl} lang={lang} /></div><p className="font-extrabold mt-1 tabular-nums break-words leading-tight text-[clamp(0.95rem,4.5vw,1.25rem)]">{apiHealth === null ? 'Checking…' : apiHealth.ok ? <><span className="inline-block w-2.5 h-2.5 rounded-full bg-emerald-500 mr-1.5" aria-hidden />Online</> : <><span className="inline-block w-2.5 h-2.5 rounded-full bg-rose-500 mr-1.5" aria-hidden />Unreachable</>}</p><p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{apiHealth?.ok ? 'novawallet-api · v' + (apiHealth.version ?? '') : 'Live status of the backend'}</p>{healthAdminOk(healthCheckCtl, 'summary.api') && apiHealth?.ok !== true && <p className="mt-1.5"><HealthOkBadge itemKey="summary.api" ctl={healthCheckCtl} /></p>}</Card>
              <Card className="p-4"><div className="flex items-start justify-between gap-2"><p className="text-[11px] font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400 pt-1 min-w-0 break-words">Registered users</p><HealthDetectCheck itemKey="summary.users" label="Registered users" systemOk ctl={healthCheckCtl} lang={lang} /></div><p className="font-extrabold mt-1 tabular-nums break-words leading-tight text-[clamp(0.95rem,4.5vw,1.25rem)]">{db.users.length}</p><p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Synced from the server</p>{healthAdminOk(healthCheckCtl, 'summary.users') && <p className="mt-1.5"><HealthOkBadge itemKey="summary.users" ctl={healthCheckCtl} /></p>}</Card>
              <Card className="p-4"><div className="flex items-start justify-between gap-2"><p className="text-[11px] font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400 pt-1 min-w-0 break-words">Open support chats</p><HealthDetectCheck itemKey="summary.support" label="Open support chats" systemOk={db.tickets.filter(t => t.status !== 'resolved').length === 0} ctl={healthCheckCtl} lang={lang} /></div><p className="font-extrabold mt-1 tabular-nums break-words leading-tight text-[clamp(0.95rem,4.5vw,1.25rem)]">{db.tickets.filter(t => t.status !== 'resolved').length}</p><p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Waiting in Support Chat</p>{healthAdminOk(healthCheckCtl, 'summary.support') && db.tickets.filter(t => t.status !== 'resolved').length !== 0 && <p className="mt-1.5"><HealthOkBadge itemKey="summary.support" ctl={healthCheckCtl} /></p>}</Card>
              <Card className="p-4"><div className="flex items-start justify-between gap-2"><p className="text-[11px] font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400 pt-1 min-w-0 break-words">Crash reports</p><HealthDetectCheck itemKey="summary.crashes" label="Crash reports" systemOk={adminErrors.length === 0} ctl={healthCheckCtl} lang={lang} /></div><p className="font-extrabold mt-1 tabular-nums break-words leading-tight text-[clamp(0.95rem,4.5vw,1.25rem)]">{adminErrors.length}</p><p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Latest 50 app errors</p>{healthAdminOk(healthCheckCtl, 'summary.crashes') && adminErrors.length !== 0 && <p className="mt-1.5"><HealthOkBadge itemKey="summary.crashes" ctl={healthCheckCtl} /></p>}</Card>
            </div>
            <SystemHealthSection bdtPerUsd={db.settings.bdtPerUsd} lang={lang} checkCtl={healthCheckCtl} onChecksSync={setHealthChecks} />
            <Card className="p-5">
              <div className="flex items-start justify-between gap-2">
                <h3 className="font-extrabold mb-1 pt-1 flex items-center gap-2 flex-wrap">App crash reports <HealthOkBadge itemKey="summary.crashes" ctl={healthCheckCtl} /></h3>
                <HealthDetectCheck itemKey="summary.crashes" label="App crash reports" systemOk={adminErrors.length === 0} ctl={healthCheckCtl} lang={lang} />
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mb-4">Errors users hit in the app are recorded automatically — newest first.</p>
              {adminErrors.length === 0 ? <Empty title="No crash reports" body="When a user's app hits an error, it will show up here with the page and the message." /> : (
                <div className="space-y-2 lg:space-y-0 lg:grid lg:grid-cols-2 lg:gap-2 lg:items-start">{adminErrors.slice(0, capN('errors')).map(e => { const eu = db.users.find(u => u.id === e.userId || (u as any).fbUid === e.userId); return (
                  <div key={e.id} className="rounded-2xl border border-slate-200/70 dark:border-slate-800 p-3.5">
                    <p className="font-bold text-sm text-rose-500 break-all">{e.message}</p>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 break-all">{eu ? eu.name + ' · ' + eu.email : 'Unknown user'} · {e.url ?? ''} · {fmtDateLocale(e.createdAt, lang, true)}</p>
                  </div>
                ) })}</div>
              )}
                {capMore('errors', adminErrors.length)}
            </Card>
            {myScope === 'full' && (
            <Card className="p-5">
              <div className="flex items-start justify-between gap-2">
                <h3 className="font-extrabold flex items-center gap-2 flex-wrap pt-1"><Download size={17} className="text-violet-500" /> Database backup <HealthOkBadge itemKey="backup" ctl={healthCheckCtl} /></h3>
                <HealthDetectCheck itemKey="backup" label="Database backup" systemOk={false} ctl={healthCheckCtl} lang={lang} />
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 mb-4">Download a full JSON snapshot of the live database — users, wallets, transactions, deposits, withdrawals, loans, KYC, tickets and settings.</p>
              <p className="text-xs font-semibold text-amber-600 dark:text-amber-400 rounded-2xl bg-amber-50 dark:bg-amber-500/10 px-3.5 py-2.5 mb-4"><AlertTriangle size={14} className="inline -mt-0.5 mr-1" aria-hidden />Sensitive file: the backup contains PIN hashes and other private account data. Store it somewhere safe and never share it.</p>
              <Btn onClick={async () => { try { const r = await apiGet('/v1/admin/backup'); const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(r.backup, null, 1)], { type: 'application/json' })); a.download = 'novawallet-backup.json'; a.click(); URL.revokeObjectURL(a.href); toast({ kind: 'success', title: 'Backup downloaded', body: 'It contains PIN hashes — keep it private and somewhere safe.' }) } catch (e: any) { toast({ kind: 'error', title: e.message }) } }}>Download backup</Btn>
              <div className="border-t border-slate-200/70 dark:border-slate-800 mt-5 pt-5">
                <h4 className="font-extrabold text-sm flex items-center gap-2"><RotateCcw size={15} className="text-rose-500" /> Restore from backup</h4>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 mb-3">Full admin only. Restoring <b>overwrites the live database</b> with the backup file — download a fresh backup first so you can undo it. This cannot be undone from here.</p>
                <input ref={restoreFileRef} type="file" accept="application/json,.json" className="hidden" onChange={e => void pickRestoreFile(e.target.files?.[0])} />
                <div className="flex flex-wrap items-center gap-2">
                  <Btn variant="outline" onClick={() => restoreFileRef.current?.click()}>Choose backup JSON…</Btn>
                  {restoreName && <span className="text-xs font-semibold text-slate-500 break-all">{restoreName}</span>}
                </div>
                {restoreData && (
                  <div className="mt-3 space-y-3">
                    <Input label="Type RESTORE to confirm" value={restoreConfirm} onChange={e => setRestoreConfirm(e.target.value)} placeholder="RESTORE" autoComplete="off" />
                    <Btn variant="danger" className="w-full min-h-11" busy={restoreBusy} disabled={restoreConfirm !== 'RESTORE' || restoreBusy} title={restoreConfirm !== 'RESTORE' ? 'Type RESTORE to enable' : undefined} onClick={() => void runRestore()}>{restoreBusy ? <Loader2 size={16} className="animate-spin" /> : 'Restore database from this backup'}</Btn>
                  </div>
                )}
              </div>
            </Card>
            )}
          </div>
        )}

        {tab === 'emaillog' && (
          <div className="anim-fade-up space-y-4">
            <Card className="p-5">
              <h3 className="font-extrabold flex items-center gap-2"><Mail size={17} className="text-violet-500" /> Email delivery</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 mb-4">Every email the system sends is recorded here — verification codes, transaction receipts and security alerts. Send a test to confirm delivery any time.</p>
              <Btn className="min-h-11" busy={testMailBusy} disabled={testMailBusy} onClick={sendTestMail}>{testMailBusy ? <Loader2 size={16} className="animate-spin" /> : 'Send test email to my address'}</Btn>
            </Card>
            <Card className="p-5">
              <h3 className="font-extrabold mb-1">Recent emails</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mb-4">Latest 50, newest first.</p>
              {emailLog === null ? <PageLoader compact label="Loading…" /> : emailLog.length === 0 ? <Empty title="No emails yet" body="When the system sends an email, it will show up here." /> : (
                <div className="space-y-2 lg:space-y-0 lg:grid lg:grid-cols-2 lg:gap-2 lg:items-start">{emailLog.slice(0, capN('emaillog')).map((e: any) => (
                  <div key={e.id} className="rounded-2xl border border-slate-200/70 dark:border-slate-800 p-3.5">
                    <p className="font-bold text-sm flex items-center gap-2 flex-wrap break-words">{e.subject} <Badge tone={e.status === 'sent' ? 'green' : 'red'}>{humanLabel(tr, 'st', e.status)}</Badge> <Badge tone="slate">{e.kind}</Badge></p>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 break-all">To {e.to} · {fmtDateLocale(e.createdAt, lang, true)}{e.error ? ' · ' + e.error : ''}</p>
                  </div>
                ))}</div>
              )}
                {capMore('emaillog', emailLog?.length ?? 0)}
            </Card>
          </div>
        )}

        {tab === 'settings' && (
          <div className="anim-fade-up max-w-xl lg:max-w-none">
            <Card className="p-5 space-y-4">
              <h3 className="font-extrabold">Platform settings</h3>
              <div className="grid sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                <Input label="Platform name" value={setForm.platformName} onChange={e => setSetForm(s => ({ ...s, platformName: e.target.value }))} />
                <Input label="BDT per USDT" type="number" value={setForm.bdtPerUsd} onChange={e => setSetForm(s => ({ ...s, bdtPerUsd: Number(e.target.value) }))} />
                <Input label="Send fee %" type="number" step="0.1" value={setForm.sendFeePct} onChange={e => setSetForm(s => ({ ...s, sendFeePct: Number(e.target.value) }))} />
                <Input label="Cash out fee %" type="number" step="0.1" value={setForm.cashoutFeePct} onChange={e => setSetForm(s => ({ ...s, cashoutFeePct: Number(e.target.value) }))} />
                <Input label="Minimum send (USDT)" type="number" step="1" min="0" value={setForm.minSendUsdt ?? 10} onChange={e => setSetForm(s => ({ ...s, minSendUsdt: Number(e.target.value) }))} />
                <Input label="Minimum cash out (USDT)" type="number" step="1" min="0" value={setForm.minCashoutUsdt ?? 10} onChange={e => setSetForm(s => ({ ...s, minCashoutUsdt: Number(e.target.value) }))} />
                <Input label="Step-up verification above (USDT)" type="number" step="10" value={Math.round((setForm.stepUpThresholdBdt ?? 25000) / setForm.bdtPerUsd * 100) / 100} onChange={e => setSetForm(s => ({ ...s, stepUpThresholdBdt: Math.round(Number(e.target.value) * s.bdtPerUsd) }))} />
                <Input label="First deposit bonus (%)" type="number" step="10" value={setForm.firstDepositBonusPct ?? 100} onChange={e => setSetForm(s => ({ ...s, firstDepositBonusPct: Number(e.target.value) }))} />
                <div><Input label="Referral commission %" type="number" value={setForm.referralPct} onChange={e => setSetForm(s => ({ ...s, referralPct: Number(e.target.value) }))} /><p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">Users actually receive this × 0.1 = <b>{Number(((setForm.referralPct || 0) * 0.1).toFixed(2))}%</b> of each referred deposit — that effective rate is what the Referral page shows.</p></div>
                <Input label="Loan interest % / year" type="number" value={setForm.loanRatePct} onChange={e => setSetForm(s => ({ ...s, loanRatePct: Number(e.target.value) }))} />
                <Input label="Min loan (USDT)" type="number" value={Math.round(setForm.minLoan / setForm.bdtPerUsd * 100) / 100} onChange={e => setSetForm(s => ({ ...s, minLoan: Math.round(Number(e.target.value) * s.bdtPerUsd) }))} />
                <Input label="Max loan / limit (USDT)" type="number" value={Math.round(setForm.maxLoan / setForm.bdtPerUsd * 100) / 100} onChange={e => setSetForm(s => ({ ...s, maxLoan: Math.round(Number(e.target.value) * s.bdtPerUsd), loanLimit: Math.round(Number(e.target.value) * s.bdtPerUsd) }))} />
              </div>
              <h4 className="font-extrabold pt-2">⭐ Earn points &amp; pool</h4>
              <div className="grid sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                <Input label="Points per 1 USDT" type="number" value={setForm.earnPointsPerUsd ?? 1000} onChange={e => setSetForm(s => ({ ...s, earnPointsPerUsd: Number(e.target.value) }))} />
                <Input label="Minimum points to convert" type="number" value={setForm.earnMinConvertPts ?? 1000} onChange={e => setSetForm(s => ({ ...s, earnMinConvertPts: Number(e.target.value) }))} />
                <Input label="Reduced rate % (no deposit / Level 1)" type="number" value={setForm.earnReducedRatePct ?? 25} onChange={e => setSetForm(s => ({ ...s, earnReducedRatePct: Number(e.target.value) }))} />
                <Input label="Daily pool = % of yesterday's fees" type="number" value={setForm.earnPoolPct ?? 20} onChange={e => setSetForm(s => ({ ...s, earnPoolPct: Number(e.target.value) }))} />
                <Input label="Pool daily floor (USDT)" type="number" step="0.5" value={setForm.earnPoolFloorUsdt ?? 1} onChange={e => setSetForm(s => ({ ...s, earnPoolFloorUsdt: Number(e.target.value) }))} />
                <Input label="Pool daily cap (USDT, 0 = none)" type="number" step="0.5" value={setForm.earnPoolCapUsdt ?? 0} onChange={e => setSetForm(s => ({ ...s, earnPoolCapUsdt: Number(e.target.value) }))} />
                <Input label="Ad minimum watch (seconds)" type="number" value={setForm.earnAdMinSeconds ?? 8} onChange={e => setSetForm(s => ({ ...s, earnAdMinSeconds: Number(e.target.value) }))} />
                <Input label="Per-IP daily points cap" type="number" value={setForm.earnIpDailyPtsCap ?? 5000} onChange={e => setSetForm(s => ({ ...s, earnIpDailyPtsCap: Number(e.target.value) }))} />
                <Input label="Weekly draw prize (points)" type="number" value={setForm.earnDrawPrizePts ?? 5000} onChange={e => setSetForm(s => ({ ...s, earnDrawPrizePts: Number(e.target.value) }))} />
                <Input label="Draw needs check-ins (days/week)" type="number" value={setForm.earnDrawMinDays ?? 5} onChange={e => setSetForm(s => ({ ...s, earnDrawMinDays: Number(e.target.value) }))} />
                <Input label="Daily task reward (points)" type="number" value={setForm.earnDailyTaskPts ?? 100} onChange={e => setSetForm(s => ({ ...s, earnDailyTaskPts: Number(e.target.value) }))} />
                <Input label="Ad tasks per day" type="number" value={setForm.earnAdTasksPerDay ?? 5} onChange={e => setSetForm(s => ({ ...s, earnAdTasksPerDay: Number(e.target.value) }))} />
                <Input label="Ad task reward (points)" type="number" value={setForm.earnAdTaskPts ?? 50} onChange={e => setSetForm(s => ({ ...s, earnAdTaskPts: Number(e.target.value) }))} />
                <Input label="Quiz questions per day" type="number" value={setForm.earnQuizQuestions ?? 10} onChange={e => setSetForm(s => ({ ...s, earnQuizQuestions: Number(e.target.value) }))} />
                <Input label="Quiz reward per correct (BDT)" type="number" step="0.5" value={setForm.earnQuizPerCorrectBdt ?? 2} onChange={e => setSetForm(s => ({ ...s, earnQuizPerCorrectBdt: Number(e.target.value) }))} />
                <Input label="Quiz max wrong (disqualify)" type="number" value={setForm.earnQuizMaxWrong ?? 3} onChange={e => setSetForm(s => ({ ...s, earnQuizMaxWrong: Number(e.target.value) }))} />
              </div>
              <label className="flex items-center justify-between gap-3 rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 font-semibold text-sm">Ad step before earn rewards (check-in, quiz, scratch, spin, tasks)
                <input type="checkbox" checked={setForm.earnAdEnabled ?? true} onChange={e => setSetForm(s => ({ ...s, earnAdEnabled: e.target.checked }))} className="w-5 h-5 shrink-0 accent-violet-600" /></label>
              <label className="flex items-center justify-between gap-3 rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 font-semibold text-sm">Converting points needs a deposit / Level 2
                <input type="checkbox" checked={setForm.earnConvertRequiresDeposit ?? true} onChange={e => setSetForm(s => ({ ...s, earnConvertRequiresDeposit: e.target.checked }))} className="w-5 h-5 accent-violet-600" /></label>
              <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 flex items-center justify-between gap-3 flex-wrap">
                <p className="text-sm font-semibold"><CreditCard size={15} className="inline -mt-0.5 mr-1.5 text-violet-500" aria-hidden />Payment methods (bank accounts & crypto wallets) are managed in their own tab.</p>
                <Btn variant="outline" className="min-h-11" onClick={() => goTab('payments')}>Open Payment Methods</Btn>
              </div>
              <label className="flex items-center justify-between gap-3 rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 font-semibold text-sm">Maintenance mode
                <input type="checkbox" checked={setForm.maintenance} onChange={e => setSetForm(s => ({ ...s, maintenance: e.target.checked }))} className="w-5 h-5 accent-violet-600" /></label>
              <Btn className="w-full min-h-11" busy={saveKey === 'settings'} disabled={!!saveKey} onClick={() => { const seed = JSON.parse(setSeed || '{}'); const { payMethods: _pm, features: _feat, ...rest } = setForm; const changed: Record<string, unknown> = {}; for (const [k, v] of Object.entries(rest)) if (JSON.stringify(v) !== JSON.stringify(seed[k])) changed[k] = v; if (!Object.keys(changed).length) return toast({ kind: 'info', title: 'No changes to save' }); void (async () => { const err = await updateSettings(changed as Partial<typeof setForm>); if (err) return toast({ kind: 'error', title: 'Settings not saved', body: err }); toast({ kind: 'success', title: 'Settings saved' }); setSetSeed(JSON.stringify({ ...db.settings, ...changed })) })() }}>Save settings</Btn>
              <p className="text-xs text-slate-500 dark:text-slate-400">Payment methods supported: Bank Transfer and Crypto Deposit — the same in every region. Cryptocurrencies: 32 coins with live market data. Admin roles: Full (owner), Finance, Content, Support — enforced by the server on every request.</p>
            </Card>
            <EarnAdminCard updateSettings={updateSettings} toast={toast} />
            <TelegramNotifyCard toast={toast} />
          </div>
        )}

        {tab === 'features' && (
          <div className="anim-fade-up">
            <Card className="p-5 space-y-3">
              <h3 className="font-extrabold">Feature switches</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">Pause a service for maintenance — the server blocks it for everyone right away and the app shows a maintenance notice instead of the form.</p>
              <div className="grid gap-3 lg:grid-cols-2">{feat && ([['deposits', 'Deposits — Add Money'], ['withdrawals', 'Withdrawals — Cash Out & Direct Withdraw'], ['trading', 'Trading — Buy, Sell & Swap'], ['loans', 'New loan applications'], ['registration', 'New account registrations']] as const).map(([k, label]) => (
                <label key={k} className="flex items-center justify-between gap-3 rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 font-semibold text-sm">{label}
                  <input type="checkbox" checked={!!feat[k]} onChange={e => setFeat((f: any) => ({ ...f, [k]: e.target.checked }))} className="w-5 h-5 accent-violet-600" /></label>
              ))}</div>
              <Btn className="w-full min-h-11" busy={saveKey === 'features'} disabled={!!saveKey || !feat} title={!feat ? 'Loading feature switches…' : undefined} onClick={() => { if (feat) void runSave('features', () => confirmToast(updateSettings({ features: feat }) as unknown, { kind: 'success', title: 'Feature switches saved' })) }}>Save feature switches</Btn>
            </Card>
          </div>
        )}

        {tab === 'danger' && (
          <div className="anim-fade-up max-w-xl">
            <Card className="p-5">
              <h3 className="font-extrabold text-rose-600 mb-2">Danger zone</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mb-3">Clears only this device's local copy of the app data. Nothing on the server is deleted or reset — balances, users and settings are untouched, and the app resyncs from the server on next sign-in.</p>
              <Btn variant="danger" onClick={() => { resetDemo(); toast({ kind: 'info', title: 'Local data cleared on this device', body: 'Server data is unchanged. Sign in again to resync.' }) }}>Clear local data on this device</Btn>
            </Card>
          </div>
        )}
        </main>
      </div>

      <Modal open={!!kycStepUpFor} onClose={() => setKycStepUpFor(null)} title="Confirm it's you">
        <p className="text-sm text-slate-500 mb-3">Viewing identity documents needs a fresh password check. This view is written to the audit log.</p>
        <Input label="Your account password" type="password" value={kycStepPw} onChange={e => setKycStepPw(e.target.value)} />
        <Btn className="w-full mt-3 min-h-11" busy={kycStepBusy} disabled={kycStepBusy || !kycStepPw} title={!kycStepPw ? 'Enter your password to continue' : undefined} onClick={submitKycStepUp}>{kycStepBusy ? 'Checking…' : 'Verify & view documents'}</Btn>
      </Modal>
      <Modal open={!!manualFor} onClose={() => setManualFor(null)} title="Verify manually — no documents">
        <p className="text-sm text-slate-500 mb-3">You are verifying <b>{manualFor?.name}</b> without any submitted documents. This is restricted to the full admin, and the reason is written to the audit log.</p>
        <Input label="Reason (required)" value={manualReason} onChange={e => setManualReason(e.target.value)} placeholder="e.g. Known customer — documents checked in person" />
        <Btn variant="success" className="w-full mt-3 min-h-11" busy={manualBusy} disabled={manualBusy} onClick={submitManualVerify}>{manualBusy ? 'Verifying…' : 'Verify manually'}</Btn>
      </Modal>
      <Modal open={!!selTx} onClose={closeTx} title="Transaction details" size="lg" footer={selTx ? <Btn className="w-full min-h-11" onClick={() => copyTxId(selTx.id)}><Copy size={15} /> Copy Transaction ID</Btn> : undefined}>
        {selTx && (() => { const tu = db.users.find(u => u.id === selTx.userId); const dir = txDirection(selTx.category, selTx.amount); return (
          <div className="space-y-4">
            <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-2 text-sm">
              <div className="flex justify-between gap-4 items-center"><span className="text-slate-500 shrink-0">Transaction ID</span><span className="flex items-center gap-1.5 min-w-0"><span className="font-bold font-mono text-right break-all min-w-0">{selTx.id}</span><button onClick={() => copyTxId(selTx.id)} title="Copy Transaction ID" aria-label="Copy Transaction ID" className="inline-flex h-11 w-11 min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg bg-violet-100 dark:bg-violet-500/15 text-violet-600"><Copy size={15} /></button></span></div>
              {[['Customer', tu ? tu.name + ' · ' + tu.email : selTx.userId], ['Title', selTx.title], ['Category', humanLabel(tr, 'cat', selTx.category)], ['Fee', usdt(selTx.fee)], ['Status', humanLabel(tr, 'st', selTx.status)], ['Method', selTx.method ?? '—'], ['Counterparty', selTx.counterparty ?? '—'], ['Note', selTx.note ?? '—'], ['IP address', selTx.ip ?? 'Not recorded'], ['Date', fmtDateLocale(selTx.createdAt, lang, true)]].map(([k, v]) => (
                <div key={k} className="flex justify-between gap-4"><span className="text-slate-500 shrink-0">{k}</span><span className="font-bold text-right break-all min-w-0">{v}</span></div>
              ))}
              <div className="flex justify-between gap-4 border-t border-slate-200 dark:border-slate-700 pt-2"><span className="text-slate-500 shrink-0">Amount</span><span className={`font-extrabold text-right break-all min-w-0 ${txAmountCls(dir)}`}>{txSign(dir)}{usdt(Math.abs(selTx.amount))}</span></div>
            </div>
            {selTx.status === 'held' && (
              <div className="rounded-2xl bg-violet-50 dark:bg-violet-500/10 border border-violet-200/70 dark:border-violet-500/25 p-3.5 text-sm font-semibold text-violet-700 dark:text-violet-300 flex gap-2.5"><Lock size={17} className="shrink-0 mt-0.5" /><span>This transaction is <b>on hold</b> — its amount ({usdt(Math.abs(selTx.amount))}) is locked in the customer's wallet and cannot be spent. Release the hold or cancel to reverse it.</span></div>
            )}
            {selTx.status === 'cancelled' && (
              <div className="rounded-2xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200/70 dark:border-rose-500/25 p-3.5 text-sm font-semibold text-rose-600 dark:text-rose-300 flex gap-2.5"><RotateCcw size={17} className="shrink-0 mt-0.5" /><span>This transaction was <b>cancelled and reversed</b> — its balance effect has been undone.</span></div>
            )}
            {(myScope === 'full' || myScope === 'finance') && (selTx.status === 'completed' || selTx.status === 'held') && (
              <div className="space-y-2">
                {selTx.status === 'completed' && <Btn variant="outline" className="w-full min-h-11" busy={saveKey === 'txhold'} disabled={!!saveKey} onClick={() => void runSave('txhold', async () => { const err = await txHold(selTx.id); if (err) return toast({ kind: 'error', title: err }); toast({ kind: 'success', title: 'Transaction held', body: 'The amount is now locked in the customer\'s wallet.' }) })}><Pause size={15} /> Hold transaction — lock the amount</Btn>}
                {selTx.status === 'held' && <Btn variant="success" className="w-full min-h-11" busy={saveKey === 'txunhold'} disabled={!!saveKey} onClick={() => void runSave('txunhold', async () => { const err = await txUnhold(selTx.id); if (err) return toast({ kind: 'error', title: err }); toast({ kind: 'success', title: 'Hold released', body: 'The amount is available to the customer again.' }) })}><Play size={15} /> Release hold (unhold)</Btn>}
                <Btn variant="danger" className="w-full min-h-11" busy={saveKey === 'txcancel'} disabled={!!saveKey} onClick={async () => { if (!txCancelArm) { setTxCancelArm(true); setTimeout(() => setTxCancelArm(false), 4000); return } const err = await txCancel(selTx.id); setTxCancelArm(false); if (err) return toast({ kind: 'error', title: err }); toast({ kind: 'success', title: 'Transaction cancelled & reversed' }) }}>{txCancelArm ? 'Tap again to confirm — reverse ' + usdt(Math.abs(selTx.amount)) + '?' : <><RotateCcw size={15} /> Cancel & reverse transaction</>}</Btn>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 text-center">Hold locks the amount in the customer's Locked balance. Cancel fully reverses the transaction — for a send/receive, both sides are reversed together. The customer is notified either way.</p>
              </div>
            )}
          </div>
        ) })()}
      </Modal>

      <Modal open={!!bannerForm} onClose={() => setBannerForm(null)} title={bannerForm?.id ? 'Edit banner' : 'Add banner'} size="lg">
        {bannerForm && (
          <div className="space-y-4">
            <div className={`rounded-3xl bg-gradient-to-br ${bannerForm.gradient} text-white p-4`}>
              <p className="font-extrabold break-words">{bannerForm.title || 'Banner title'}</p>
              <p className="text-white/80 text-sm break-words">{bannerForm.subtitle || 'Banner subtitle'}</p>
            </div>
            <Input label="Title" value={bannerForm.title} onChange={e => setBannerForm((b: any) => ({ ...b, title: e.target.value }))} />
            <Input label="Subtitle" value={bannerForm.subtitle} onChange={e => setBannerForm((b: any) => ({ ...b, subtitle: e.target.value }))} />
            <Select label="Colour theme" value={bannerForm.gradient} onChange={(e: any) => setBannerForm((b: any) => ({ ...b, gradient: e.target.value }))}>
              {[['from-violet-600 via-purple-600 to-indigo-600', 'Violet'], ['from-emerald-500 via-teal-500 to-cyan-600', 'Emerald'], ['from-amber-500 via-orange-500 to-rose-500', 'Sunset'], ['from-sky-500 via-blue-600 to-indigo-700', 'Ocean'], ['from-fuchsia-500 via-pink-500 to-rose-500', 'Pink'], ['from-rose-500 via-red-500 to-orange-500', 'Fire'], ['from-slate-700 via-slate-800 to-slate-900', 'Midnight']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </Select>
            <label className="flex items-center gap-2 text-sm font-semibold"><input type="checkbox" checked={!!bannerForm.active} onChange={e => setBannerForm((b: any) => ({ ...b, active: e.target.checked }))} className="w-4 h-4 accent-violet-600" /> Show on the Home screen</label>
            <div className={modalFooterCls}><Btn className="w-full min-h-11" busy={saveKey === 'banner'} disabled={!!saveKey || !bannerForm.title.trim()} title={!bannerForm.title.trim() ? 'Give the banner a title first' : undefined} onClick={async () => { if (!bannerForm.title.trim()) return toast({ kind: 'error', title: 'Give the banner a title' }); const ok = await confirmToast(saveBanner({ id: bannerForm.id, title: bannerForm.title.trim(), subtitle: bannerForm.subtitle.trim(), gradient: bannerForm.gradient, active: !!bannerForm.active }) as unknown, { kind: 'success', title: 'Banner saved' }); if (ok) setBannerForm(null) }}>Save banner</Btn></div>
          </div>
        )}
      </Modal>
      <Modal open={!!newsForm} onClose={() => setNewsForm(null)} title={newsForm?.id ? 'Edit news' : 'Publish news'} size="lg">
        {newsForm && (
          <div className="space-y-4">
            <Input label="Title" value={newsForm.title} onChange={e => setNewsForm((n: any) => ({ ...n, title: e.target.value }))} />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Select label="Category" value={newsForm.category} onChange={(e: any) => setNewsForm((n: any) => ({ ...n, category: e.target.value }))}>{['Bitcoin', 'Ethereum', 'Market Analysis', 'Blockchain', 'Trading'].map(c => <option key={c}>{c}</option>)}</Select>
              <Input label="Source" value={newsForm.source} onChange={e => setNewsForm((n: any) => ({ ...n, source: e.target.value }))} />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Select label="Crypto logo shown on the card" value={newsForm.coin ?? 'NOVA'} onChange={(e: any) => setNewsForm((n: any) => ({ ...n, coin: e.target.value }))}>{['BTC', 'ETH', 'USDT', 'BNB', 'SOL', 'XRP', 'NOVA'].map(c => <option key={c} value={c}>{c === 'NOVA' ? 'NovaWallet logo' : c + ' logo'}</option>)}</Select>
            </div>
            <Input label="Excerpt" value={newsForm.excerpt} onChange={e => setNewsForm((n: any) => ({ ...n, excerpt: e.target.value }))} />
            <Input label="Body (paragraphs split by blank line)" value={newsForm.body} onChange={e => setNewsForm((n: any) => ({ ...n, body: e.target.value }))} />
            <label className="flex items-center gap-2 text-sm font-semibold"><input type="checkbox" checked={!!newsForm.featured} onChange={e => setNewsForm((n: any) => ({ ...n, featured: e.target.checked }))} className="w-4 h-4 accent-violet-600" /> Featured story</label>
            <div className={modalFooterCls}><Btn className="w-full min-h-11" busy={saveKey === 'news'} disabled={!!saveKey || !newsForm.title.trim()} title={!newsForm.title.trim() ? 'Give the news a title first' : undefined} onClick={() => void runSave('news', async () => { const ok = await confirmToast(publishNews(newsForm) as unknown, { kind: 'success', title: 'News saved' }); if (ok) setNewsForm(null) })}>Save news</Btn></div>
          </div>
        )}
      </Modal>
    </div>
  )
}


const SUP_TONE = (st: string) => st === 'pending' ? 'amber' : st === 'processing' ? 'violet' : 'green'

function SupportChat() {
  const { db, t: tr, lang } = useApp()
  const { capN, capMore } = useListCaps()
  const navigate = useNavigate()
  const [q, setQ] = useState('')
  const [filter, setFilter] = useState('all')
  const userOf = (id: string) => db.users.find(u => u.id === id)
  const list = db.tickets.filter(tk => {
    const u = userOf(tk.userId)
    const hay = `${u?.name ?? ''} @${u?.username ?? ''} ${u?.email ?? ''} ${tk.subject}`.toLowerCase()
    return (filter === 'all' || tk.status === filter) && hay.includes(q.trim().toLowerCase())
  }).slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return (
    <div>
      <div className="flex flex-col gap-3 mb-4">
        <Input placeholder="Search by username or email…" value={q} onChange={e => setQ(e.target.value)} />
        <div className="flex gap-1.5 overflow-x-auto no-scrollbar -mx-4 px-4 sm:mx-0 sm:px-0">
          {['all', 'pending', 'processing', 'resolved'].map(f => (
            <button key={f} aria-pressed={filter === f} onClick={() => setFilter(f)} className={`shrink-0 px-3.5 min-h-11 rounded-full text-xs font-bold capitalize ${filter === f ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900' : 'bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'}`}>{f === 'all' ? tr('all') : humanLabel(tr, 'st', f)}{f !== 'all' ? ` (${db.tickets.filter(t => t.status === f).length})` : ''}</button>
          ))}
        </div>
      </div>
      <p className="text-xs text-slate-500 dark:text-slate-400 mb-3">Tap a chat to open it full-page.</p>
      <div className="space-y-2 lg:space-y-0 lg:grid lg:grid-cols-2 lg:gap-2 lg:items-start">
        {list.length === 0 ? <Card><Empty title="No support chats" body="Nothing matches this search or filter." /></Card> : list.slice(0, capN('support')).map(x => {
          const u = userOf(x.userId); const last = x.messages[x.messages.length - 1]
          return (
            <button key={x.id} onClick={() => navigate('/admin/support/' + x.id)} className="w-full text-left">
              <Card className="p-4">
                <div className="flex items-center gap-3">
                  <Avatar name={u?.name ?? '?'} photo={u?.photo} />
                  <div className="flex-1 min-w-0">
                    <p className="font-bold truncate">{x.subject}</p>
                    <p className="text-xs text-slate-500 dark:text-slate-400 truncate">{u?.name} · @{u?.username} · {u?.email}</p>
                    {last && <p className="text-xs text-slate-500 truncate mt-0.5">{last.from === 'admin' ? 'Support: ' : last.from === 'system' ? 'System: ' : ''}{last.text}</p>}
                    {last?.from === 'user' && (x.adminReadAt ?? '') < x.updatedAt && <span className="inline-block w-2 h-2 rounded-full bg-rose-500 ml-1.5 align-middle" />}
                  </div>
                  <div className="text-right shrink-0"><Badge tone={SUP_TONE(x.status)}>{humanLabel(tr, 'st', x.status)}</Badge><p className="text-[10px] text-slate-500 dark:text-slate-400 mt-1">{fmtDateLocale(x.updatedAt, lang, true)}</p><p className="text-[10px] font-bold text-violet-500 mt-0.5 capitalize">{x.route ?? 'general'}{x.rating ? <> · {x.rating === 'good' ? <ThumbsUp size={11} className="inline text-emerald-500" aria-label="Rated helpful" /> : <ThumbsDown size={11} className="inline text-rose-500" aria-label="Rated not helpful" />}</> : ''}</p></div>
                </div>
              </Card>
            </button>
          )
        })}
        {capMore('support', list.length)}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// User details as a full PAGE (formerly the Manage modal): the identity
// card stays on top and every section lives behind its own menu entry,
// the same pattern as the full-page support chat.
const USER_SECTION_GROUPS = [
  { label: 'Money', items: [
    { id: 'adjust', label: 'Adjust balance', icon: Wallet },
    { id: 'trade', label: 'Crypto trade', icon: ArrowLeftRight },
    { id: 'locked', label: 'Locked holdings', icon: Lock },
    { id: 'money', label: 'Money history', icon: HandCoins },
    { id: 'statement', label: 'Statement', icon: ScrollText },
    { id: 'coin', label: 'Coin', icon: Coins },
  ] },
  { label: 'Account', items: [
    { id: 'overview', label: 'Overview', icon: LayoutDashboard },
    { id: 'controls', label: 'Account controls', icon: SettingsIcon },
    { id: 'pin', label: 'PIN recovery', icon: ShieldCheck },
    { id: 'sessions', label: 'Sessions & devices', icon: Smartphone },
    { id: 'risk', label: 'Risk signals', icon: AlertTriangle },
  ] },
  { label: 'Communication', items: [
    { id: 'tickets', label: 'Support tickets', icon: MessageCircle },
    { id: 'emails', label: 'Email history', icon: Mail },
    { id: 'message', label: 'Send message', icon: Send },
    { id: 'notes', label: 'Notes & tags', icon: Tag },
  ] },
  { label: 'More', items: [
    { id: 'referrals', label: 'Referrals', icon: Gift },
    { id: 'activity', label: 'Activity log', icon: History },
    { id: 'viewas', label: 'View as user', icon: Eye },
  ] },
  { label: 'Control', items: [
    { id: 'control', label: 'Remove user', icon: Trash2 },
  ] },
] as const

const USER_SECTION_IDS = USER_SECTION_GROUPS.flatMap(g => g.items.map(i => i.id)) as readonly string[]
const ADMIN_USER_SECTION_KEY = 'nw-admin-user-section'
const validUserSection = (raw: string | null): string | null => raw && USER_SECTION_IDS.includes(raw) ? raw : null
const initialUserSection = (userId?: string): string => {
  try {
    return validUserSection(new URLSearchParams(window.location.search).get('section'))
      ?? validUserSection(userId ? localStorage.getItem(ADMIN_USER_SECTION_KEY + ':' + userId) : null)
      ?? 'overview'
  } catch { return 'overview' }
}

const registrationCountryLabel = (code?: string) => {
  if (!code) return 'Not recorded'
  const cc = code.toUpperCase()
  try { return new (Intl as any).DisplayNames(['en'], { type: 'region' }).of(cc) + ' (' + cc + ')' } catch { return cc }
}

export function AdminUserPage() {
  const { userId } = useParams()
  const navigate = useNavigate()
  const decision = useDecision()
  const { capN, capMore } = useListCaps()
  const { user, db, t: tr, lang, decideUpgrade, setUserLevel, setUserStatus, adjustBalance, adminResetPin, setUserLoanLimit, adminBuyCrypto, adminSellCrypto, adminReleaseStake, adminClearLocked, setAdminScope, setAdminRole, txUnhold, decideDeposit, decideWithdraw, decideLoan, toast, adminDeleteUser } = useApp()
  const usdt = (bdt: number) => fmtUsdtBdt(bdt, db.settings.bdtPerUsd)
  const byDateDesc = <T extends { createdAt: string; id?: string }>(arr: T[]): T[] => [...arr].sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')) || String(b.id ?? '').localeCompare(String(a.id ?? '')))
  const { coins } = useMarket(30_000)
  const priceOfA = (sym: string) => sym === 'USDT' ? 1 : coins.find(c => c.symbol === sym)?.priceUsd ?? 0
  const [searchParams, setSearchParams] = useSearchParams()
  const [section, setSection] = useState<string>(() => initialUserSection(userId))
  const [drawerOpen, setDrawerOpen] = useState(false)
  // Refresh persistence, same pattern as the admin tab: ?section= in
  // the URL (shareable, back-button friendly) + localStorage fallback.
  // The user id is already in the path, so refresh reopens this exact
  // user on this exact section.
  const goSection = (id: string) => {
    setDrawerOpen(false)
    if (id === section) return
    const p = new URLSearchParams(searchParams); p.set('section', id)
    setSearchParams(p)
    setSection(id)
  }
  useEffect(() => {
    const sec = validUserSection(searchParams.get('section'))
    if (sec && sec !== section) setSection(sec)
  }, [searchParams]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    try { if (userId) localStorage.setItem(ADMIN_USER_SECTION_KEY + ':' + userId, section) } catch { /* private mode */ }
    if (validUserSection(searchParams.get('section')) !== section) {
      const p = new URLSearchParams(searchParams); p.set('section', section)
      setSearchParams(p, { replace: true })
    }
  }, [section]) // eslint-disable-line react-hooks/exhaustive-deps
  useBodyScrollLock(drawerOpen, 1024)
  const [extras, setExtras] = useState<any>(null)
  const [notesText, setNotesText] = useState(''); const [tagsSel, setTagsSel] = useState<string[]>([]); const [notesBusy, setNotesBusy] = useState(false)
  const [customTag, setCustomTag] = useState('')
  // Feature blocks + per-user limits (finance/full only), seeded from extras.
  const [featBlocks, setFeatBlocks] = useState<Record<FeatureBlockKey, boolean>>(emptyFeatureBlocks)
  const [blockBusy, setBlockBusy] = useState<string | null>(null)
  const [limOutflow, setLimOutflow] = useState(''); const [limDeposit, setLimDeposit] = useState(''); const [limBusy, setLimBusy] = useState(false)
  const [revokeArm, setRevokeArm] = useState(false); const [revokeBusy, setRevokeBusy] = useState(false)
  // Read-only "view as user" snapshot, fetched when the section opens.
  const [viewData, setViewData] = useState<any>(null); const [viewLoading, setViewLoading] = useState(false); const [viewError, setViewError] = useState('')
  const [msgTitle, setMsgTitle] = useState(''); const [msgBody, setMsgBody] = useState(''); const [msgEmail, setMsgEmail] = useState(false); const [msgBusy, setMsgBusy] = useState(false)
  const suidOf = (rec: any) => rec?.fbUid ?? rec?.id ?? userId
  const loadExtras = (seedForms = false) => { const rec = dbRefUsers(); apiGet('/v1/admin/user-extras?userId=' + suidOf(rec)).then(r => { if (r?.extras) { setExtras(r.extras); if (seedForms) { setNotesText(r.extras.notes ?? ''); setTagsSel(r.extras.tags ?? []); setFeatBlocks(normalizeFeatureBlocks(r.extras.featureBlocks)); setLimOutflow(r.extras.userLimits?.dailyOutflowUsdt != null ? String(r.extras.userLimits.dailyOutflowUsdt) : ''); setLimDeposit(r.extras.userLimits?.depositMaxUsdt != null ? String(r.extras.userLimits.depositMaxUsdt) : '') } } }).catch(() => {}) }
  const dbRefUsers = () => db.users.find(x => x.id === userId)
  useEffect(() => { setExtras(null); setViewData(null); setViewError(''); setRevokeArm(false); loadExtras(true) }, [userId]) // eslint-disable-line react-hooks/exhaustive-deps
  const loadViewAs = () => {
    setViewLoading(true); setViewError('')
    apiGet('/v1/admin/user-view?userId=' + suidOf(dbRefUsers()))
      .then(r => { if (r?.view) setViewData(r.view); else setViewError('The server returned no view for this user.') })
      .catch((e: any) => setViewError(e.message || 'Could not load the user view.'))
      .finally(() => setViewLoading(false))
  }
  useEffect(() => { if (section === 'viewas') loadViewAs() }, [section, userId]) // eslint-disable-line react-hooks/exhaustive-deps
  const [mAdjAmt, setMAdjAmt] = useState(''); const [mLoanLimit, setMLoanLimit] = useState('')
  const [coinAdjPts, setCoinAdjPts] = useState(''); const [coinAdjReason, setCoinAdjReason] = useState(''); const [coinAdjBusy, setCoinAdjBusy] = useState(false)
  const [mAdjDir, setMAdjDir] = useState<'add' | 'deduct'>('add'); const [mAdjTitle, setMAdjTitle] = useState('Charge'); const [mAdjNote, setMAdjNote] = useState('')
  const [mSym, setMSym] = useState('BTC'); const [mSide, setMSide] = useState<'buy' | 'sell'>('buy'); const [mTradeAmt, setMTradeAmt] = useState('')
  const [mClearArm, setMClearArm] = useState(false)
  const [adjBusy, setAdjBusy] = useState(false); const [tradeBusy, setTradeBusy] = useState(false); const [loanLimitBusy, setLoanLimitBusy] = useState(false)
  // Same success-after-confirm rule as the main Admin page.
  const confirmToast = async (ret: unknown, success: { kind: 'success' | 'info'; title: string; body?: string }): Promise<boolean> => {
    if (!ret || typeof (ret as any).then !== 'function') return true
    const r = await ret
    if (typeof r === 'string' && r) { toast({ kind: 'error', title: r }); return false }
    toast(success); return true
  }
  const [mNewPin, setMNewPin] = useState(''); const [mPinArm, setMPinArm] = useState(false); const [mPinBusy, setMPinBusy] = useState(false)
  const [delText, setDelText] = useState(''); const [delBusy, setDelBusy] = useState(false)
  const u = db.users.find(x => x.id === userId) ?? null
  useEffect(() => { setMLoanLimit(u?.loanLimitOverride ? String(Math.round(u.loanLimitOverride / db.settings.bdtPerUsd * 100) / 100) : '') }, [userId]) // eslint-disable-line react-hooks/exhaustive-deps
  const copyTxId = async (id: string) => { try { await navigator.clipboard.writeText(id); toast({ kind: 'success', title: 'Copied', body: id }) } catch { toast({ kind: 'error', title: 'Copy failed', body: id }) } }
  const myScope = user?.adminScope ?? 'full'
  // Support/content admins have no money data (no overview payload) —
  // hide money sections/balances instead of showing fake zeros.
  const canSeeMoney = myScope === 'full' || myScope === 'finance'
  // Feature-block toggle: saves immediately; reverts on server failure.
  const toggleFeatureBlock = async (key: FeatureBlockKey, label: string) => {
    if (!u || blockBusy) return
    const prev = featBlocks
    const next = { ...featBlocks, [key]: !featBlocks[key] }
    setFeatBlocks(next); setBlockBusy(key)
    try {
      const r = await apiPost('/v1/admin/user-feature-blocks', { userId: suidOf(u), blocks: next })
      if (r?.blocks) setFeatBlocks(normalizeFeatureBlocks(r.blocks))
      toast({ kind: 'success', title: label + (next[key] ? ' blocked for ' : ' unblocked for ') + u.name })
    } catch (e: any) {
      setFeatBlocks(prev)
      toast({ kind: 'error', title: e.message || 'Could not save the feature block' })
    } finally { setBlockBusy(null) }
  }
  const saveUserLimits = async (reset = false) => {
    if (!u || limBusy) return
    const parse = (s: string) => s.trim() === '' ? null : Number(s)
    const dailyOutflowUsdt = reset ? null : parse(limOutflow)
    const depositMaxUsdt = reset ? null : parse(limDeposit)
    if ([dailyOutflowUsdt, depositMaxUsdt].some(v => v !== null && (!Number.isFinite(v) || v <= 0))) return toast({ kind: 'error', title: 'Enter a limit above 0 USDT, or leave it empty for the default' })
    setLimBusy(true)
    try {
      const r = await apiPost('/v1/admin/user-limits', { userId: suidOf(u), dailyOutflowUsdt, depositMaxUsdt })
      const limits = r?.limits ?? { dailyOutflowUsdt, depositMaxUsdt }
      setExtras((x: any) => x ? { ...x, userLimits: limits } : x)
      setLimOutflow(limits.dailyOutflowUsdt != null ? String(limits.dailyOutflowUsdt) : '')
      setLimDeposit(limits.depositMaxUsdt != null ? String(limits.depositMaxUsdt) : '')
      toast({ kind: 'success', title: reset ? 'Limits reset to defaults' : 'Per-user limits saved' })
    } catch (e: any) { toast({ kind: 'error', title: e.message || 'Could not save the limits' }) }
    finally { setLimBusy(false) }
  }
  const addCustomTag = () => {
    const tg = customTag.trim()
    if (!tg) return
    if (tg.length > 30) return toast({ kind: 'error', title: 'Tags can be at most 30 characters' })
    if (tagsSel.some(x => x.toLowerCase() === tg.toLowerCase())) { setCustomTag(''); return toast({ kind: 'info', title: 'That tag is already on this user' }) }
    if (tagsSel.length >= 8) return toast({ kind: 'error', title: 'At most 8 tags per user' })
    setTagsSel(prev => [...prev, tg]); setCustomTag('')
  }
  if (!user) return null
  if (!u) return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      <div className="max-w-3xl mx-auto px-4 py-10">
        <button onClick={() => navigate('/admin?tab=users')} className="inline-flex items-center gap-1.5 text-sm font-bold text-violet-600 mb-6"><ArrowLeft size={16} /> Back to Users</button>
        <Empty title="User not found" body="This account may still be loading — go back and try again in a moment." />
      </div>
    </div>
  )

          const lvlDef = db.levels.find(l => l.level === u.level)
          const pendingReq = db.levelRequests.find(r => r.userId === u.id && r.status === 'pending')
          const sw = db.wallets.find(x => x.userId === u.id) ?? null
          const holdings = Object.entries(sw?.holdings ?? {}).filter(([, a]) => a > 0)
          const cryptoValueBdt = holdings.reduce((sum, [sym, a]) => sum + a * priceOfA(sym) * db.settings.bdtPerUsd, 0)
          const stakes = db.stakes.filter(st => st.userId === u.id && st.status === 'active')
          const pendWd = db.withdrawals.filter(x => x.userId === u.id && x.status === 'pending')
          const heldTxs = byDateDesc(db.txs.filter(t => t.userId === u.id && t.status === 'held'))
          // A held SEND locks its money in the RECIPIENT's account, not in
          // this user's locked balance — keep it out of this user's sum.
          const selSuid = u.fbUid ?? u.id
          const isPairSend = (t: (typeof heldTxs)[number]) => t.category === 'send' && db.txs.some(x => x.category === 'receive' && x.status === 'held' && x.counterparty === selSuid && Math.abs(x.amount) === Math.abs(t.amount))
          const heldSum = heldTxs.filter(t => !isPairSend(t)).reduce((a, t) => a + Math.abs(t.amount), 0)
          const stmt = byDateDesc(db.txs.filter(t => t.userId === u.id))
          const pinLocked = !!u.pinLockedUntil && new Date(u.pinLockedUntil).getTime() > Date.now()
          const ADJ_TITLES = ['Charge', 'Complaint', 'Hold', 'Refund', 'Bonus', 'Compensation', 'Correction']
          const tradePrice = priceOfA(mSym)
          const sellHolding = sw?.holdings[mSym] ?? 0
          const totalWealth = (sw?.available ?? 0) + (sw?.locked ?? 0) + cryptoValueBdt

  return (
    <div>
      {/* Sub-header sticks UNDER the AdminShell admin bar (top-16) — this page
          lives inside the admin chrome, not the customer Layout. */}
      <header className="nw-user-subheader sticky top-16 md:top-[4.5rem] z-20 mb-4 bg-white/85 dark:bg-slate-950/85 backdrop-blur-xl border-b border-slate-200/60 dark:border-slate-800">
        <div className="h-14 flex items-center gap-2 sm:gap-3">
          <button onClick={() => setDrawerOpen(true)} aria-label="Open sections menu" className={`${iconBtnCls} bg-slate-100 dark:bg-slate-800 lg:hidden`}><Menu size={18} /></button>
          <button onClick={() => navigate('/admin?tab=users')} aria-label="Back to Users" className={`${iconBtnCls} bg-slate-100 dark:bg-slate-800`}><ArrowLeft size={18} /></button>
          <h1 className="font-extrabold text-base sm:text-lg truncate min-w-0 flex-1">User details</h1>
        </div>
      </header>
      <main className="space-y-4">
        {decision.el}
{/* Header */}
              <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-violet-600 via-purple-600 to-cyan-500 p-4 text-white shadow-lg shadow-violet-600/25">
                <div className="flex items-center gap-3.5">
                  <span className="rounded-full ring-2 ring-white/40 shrink-0"><Avatar name={u.name} photo={u.photo} size={52} /></span>
                  <div className="flex-1 min-w-0">
                    <p className="font-extrabold text-lg leading-tight truncate">{u.name}</p>
                    <p className="text-white/75 text-xs font-semibold truncate" title={u.email}>@{u.username} · {u.email}</p>
                    <div className="flex flex-wrap gap-1.5 mt-2">
                      <span className="px-2 py-0.5 rounded-full bg-white/20 text-[11px] font-extrabold">Level {u.level}</span>
                      <span className="px-2 py-0.5 rounded-full bg-white/20 text-[11px] font-extrabold capitalize">{humanLabel(tr, 'st', u.status)}</span>
                      <span className="px-2 py-0.5 rounded-full bg-white/20 text-[11px] font-extrabold">{u.kyc === 'verified' ? 'KYC verified' : u.kyc === 'pending' ? 'KYC pending' : 'KYC unverified'}</span>
                      {u.registrationCountry && <span className="px-2 py-0.5 rounded-full bg-white/20 text-[11px] font-extrabold"><Globe size={12} className="inline -mt-0.5 mr-1" aria-hidden />{registrationCountryLabel(u.registrationCountry)}</span>}
                      {u.role === 'admin' && <span className="px-2 py-0.5 rounded-full bg-amber-300 text-amber-900 text-[11px] font-extrabold capitalize"><ShieldCheck size={12} className="inline -mt-0.5 mr-1" aria-hidden />Admin · {u.adminScope ?? 'full'}</span>}
                    </div>
                  </div>
                </div>
                <div className="mt-3.5 rounded-2xl bg-black/25 px-3.5 py-2.5 flex items-end justify-between gap-3">
                  {canSeeMoney
                    ? <div className="min-w-0"><p className="text-[10px] font-bold uppercase tracking-wider text-white/60">Total balance · incl. locked + crypto</p><p className="font-extrabold leading-tight tabular-nums whitespace-nowrap text-[clamp(1rem,5vw,1.25rem)]" title={usdt(totalWealth)}>{usdt(totalWealth)}</p></div>
                    : <div className="min-w-0"><p className="text-[10px] font-bold uppercase tracking-wider text-white/60">Balance</p><p className="font-bold text-sm leading-tight">Hidden for your admin role</p></div>}
                  <p className="text-[11px] font-semibold text-white/60 text-right shrink-0">Joined<br /><span className="text-white/85">{fmtDateLocale(u.createdAt, lang, true)}</span></p>
                </div>
              </div>
        {drawerOpen && (
          <div className="fixed inset-0 z-50 lg:hidden">
            <div className="absolute inset-0 bg-black/50" onClick={() => setDrawerOpen(false)} />
            <div className="absolute left-0 top-0 bottom-0 w-72 max-w-[85vw] bg-white dark:bg-slate-900 shadow-2xl overflow-y-auto p-4 lg:hidden">
              <div className="flex items-center justify-between mb-2">
                <p className="font-extrabold">Sections</p>
                <button onClick={() => setDrawerOpen(false)} aria-label="Close menu" className={`${iconBtnCls} bg-slate-100 dark:bg-slate-800`}><X size={18} /></button>
              </div>
              {USER_SECTION_GROUPS.filter(g => canSeeMoney || g.label !== 'Money').map(g => (
                <div key={g.label} className="mt-3">
                  <p className="text-[11px] font-extrabold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-2 mb-1.5">{g.label}</p>
                  <div className="space-y-1">
                    {g.items.map(sec => (
                      <button key={sec.id} onClick={() => goSection(sec.id)} className={'w-full min-h-11 flex items-center gap-2.5 px-3 py-2.5 rounded-2xl text-sm font-bold text-left transition active:scale-[0.98] ' + (section === sec.id ? 'bg-violet-600 text-white shadow-lg shadow-violet-600/25' : 'hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300')}>
                        <sec.icon size={16} className="shrink-0" /> <span className="min-w-0 truncate">{sec.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
        <div className="lg:flex lg:items-start lg:gap-5">
          {/* Persistent section rail on desktop; the drawer above stays mobile-only. */}
          <aside className="hidden lg:block w-60 shrink-0 sticky top-36 max-h-[calc(100vh-9.5rem)] overflow-y-auto rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-3" aria-label="User sections">
            <p className="font-extrabold px-2 pt-1">Sections</p>
            {USER_SECTION_GROUPS.filter(g => canSeeMoney || g.label !== 'Money').map(g => (
              <div key={g.label} className="mt-3">
                <p className="text-[11px] font-extrabold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-2 mb-1.5">{g.label}</p>
                <div className="space-y-1">
                  {g.items.map(sec => (
                    <button key={sec.id} onClick={() => goSection(sec.id)} aria-current={section === sec.id ? 'page' : undefined} className={'w-full min-h-11 flex items-center gap-2.5 px-3 py-2.5 rounded-2xl text-sm font-bold text-left transition active:scale-[0.98] ' + (section === sec.id ? 'bg-violet-600 text-white shadow-lg shadow-violet-600/25' : 'hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300')}>
                      <sec.icon size={16} className="shrink-0" /> <span className="min-w-0 truncate">{sec.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </aside>
          <div className="flex-1 min-w-0 space-y-4">
            {section === 'overview' && (<>
{/* Balance cards (money scopes only — never fake zeros) */}
              {!canSeeMoney && <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 text-sm text-slate-500">Balances and money history are hidden for your admin role. Support tickets, KYC status and account details below are live.</div>}
              {canSeeMoney && <div className="grid grid-cols-2 xl:grid-cols-4 gap-2.5">
                <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-3.5">
                  <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400 flex items-center gap-1.5"><Wallet size={13} /> Available cash</p>
                  <p className="font-extrabold mt-1 tabular-nums whitespace-nowrap text-[clamp(0.95rem,4vw,1.125rem)]">{usdt(sw?.available ?? 0)}</p>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 font-semibold">Spendable right now</p>
                </div>
                <div className={`rounded-3xl border p-3.5 ${(sw?.locked ?? 0) > 0 ? 'border-violet-300/70 dark:border-violet-500/30 bg-violet-50/70 dark:bg-violet-500/5' : 'border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900'}`}>
                  <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400 flex items-center gap-1.5"><Lock size={13} /> Locked</p>
                  <p className="font-extrabold mt-1 tabular-nums whitespace-nowrap text-[clamp(0.95rem,4vw,1.125rem)]">{usdt(sw?.locked ?? 0)}</p>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 font-semibold">Stakes · cash-outs · holds</p>
                </div>
                <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-3.5">
                  <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">Available incl. USDT</p>
                  <p className="font-extrabold mt-1 tabular-nums whitespace-nowrap text-[clamp(0.95rem,4vw,1.125rem)]">{usdt((sw?.available ?? 0) + (sw?.holdings.USDT ?? 0) * db.settings.bdtPerUsd)}</p>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 font-semibold">The customer's Home figure</p>
                </div>
                <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-3.5">
                  <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">Crypto value (live)</p>
                  <p className="font-extrabold mt-1 tabular-nums whitespace-nowrap text-[clamp(0.95rem,4vw,1.125rem)]">{usdt(cryptoValueBdt)}</p>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 font-semibold">{holdings.length} asset{holdings.length === 1 ? '' : 's'} held</p>
                </div>
              </div>}
              {canSeeMoney && holdings.length > 0 && (
                <div className="flex flex-wrap gap-1.5 -mt-1">
                  {holdings.map(([sym, a]) => (
                    <span key={sym} className="px-2.5 py-1 rounded-full bg-slate-100 dark:bg-slate-800 text-[11px] font-extrabold">{sym} · <span className="tabular-nums">{fmtCrypto(a, sym)}</span> <span className="text-slate-500 dark:text-slate-400 font-bold">({fmtUSDT(a * priceOfA(sym))})</span></span>
                  ))}
                </div>
              )}
              {/* Details */}
              <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 p-4 text-sm space-y-2">
                <div className="flex justify-between items-center gap-3"><span className="text-slate-500 shrink-0">User ID</span><span className="flex items-center gap-1.5 min-w-0"><span className="font-bold font-mono text-[13px] break-all text-right">{u.id}</span><button onClick={() => copyTxId(u.id)} title="Copy user ID" aria-label="Copy user ID" className="inline-flex h-11 w-11 min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg bg-violet-100 dark:bg-violet-500/15 text-violet-600"><Copy size={14} /></button></span></div>
                <div className="flex justify-between gap-3"><span className="text-slate-500 shrink-0">Phone</span><span className="font-bold break-all text-right min-w-0">{u.phone}</span></div>
                <div className="flex justify-between gap-3"><span className="text-slate-500 shrink-0">Email</span><span className="font-bold break-all text-right min-w-0">{u.email}</span></div>
                <div className="flex justify-between gap-3"><span className="text-slate-500 shrink-0">Registration country</span><span className="font-bold text-right break-words min-w-0">{registrationCountryLabel(u.registrationCountry)}</span></div>
              </div>
              {/* KYC status — data lives in the KYC Verification tab */}
              <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 p-4 text-sm flex items-center justify-between gap-3">
                <span className="flex items-center gap-2 font-bold shrink-0"><ShieldCheck size={17} className="text-violet-500 shrink-0" /> KYC status</span>
                <span className="flex flex-wrap items-center justify-end gap-2 min-w-0">
                  <span className="font-bold">{u.kyc === 'verified' ? 'Verified' : u.kyc === 'pending' ? 'Pending review' : 'Not verified'}</span>
                  {u.kyc === 'pending' && <Btn variant="outline" className="min-h-11" onClick={() => { navigate('/admin?tab=kyc&kycfocus=' + u.id) }}>Review in KYC tab →</Btn>}
                </span>
              </div>
            </>)}
            {section === 'adjust' && (<>
{/* Titled balance adjustment */}
              <div className="rounded-3xl border-2 border-slate-200/80 dark:border-slate-700/60 p-4">
                <p className="font-extrabold text-sm"><HandCoins size={16} className="inline -mt-0.5 mr-1.5 text-violet-500" aria-hidden />Adjust balance <span className="text-slate-500 dark:text-slate-400 font-semibold">— shows in the statement with your title</span></p>
                <div className="grid grid-cols-2 gap-1 p-1 rounded-2xl bg-slate-100 dark:bg-slate-800 mt-3">
                  {([['add', '＋ Add money'], ['deduct', '− Deduct']] as const).map(([d, l]) => (
                    <button key={d} aria-pressed={mAdjDir === d} onClick={() => setMAdjDir(d)} className={`min-h-11 rounded-xl text-sm font-bold transition ${mAdjDir === d ? 'bg-white dark:bg-slate-900 shadow ' + (d === 'add' ? 'text-emerald-600' : 'text-rose-600') : 'text-slate-500'}`}>{l}</button>
                  ))}
                </div>
                <p className="text-xs font-bold text-slate-500 dark:text-slate-400 mt-3.5 mb-1.5">TITLE (appears in the customer's statement)</p>
                <div className="flex flex-wrap gap-1.5">
                  {ADJ_TITLES.map(tl => (
                    <button key={tl} aria-pressed={mAdjTitle === tl} onClick={() => setMAdjTitle(tl)} className={`px-3.5 min-h-11 rounded-full text-xs font-extrabold transition ${mAdjTitle === tl ? 'bg-violet-600 text-white shadow' : 'bg-slate-100 dark:bg-slate-800 text-slate-500'}`}>{tl}</button>
                  ))}
                </div>
                <div className="space-y-3 mt-3">
                  <Input label="…or a custom title" value={mAdjTitle} onChange={e => setMAdjTitle(e.target.value)} />
                  <Input label={'Amount (USDT) — ' + (mAdjDir === 'add' ? 'added to Available' : 'deducted from Available')} type="number" value={mAdjAmt} onChange={e => setMAdjAmt(e.target.value)} />
                  {Number(mAdjAmt) > 0 && <p className={`text-xs font-bold -mt-1 ${mAdjDir === 'add' ? 'text-emerald-600' : 'text-rose-500'}`}>{mAdjDir === 'add' ? '+' : '−'}{Number(mAdjAmt).toLocaleString('en-US', { maximumFractionDigits: 6 })} USDT {mAdjDir === 'add' ? 'will be added to' : 'will be deducted from'} the cash balance (available now: {usdt(sw?.available ?? 0)})</p>}
                  <Input label="Note (optional)" placeholder="e.g. Support ticket #123 — service charge" value={mAdjNote} onChange={e => setMAdjNote(e.target.value)} />
                  <Btn variant={mAdjDir === 'add' ? 'success' : 'danger'} className="w-full min-h-11" busy={adjBusy} disabled={adjBusy || !(Number(mAdjAmt) > 0)} title={!(Number(mAdjAmt) > 0) ? 'Enter an amount first' : undefined} onClick={async () => { if (adjBusy) return; const a = Number(mAdjAmt); if (!a || a <= 0) return toast({ kind: 'error', title: 'Enter an amount' }); if (!mAdjTitle.trim()) return toast({ kind: 'error', title: 'A title is required — it appears in the statement' }); if (mAdjDir === 'deduct' && Math.round(a * db.settings.bdtPerUsd) > (sw?.available ?? 0)) return toast({ kind: 'error', title: 'Deduction exceeds the available balance' }); setAdjBusy(true); const ok = await confirmToast(adjustBalance(u.id, (mAdjDir === 'add' ? 1 : -1) * Math.round(a * db.settings.bdtPerUsd), mAdjTitle.trim(), mAdjNote.trim() || undefined) as unknown, { kind: 'success', title: (mAdjDir === 'add' ? 'Added' : 'Deducted') + ' — recorded in the statement as “' + mAdjTitle.trim() + '”' }).finally(() => setAdjBusy(false)); if (ok) { setMAdjAmt(''); setMAdjNote('') } }}>{adjBusy ? <Loader2 size={16} className="animate-spin" /> : (mAdjDir === 'add' ? '＋ Add' : '− Deduct') + ' — statement title: ' + (mAdjTitle.trim() || '…')}</Btn>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1.5">Writes a statement entry with this exact title + an audit log line, and notifies the customer. A deduction shows as a red − amount in the customer's statement.</p>
              </div>
            </>)}
            {section === 'trade' && (<>
{/* Support crypto trade */}
              <div className="rounded-3xl border-2 border-slate-200/80 dark:border-slate-700/60 p-4">
                <p className="font-extrabold text-sm">Crypto buy / sell <span className="text-slate-500 dark:text-slate-400 font-semibold">— on the customer's behalf</span></p>
                <div className="grid grid-cols-2 gap-1 p-1 rounded-2xl bg-slate-100 dark:bg-slate-800 mt-3">
                  {([['buy', 'Buy'], ['sell', 'Sell']] as const).map(([sd, l]) => (
                    <button key={sd} aria-pressed={mSide === sd} onClick={() => setMSide(sd)} className={`min-h-11 rounded-xl text-sm font-bold transition ${mSide === sd ? 'bg-white dark:bg-slate-900 shadow ' + (sd === 'buy' ? 'text-emerald-600' : 'text-rose-600') : 'text-slate-500'}`}>{l}</button>
                  ))}
                </div>
                <div className="space-y-3 mt-3">
                  <Select label="Coin" value={mSym} onChange={(e: any) => setMSym(e.target.value)}>
                    {Object.keys(COIN_META).map(sym => <option key={sym} value={sym}>{sym} — {COIN_META[sym].name}</option>)}
                  </Select>
                  <p className="text-xs text-slate-500 dark:text-slate-400 -mt-1">Live price: <b className="text-slate-600 dark:text-slate-200">{mSym === 'USDT' ? '$1.00 (pegged)' : fmtPrice(tradePrice)}</b> · Customer holds <b className="text-slate-600 dark:text-slate-200">{sellHolding} {mSym}</b></p>
                  <div className="relative">
                    <Input label={mSide === 'buy' ? 'Spend (USDT)' : 'Amount (' + mSym + ')'} type="number" value={mTradeAmt} onChange={e => setMTradeAmt(e.target.value)} />
                    {mSide === 'sell' && sellHolding > 0 && <button onClick={() => setMTradeAmt(String(sellHolding))} className="absolute right-3 top-[34px] text-xs font-extrabold text-violet-600">MAX</button>}
                  </div>
                  {mSide === 'buy' && Number(mTradeAmt) > 0 && tradePrice > 0 && <p className="text-xs font-bold text-emerald-600 -mt-1">≈ receives {(Number(mTradeAmt) / tradePrice).toFixed(6)} {mSym}</p>}
                  {mSide === 'sell' && Number(mTradeAmt) > 0 && <p className="text-xs font-bold text-rose-500 -mt-1">≈ receives {fmtUSDT(Number(mTradeAmt) * tradePrice)} {mSym === 'USDT' ? '(to cash balance)' : '(to USDT holding)'}</p>}
                  <Btn variant={mSide === 'buy' ? 'success' : 'danger'} className="w-full min-h-11" busy={tradeBusy} disabled={tradeBusy || !(Number(mTradeAmt) > 0)} title={!(Number(mTradeAmt) > 0) ? 'Enter an amount first' : undefined} onClick={async () => { if (tradeBusy) return; const a = Number(mTradeAmt); if (!a || a <= 0) return toast({ kind: 'error', title: 'Enter an amount' }); setTradeBusy(true); const err = await (mSide === 'buy' ? adminBuyCrypto(u.id, mSym, a, tradePrice) : adminSellCrypto(u.id, mSym, a, tradePrice)).finally(() => setTradeBusy(false)); if (err) return toast({ kind: 'error', title: err }); setMTradeAmt(''); toast({ kind: 'success', title: (mSide === 'buy' ? 'Bought ' : 'Sold ') + mSym + ' for ' + u.name }) }}>{tradeBusy ? <Loader2 size={16} className="animate-spin" /> : (mSide === 'buy' ? 'Buy ' : 'Sell ') + mSym + ' for customer'}</Btn>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1.5">Uses the customer's own balances (USDT holding first, cash covers the rest — same as their own trades). Audited + the customer is notified.</p>
              </div>
            </>)}
            {section === 'locked' && (<>
{/* Locked manager */}
              <div className="rounded-3xl border-2 border-slate-200/80 dark:border-slate-700/60 p-4">
                <p className="font-extrabold text-sm"><Lock size={16} className="inline -mt-0.5 mr-1.5 text-violet-500" aria-hidden />Locked holdings <span className="text-slate-500 dark:text-slate-400 font-semibold">— total {usdt(sw?.locked ?? 0)}</span></p>
                <div className="space-y-2 mt-3">
                  {heldTxs.map(tx => (
                    <div key={tx.id} className="flex items-center gap-2.5 rounded-2xl bg-violet-50 dark:bg-violet-500/10 px-3.5 py-2.5">
                      <span className="flex-1 min-w-0 text-sm"><b>{isPairSend(tx) ? '⏸ Sent transfer on hold — locked at the recipient' : '⏸ Transaction on hold'}</b> <span className="text-slate-500 dark:text-slate-400 text-xs block truncate">{tx.title} · {tx.id} · {fmtDateLocale(tx.createdAt, lang, true)}</span></span>
                      <b className="text-sm">{usdt(Math.abs(tx.amount))}</b>
                      <Btn variant="outline" className="min-h-11" onClick={async () => { const err = await txUnhold(tx.id); if (err) return toast({ kind: 'error', title: err }); toast({ kind: 'success', title: 'Hold released to Available' }) }}>Unhold</Btn>
                    </div>
                  ))}
                  {stakes.map(st => (
                    <div key={st.id} className="flex items-center gap-2.5 rounded-2xl bg-slate-50 dark:bg-slate-800/70 px-3.5 py-2.5">
                      <span className="flex-1 min-w-0 text-sm"><b><Sprout size={14} className="inline -mt-0.5 mr-1 text-emerald-500" aria-hidden />Stake</b> <span className="text-slate-500 dark:text-slate-400 text-xs block">{st.apy}% APY · {st.termDays === 0 ? 'Flexible' : st.termDays + ' days'} · since {fmtDateLocale(st.startAt, lang, true)}</span></span>
                      <b className="text-sm">{usdt(st.amount)}</b>
                      <Btn variant="outline" className="min-h-11" onClick={() => { adminReleaseStake(u.id, st.id); toast({ kind: 'success', title: 'Stake released to Available' }) }}>Release</Btn>
                    </div>
                  ))}
                  {pendWd.map(x => (
                    <div key={x.id} className="flex items-center gap-2.5 rounded-2xl bg-slate-50 dark:bg-slate-800/70 px-3.5 py-2.5">
                      <span className="flex-1 min-w-0 text-sm"><b><Hourglass size={14} className="inline -mt-0.5 mr-1 text-amber-500" aria-hidden />Cash Out pending</b> <span className="text-slate-500 dark:text-slate-400 text-xs block">{x.method} → {x.destination} · approve/reject it in Finance</span></span>
                      <b className="text-sm">{usdt(x.amount)}</b>
                    </div>
                  ))}
                  {(() => { const rem = (sw?.locked ?? 0) - stakes.reduce((a, st) => a + st.amount, 0) - pendWd.reduce((a, x) => a + x.amount, 0) - heldSum; return rem > 0 ? (
                    <div className="flex items-center gap-2.5 rounded-2xl bg-amber-50 dark:bg-amber-500/10 px-3.5 py-2.5">
                      <span className="flex-1 min-w-0 text-sm"><b><Lock size={14} className="inline -mt-0.5 mr-1 text-slate-500" aria-hidden />Other holds</b> <span className="text-slate-500 dark:text-slate-400 text-xs block">No stake, hold or cash-out record behind this part (platform / legacy hold) — Clear ALL below releases it.</span></span>
                      <b className="text-sm">{usdt(rem)}</b>
                    </div>) : null })()}
                  {stakes.length === 0 && pendWd.length === 0 && heldTxs.length === 0 && (sw?.locked ?? 0) === 0 && <p className="text-sm text-slate-500 dark:text-slate-400">Nothing locked for this customer.</p>}
                  {stakes.length === 0 && pendWd.length === 0 && heldTxs.length === 0 && (sw?.locked ?? 0) > 0 && <p className="text-sm text-slate-500 dark:text-slate-400">This locked amount has no stake, hold or cash-out record (legacy/other hold) — Clear all releases it.</p>}
                </div>
                {(sw?.locked ?? 0) > 0 && (
                  <Btn variant="danger" className="w-full mt-3" onClick={() => { if (!mClearArm) { setMClearArm(true); setTimeout(() => setMClearArm(false), 4000); return } adminClearLocked(u.id); setMClearArm(false); toast({ kind: 'success', title: 'All locked holdings cleared to Available' }) }}>{mClearArm ? 'Tap again to confirm — release ALL ' + usdt(sw?.locked ?? 0) + '?' : 'Clear ALL locked holdings'}</Btn>
                )}
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1.5">Clear-all closes every stake (no interest on a bulk clear — release stakes one by one above to pay interest), cancels pending cash outs, releases transaction holds, and moves the whole locked amount to Available. Audited + notified.</p>
              </div>
            </>)}
            {section === 'controls' && (<>
{/* Account controls */}
              <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 p-4 space-y-3.5">
                <p className="font-extrabold text-sm">Account controls</p>
                <div>
                  <p className="text-xs font-bold text-slate-500 dark:text-slate-400 mb-1.5">ACCOUNT LEVEL</p>
                  <select value={u.level} onChange={e => void confirmToast(setUserLevel(u.id, Number(e.target.value)) as unknown, { kind: 'success', title: u.name + ' → Level ' + e.target.value })} className="w-full min-h-11 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2.5 text-sm font-bold">
                    {[1, 2, 3, 4].map(n => <option key={n} value={n}>Level {n}</option>)}
                  </select>
                  {pendingReq && (
                    <div className="flex flex-wrap items-center gap-2 mt-2.5 rounded-2xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200/60 dark:border-amber-500/20 p-3">
                      <p className="flex-1 min-w-0 basis-full sm:basis-auto text-xs font-bold text-amber-700 dark:text-amber-300">Upgrade request pending: Level {pendingReq.fromLevel} → Level {pendingReq.toLevel}</p>
                      <Btn variant="success" className="min-h-11" busy={decision.busyKey === 'up-' + pendingReq.id} disabled={!!decision.busyKey} onClick={() => decision.ask('up-' + pendingReq.id, 'Approve upgrade?', 'Upgrade ' + u.name + ' from Level ' + pendingReq.fromLevel + ' to Level ' + pendingReq.toLevel + '?', 'Approve', false, () => decideUpgrade(pendingReq.id, true))}>Approve</Btn>
                      <Btn variant="outline" className="min-h-11 !text-rose-600 dark:!text-rose-400 !border-rose-300 dark:!border-rose-500/40" busy={decision.busyKey === 'upr-' + pendingReq.id} disabled={!!decision.busyKey} onClick={() => decision.ask('upr-' + pendingReq.id, 'Reject upgrade?', 'Reject the Level ' + pendingReq.toLevel + ' upgrade request from ' + u.name + '?', 'Reject', true, () => decideUpgrade(pendingReq.id, false))}>Reject</Btn>
                    </div>
                  )}
                </div>
                {u.role === 'user' && (
                  <div className="flex flex-wrap gap-2">
                    {u.status !== 'frozen' ? <Btn variant="outline" className="min-h-11 flex-1" busy={decision.busyKey === 'freeze-' + u.id} disabled={!!decision.busyKey} onClick={() => decision.ask('freeze-' + u.id, 'Freeze wallet?', 'Freeze ' + u.name + '\'s wallet? They will not be able to move money until you unfreeze it.', 'Freeze wallet', true, () => setUserStatus(u.id, 'frozen'))}>Freeze wallet</Btn> : <Btn variant="outline" className="min-h-11 flex-1" busy={decision.busyKey === 'unfreeze-' + u.id} disabled={!!decision.busyKey} onClick={() => decision.ask('unfreeze-' + u.id, 'Unfreeze wallet?', 'Unfreeze ' + u.name + '\'s wallet and restore normal access?', 'Unfreeze', false, () => setUserStatus(u.id, 'active'))}>Unfreeze wallet</Btn>}
                    {u.status !== 'suspended' ? <Btn variant="outline" className="min-h-11 flex-1 !text-rose-600 dark:!text-rose-400 !border-rose-300 dark:!border-rose-500/40" busy={decision.busyKey === 'suspend-' + u.id} disabled={!!decision.busyKey} onClick={() => decision.ask('suspend-' + u.id, 'Suspend account?', 'Suspend ' + u.name + ' (@' + u.username + ')? They will be locked out until you activate the account again.', 'Suspend', true, () => setUserStatus(u.id, 'suspended'))}>Suspend account</Btn> : <Btn variant="success" className="min-h-11 flex-1" busy={decision.busyKey === 'activate-' + u.id} disabled={!!decision.busyKey} onClick={() => decision.ask('activate-' + u.id, 'Activate account?', 'Reactivate ' + u.name + '\'s account?', 'Activate', false, () => setUserStatus(u.id, 'active'))}>Activate account</Btn>}
                  </div>
                )}
              </div>
              {/* Admin access (RBAC) — only the owner (full scope) can grant
                  or change admin roles; the server enforces the scopes. */}
              {myScope === 'full' && u.id !== user?.id && (
                <div className="rounded-3xl border border-amber-200/70 dark:border-amber-500/25 bg-amber-50/60 dark:bg-amber-500/5 p-4">
                  <p className="font-extrabold text-sm mb-1"><ShieldCheck size={16} className="inline -mt-0.5 mr-1.5 text-amber-500" aria-hidden />Admin access</p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mb-3">Scopes decide what a teammate can see and do — Finance approves money, Content manages news & broadcasts, Support handles KYC & chats. Full = owner access.</p>
                  {u.role !== 'admin' ? (
                    <Btn variant="outline" className="min-h-11" busy={decision.busyKey === 'mkadmin-' + u.id} disabled={!!decision.busyKey} onClick={() => decision.ask('mkadmin-' + u.id, 'Make admin?', 'Give ' + u.name + ' admin access (Support scope to start)? You can widen or remove it here anytime.', 'Make admin', false, () => { setAdminRole(u.id, 'admin'); toast({ kind: 'success', title: 'Admin access granted', body: u.name + ' is now an admin (Support scope to start — widen it here anytime).' }) })}>Make admin</Btn>
                  ) : (
                    <div className="space-y-3">
                      <div className="flex flex-wrap gap-2">
                        {(['full', 'finance', 'content', 'support'] as const).map(sc => (
                          <button key={sc} aria-pressed={(u.adminScope ?? 'full') === sc} onClick={() => setAdminScope(u.id, sc)} className={`px-3.5 min-h-11 rounded-full text-xs font-bold capitalize transition active:scale-95 ${(u.adminScope ?? 'full') === sc ? 'bg-violet-600 text-white shadow' : 'bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-500'}`}>{sc === 'full' ? 'Full (Owner)' : sc}</button>
                        ))}
                      </div>
                      <Btn variant="outline" className="min-h-11 !text-rose-600 dark:!text-rose-400 !border-rose-300 dark:!border-rose-500/40" busy={decision.busyKey === 'rmadmin-' + u.id} disabled={!!decision.busyKey} onClick={() => decision.ask('rmadmin-' + u.id, 'Remove admin access?', 'Remove admin access from ' + u.name + '? They become a regular user again immediately.', 'Remove access', true, () => { setAdminRole(u.id, 'user'); toast({ kind: 'info', title: 'Admin access removed', body: u.name + ' is a regular user again.' }) })}>Remove admin access</Btn>
                    </div>
                  )}
                </div>
              )}
              {u.role === 'admin' && myScope !== 'full' && (
                <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 p-4 text-sm flex justify-between"><span className="text-slate-500">Admin scope</span><span className="font-bold capitalize">{u.adminScope ?? 'full'}</span></div>
              )}
{/* Loan limit */}
              <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 p-4">
                <p className="font-extrabold text-sm mb-2">Loan limit</p>
                <p className="text-xs text-slate-500 dark:text-slate-400 mb-2">Level {u.level} default: <b>{usdt(lvlDef?.loanLimit ?? 0)}</b> · Current: <b>{u.loanLimitOverride ? usdt(u.loanLimitOverride) + ' (custom)' : 'level default'}</b></p>
                <div className="flex gap-2 items-end">
                  <div className="flex-1"><Input label="Personal loan limit (USDT)" type="number" value={mLoanLimit} onChange={e => setMLoanLimit(e.target.value)} /></div>
                  <Btn className="min-h-11" busy={loanLimitBusy} disabled={loanLimitBusy || !(Number(mLoanLimit) > 0)} title={!(Number(mLoanLimit) > 0) ? 'Enter a loan limit first' : undefined} onClick={async () => { if (loanLimitBusy) return; const a = Number(mLoanLimit); if (!a || a <= 0) return toast({ kind: 'error', title: 'Enter a loan limit' }); setLoanLimitBusy(true); const err = await (setUserLoanLimit(u.id, Math.round(a * db.settings.bdtPerUsd)) as unknown as Promise<string | null>).finally(() => setLoanLimitBusy(false)); if (err) return toast({ kind: 'error', title: err }); toast({ kind: 'success', title: 'Loan limit updated' }) }}>{loanLimitBusy ? <Loader2 size={16} className="animate-spin" /> : 'Save'}</Btn>
                </div>
                {u.loanLimitOverride ? <Btn variant="ghost" className="mt-1 min-h-11" busy={loanLimitBusy} disabled={loanLimitBusy} onClick={async () => { if (loanLimitBusy) return; setLoanLimitBusy(true); const err = await (setUserLoanLimit(u.id, null) as unknown as Promise<string | null>).finally(() => setLoanLimitBusy(false)); if (err) return toast({ kind: 'error', title: err }); setMLoanLimit(''); toast({ kind: 'success', title: 'Loan limit reset to level default' }) }}>Reset to level default</Btn> : null}
              </div>
              {/* Feature blocks + per-user limits — money controls, so
                  finance/full only (the server enforces the same). */}
              {canSeeMoney && (
                <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 p-4">
                  <p className="font-extrabold text-sm mb-1">Feature blocks</p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mb-3">Block individual services for this user only. Each switch saves immediately. Granularity limits: blocking Cash Out does <b>not</b> stop Send Money or Payment (block those separately); blocking Deposit does <b>not</b> stop money arriving from other users; staking is gated under the Trade &amp; Swap block (there is no separate staking switch); and admin approvals respect these blocks, so a blocked user's pending request cannot be approved into that service.</p>
                  {!extras ? <p className="text-sm text-slate-500 dark:text-slate-400">Loading…</p> : (
                    <div className="space-y-2">
                      {FEATURE_BLOCKS.map(f => (
                        <label key={f.key} className={'flex items-center justify-between gap-3 rounded-2xl p-3.5 font-semibold text-sm ' + (featBlocks[f.key] ? 'bg-rose-50 dark:bg-rose-500/10' : 'bg-slate-50 dark:bg-slate-800/70')}>
                          <span>{f.label} <span className={'block text-[11px] font-bold ' + (featBlocks[f.key] ? 'text-rose-500' : 'text-slate-500 dark:text-slate-400')}>{featBlocks[f.key] ? 'Blocked for this user' : 'Allowed'}</span></span>
                          <span className="flex items-center gap-2">
                            {blockBusy === f.key && <Loader2 size={15} className="animate-spin text-slate-500 dark:text-slate-400" />}
                            <input type="checkbox" checked={featBlocks[f.key]} disabled={!!blockBusy} onChange={() => void toggleFeatureBlock(f.key, f.label)} className="w-5 h-5 accent-rose-600 disabled:opacity-40" aria-label={'Block ' + f.label} />
                          </span>
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {canSeeMoney && (
                <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 p-4">
                  <p className="font-extrabold text-sm mb-2">Per-user limits</p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mb-3">
                    Daily outflow now: <b className="text-slate-600 dark:text-slate-200">{extras?.userLimits?.dailyOutflowUsdt != null ? fmtUSDT(extras.userLimits.dailyOutflowUsdt) + ' (custom)' : usdt(lvlDef?.dailyLimit ?? 0) + ' (Level ' + u.level + ' default)'}</b>
                    {' · '}Deposit max now: <b className="text-slate-600 dark:text-slate-200">{extras?.userLimits?.depositMaxUsdt != null ? fmtUSDT(extras.userLimits.depositMaxUsdt) + ' (custom)' : fmtUSDT(10000) + ' (default)'}</b>
                  </p>
                  <div className="grid sm:grid-cols-2 gap-3">
                    <Input label="Daily outflow limit (USDT)" type="number" placeholder={'Level default: ' + usdt(lvlDef?.dailyLimit ?? 0)} value={limOutflow} onChange={e => setLimOutflow(e.target.value)} />
                    <Input label="Deposit max (USDT)" type="number" placeholder={'Default: ' + fmtUSDT(10000)} value={limDeposit} onChange={e => setLimDeposit(e.target.value)} />
                  </div>
                  <div className="flex gap-2 mt-3">
                    <Btn className="flex-1 min-h-11" busy={limBusy} disabled={limBusy || !extras} title={!extras ? 'Loading user data…' : undefined} onClick={() => void saveUserLimits(false)}>{limBusy ? <Loader2 size={16} className="animate-spin" /> : 'Save limits'}</Btn>
                    <Btn variant="ghost" className="flex-1 min-h-11" disabled={limBusy || !extras} title={!extras ? 'Loading user data…' : undefined} onClick={() => void saveUserLimits(true)}>Reset to defaults</Btn>
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-2">Leave a field empty to use its default. Reset clears both custom limits.</p>
                </div>
              )}
            </>)}
            {section === 'pin' && (<>
{/* Transaction PIN recovery */}
              <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 p-4">
                <p className="font-extrabold text-sm mb-2">Transaction PIN</p>
                <p className="text-xs text-slate-500 dark:text-slate-400 mb-2">{pinLocked ? <><Lock size={13} className="inline -mt-0.5 mr-1" aria-hidden /><b className="text-rose-500">Locked until {fmtDateLocale(u.pinLockedUntil!, lang, true)}</b> — too many wrong attempts.</> : (u.pinFailCount ?? 0) > 0 ? <>Active · {u.pinFailCount} failed attempt{(u.pinFailCount ?? 0) === 1 ? '' : 's'} on record.</> : 'Active · no failed attempts.'}</p>
                <div className="flex gap-2 items-end">
                  <div className="flex-1"><Input label="New PIN (4 digits)" inputMode="numeric" maxLength={4} placeholder="••••" value={mNewPin} onChange={e => { setMNewPin(e.target.value.replace(/\D/g, '')); setMPinArm(false) }} /></div>
                  <Btn className="min-h-11" variant={mPinArm ? 'danger' : 'primary'} busy={mPinBusy} disabled={mNewPin.length !== 4 || mPinBusy} title={mNewPin.length !== 4 ? 'Enter a 4-digit PIN first' : undefined} onClick={async () => { if (!mPinArm) { setMPinArm(true); setTimeout(() => setMPinArm(false), 4000); return } setMPinBusy(true); try { const e = await adminResetPin(u.id, mNewPin); if (e) { toast({ kind: 'error', title: e }); return } setMNewPin(''); setMPinArm(false); toast({ kind: 'success', title: 'PIN reset for ' + u.name, body: 'The user was notified in-app and by email. Tell them the new PIN after verifying their identity.' }) } finally { setMPinBusy(false) } }}>{mPinBusy ? <Loader2 size={16} className="animate-spin" /> : mPinArm ? 'Confirm reset' : 'Reset PIN'}</Btn>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1.5">PIN recovery for users who forgot theirs — the PIN can never be changed inside the app. Setting a new PIN also clears the failed-attempt count and any lock. Audited + notified.</p>
              </div>
            </>)}
            {section === 'statement' && (<>
{/* Statement */}
              <div>
                <div className="flex items-center justify-between gap-2 mb-2">
                <p className="font-extrabold text-sm">Statement <span className="text-slate-500 dark:text-slate-400 font-semibold">— latest activity · tap a row for details, hold & cancel</span></p>
                <Btn variant="outline" className="shrink-0 min-h-11" onClick={() => { const rows = byDateDesc(db.txs.filter(t => t.userId === u.id)); if (!rows.length) return toast({ kind: 'error', title: 'Nothing to export yet' }); const csv = [['Date', 'Transaction ID', 'Title', 'Category', 'Amount (USDT)', 'Status'].map(csvCell).join(','), ...rows.map(t => [new Date(t.createdAt).toISOString(), t.id, t.title, t.category, Math.round(t.amount / db.settings.bdtPerUsd * 1e6) / 1e6, t.status].map(csvCell).join(','))].join('\n'); const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' })); a.download = 'statement-' + u.username + '.csv'; a.click(); URL.revokeObjectURL(a.href) }}><Download size={13} /> Export CSV</Btn>
              </div>
                {stmt.length === 0 ? <p className="text-sm text-slate-500 dark:text-slate-400">No transactions yet.</p> : (
                  <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
                    {stmt.slice(0, capN('stmt')).map(tx => { const dir = txDirection(tx.category, tx.amount); return (
                      <button key={tx.id} onClick={() => { navigate('/admin?tx=' + tx.id) }} title="Open transaction details" className="w-full flex items-center gap-2.5 px-3.5 py-2.5 text-left hover:bg-slate-50 dark:hover:bg-slate-800/50 transition">
                        <TxDirIcon dir={dir} />
                        <span className="flex-1 min-w-0"><span className="block font-bold text-[13px] truncate">{tx.title}</span><span className="block text-[11px] text-slate-500 dark:text-slate-400 truncate">{tx.id} · {fmtDateLocale(tx.createdAt, lang, true)}{tx.note ? ' · ' + tx.note : ''}</span></span>
                        <span className="text-right shrink-0"><span className={`block font-extrabold text-[13px] whitespace-nowrap ${txAmountCls(dir)}`}>{txSign(dir)}{usdt(Math.abs(tx.amount))}</span><Badge tone={statusTone(tx.status)}>{humanLabel(tr, 'st', tx.status)}</Badge></span>
                      </button>
                    ) })}
                  </div>
                )}
                {capMore('stmt', stmt.length)}
              </div>
            </>)}
            {section === 'money' && (() => {
              const deps = byDateDesc(db.deposits.filter(d => d.userId === u.id))
              const wds = byDateDesc(db.withdrawals.filter(d => d.userId === u.id))
              const lns = byDateDesc(db.loans.filter(d => d.userId === u.id))
              const empty = deps.length === 0 && wds.length === 0 && lns.length === 0
              return (
                <div className="space-y-5">
                  {empty && <p className="text-sm text-slate-500 dark:text-slate-400">No deposits, withdrawals or loans yet.</p>}
                  {deps.length > 0 && (<section>
                    <h3 className="font-extrabold mb-2 text-sm">Deposits</h3>
                    <div className="space-y-2">{deps.slice(0, capN('deps')).map(d => (
                      <div key={d.id} className="flex flex-wrap items-center gap-3 rounded-3xl border border-slate-200/80 dark:border-slate-800 p-4">
                        <div className="basis-full sm:basis-auto sm:flex-1 min-w-0"><p className="font-bold text-sm break-words">{usdt(d.amount)} · {d.method}</p><p className="text-xs text-slate-500 dark:text-slate-400 break-all">{d.id} · TrxID {d.trxId} · {fmtDateLocale(d.createdAt, lang, true)}</p></div>
                        <Badge tone={statusTone(d.status)}>{humanLabel(tr, 'st', d.status)}</Badge>
                        {d.status === 'pending' && <><Btn variant="success" className="min-h-11" busy={decision.busyKey === 'dep-' + d.id} disabled={!!decision.busyKey} onClick={() => decision.ask('dep-' + d.id, 'Approve deposit?', 'Approve ' + usdt(d.amount) + ' deposit from ' + u.name + ' via ' + d.method + '? The amount will be credited to their wallet.', 'Approve', false, () => decideDeposit(d.id, true))}>Approve</Btn><Btn variant="outline" className="min-h-11 !text-rose-600 dark:!text-rose-400 !border-rose-300 dark:!border-rose-500/40" busy={decision.busyKey === 'depr-' + d.id} disabled={!!decision.busyKey} onClick={() => decision.ask('depr-' + d.id, 'Reject deposit?', 'Reject ' + usdt(d.amount) + ' deposit from ' + u.name + ' via ' + d.method + '? Nothing will be credited.', 'Reject', true, () => decideDeposit(d.id, false))}>Reject</Btn></>}
                      </div>))}
                    </div>
                  {capMore('deps', deps.length)}
                  </section>)}
                  {wds.length > 0 && (<section>
                    <h3 className="font-extrabold mb-2 text-sm">Withdrawals / Cash Out</h3>
                    <div className="space-y-2">{wds.slice(0, capN('wds')).map(d => (
                      <div key={d.id} className="flex flex-wrap items-center gap-3 rounded-3xl border border-slate-200/80 dark:border-slate-800 p-4">
                        <div className="basis-full sm:basis-auto sm:flex-1 min-w-0"><p className="font-bold text-sm break-words">{usdt(d.amount)} · {d.method}</p><p className="text-xs text-slate-500 dark:text-slate-400 break-all">{d.id} → {d.destination} · fee {usdt(d.fee)} · {fmtDateLocale(d.createdAt, lang, true)}</p></div>
                        <Badge tone={statusTone(d.status)}>{humanLabel(tr, 'st', d.status)}</Badge>
                        {d.status === 'pending' && <><Btn variant="success" className="min-h-11" busy={decision.busyKey === 'wd-' + d.id} disabled={!!decision.busyKey} onClick={() => decision.ask('wd-' + d.id, 'Complete cash out?', 'Pay out ' + usdt(d.amount - d.fee) + ' (of ' + usdt(d.amount) + ') to ' + u.name + ' via ' + d.method + ' → ' + d.destination + '? Make sure the external payment is sent first.', 'Complete', false, () => decideWithdraw(d.id, true))}>Complete</Btn><Btn variant="outline" className="min-h-11 !text-rose-600 dark:!text-rose-400 !border-rose-300 dark:!border-rose-500/40" busy={decision.busyKey === 'wdr-' + d.id} disabled={!!decision.busyKey} onClick={() => decision.ask('wdr-' + d.id, 'Reject cash out?', 'Reject ' + usdt(d.amount) + ' cash out for ' + u.name + ' via ' + d.method + '? The locked amount returns to their balance.', 'Reject', true, () => decideWithdraw(d.id, false))}>Reject</Btn></>}
                      </div>))}
                    </div>
                  {capMore('wds', wds.length)}
                  </section>)}
                  {lns.length > 0 && (<section>
                    <h3 className="font-extrabold mb-2 text-sm">Loans</h3>
                    <div className="space-y-2">{lns.slice(0, capN('lns')).map(l => (
                      <div key={l.id} className="flex flex-wrap items-center gap-3 rounded-3xl border border-slate-200/80 dark:border-slate-800 p-4">
                        <div className="flex-1 min-w-0 basis-full sm:basis-auto"><p className="font-bold text-sm break-words">{usdt(l.amount)} · {l.months} months · {l.ratePct}%</p><p className="text-xs text-slate-500 dark:text-slate-400 break-all">{l.id} · EMI {usdt(l.emi)} · paid {usdt(l.paid)} of {usdt(l.totalPayable)} · {fmtDateLocale(l.createdAt, lang, true)}</p></div>
                        <Badge tone={statusTone(l.status)}>{humanLabel(tr, 'st', l.status)}</Badge>
                        {l.status === 'pending' && <><Btn variant="success" className="min-h-11" busy={decision.busyKey === 'loan-' + l.id} disabled={!!decision.busyKey} onClick={() => decision.ask('loan-' + l.id, 'Approve & disburse loan?', 'Disburse ' + usdt(l.amount) + ' to ' + u.name + ' over ' + l.months + ' months (EMI ' + usdt(l.emi) + ')?', 'Approve & disburse', false, () => decideLoan(l.id, true))}>Approve & disburse</Btn><Btn variant="outline" className="min-h-11 !text-rose-600 dark:!text-rose-400 !border-rose-300 dark:!border-rose-500/40" busy={decision.busyKey === 'loanr-' + l.id} disabled={!!decision.busyKey} onClick={() => decision.ask('loanr-' + l.id, 'Reject loan?', 'Reject the ' + usdt(l.amount) + ' loan application from ' + u.name + '?', 'Reject', true, () => decideLoan(l.id, false))}>Reject</Btn></>}
                      </div>))}
                    </div>
                  {capMore('lns', lns.length)}
                  </section>)}
                </div>
              )
            })()}
            {section === 'coin' && (<>
              {/* Coin (earn points) — D1 truth via user-extras */}
              {canSeeMoney && (
                <div className="rounded-3xl border border-amber-300/60 dark:border-amber-500/25 bg-amber-50/60 dark:bg-amber-500/5 p-4">
                  <div className="flex items-start justify-between gap-3 flex-wrap">
                    <div>
                      <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">🪙 Coin balance</p>
                      <p className="font-extrabold text-2xl tabular-nums mt-1">{extras?.earn ? Math.round(extras.earn.balance).toLocaleString('en-US') + ' pts' : '…'}</p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 font-semibold tabular-nums">{extras?.earn ? '≈ ' + (extras.earn.balance / (extras.earn.pointsPerUsd ?? 1000)).toFixed(2) + ' USDT · earned ' + Math.round(extras.earn.totalEarned).toLocaleString('en-US') + ' pts · converted ' + Math.round(extras.earn.totalConverted).toLocaleString('en-US') + ' pts' : 'Loading coin balance…'}</p>
                    </div>
                    <Btn variant="outline" className="min-h-11" onClick={() => loadExtras()}>Refresh</Btn>
                  </div>
                  {(extras?.earn?.recentLedger?.length ?? 0) > 0 && (
                    <div className="mt-3 space-y-1.5">
                      <p className="text-[11px] font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400">Recent coin activity</p>
                      {extras.earn.recentLedger.slice(0, 10).map((r: any, i: number) => (
                        <p key={i} className="flex justify-between gap-3 text-sm"><span className="truncate">{r.reason}</span><span className={`font-extrabold tabular-nums shrink-0 ${r.deltaPts >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'}`}>{r.deltaPts >= 0 ? '+' : ''}{Math.round(r.deltaPts).toLocaleString('en-US')} pts</span></p>
                      ))}
                    </div>
                  )}
                  <div className="grid sm:grid-cols-2 gap-3 mt-3">
                    <Input label="Adjust coin (+ add / − remove pts)" type="number" value={coinAdjPts} onChange={e => setCoinAdjPts(e.target.value)} />
                    <Input label="Reason (required, audited)" value={coinAdjReason} onChange={e => setCoinAdjReason(e.target.value)} placeholder="e.g. Goodwill for a failed claim" />
                  </div>
                  <Btn className="w-full min-h-11 mt-3" busy={coinAdjBusy} disabled={coinAdjBusy} onClick={async () => {
                    const deltaPts = Math.round(Number(coinAdjPts))
                    if (!deltaPts || !coinAdjReason.trim()) return toast({ kind: 'error', title: 'Enter points and a reason' })
                    setCoinAdjBusy(true)
                    try {
                      await apiPost('/v1/admin/earn/adjust', { userId: suidOf(u), deltaPts, reason: coinAdjReason.trim(), idempotencyKey: 'adm-earn-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10) })
                      toast({ kind: 'success', title: 'Coin adjusted', body: (deltaPts > 0 ? '+' : '') + deltaPts.toLocaleString('en-US') + ' pts' })
                      setCoinAdjPts(''); setCoinAdjReason(''); loadExtras()
                    } catch (e: any) { toast({ kind: 'error', title: e.message }) } finally { setCoinAdjBusy(false) }
                  }}>Apply coin adjustment</Btn>
                </div>
              )}
            </>)}
            {section === 'tickets' && (
              <div className="space-y-2">
                {byDateDesc(db.tickets.filter(t => t.userId === u.id)).length === 0 ? <p className="text-sm text-slate-500 dark:text-slate-400">No support chats yet.</p> : byDateDesc(db.tickets.filter(t => t.userId === u.id)).slice(0, capN('utickets')).map(t => (
                  <button key={t.id} onClick={() => navigate('/admin/support/' + t.id)} className="w-full flex items-center gap-3 rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 text-left hover:border-violet-300 transition">
                    <span className="flex-1 min-w-0"><span className="block font-bold text-sm truncate">{t.subject}</span><span className="block text-xs text-slate-500 dark:text-slate-400 mt-0.5">{t.id} · {fmtDateLocale(t.updatedAt ?? t.createdAt, lang, true)}</span></span>
                    {t.rating ? <span>{t.rating === 'up' ? <ThumbsUp size={14} className="inline text-emerald-500" aria-label="Rated helpful" /> : t.rating === 'down' ? <ThumbsDown size={14} className="inline text-rose-500" aria-label="Rated not helpful" /> : t.rating}</span> : null}
                    <Badge tone={statusTone(t.status)}>{humanLabel(tr, 'st', t.status)}</Badge>
                  </button>
                ))}
              </div>
            )}
              {capMore('utickets', db.tickets.filter(t => t.userId === u.id).length)}
            {section === 'sessions' && (
              <div className="space-y-2">
                {!extras ? <p className="text-sm text-slate-500 dark:text-slate-400">Loading sessions…</p> : extras.sessions.length === 0 ? <p className="text-sm text-slate-500 dark:text-slate-400">No sessions recorded for this user.</p> : extras.sessions.slice(0, capN('usessions')).map((x: any) => (
                  <div key={x.id} className="flex items-center gap-3 rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
                    <Smartphone size={18} className="text-slate-500 dark:text-slate-400 shrink-0" />
                    <span className="flex-1 min-w-0 text-sm"><b className="block truncate">{x.device || 'Unknown device'}</b><span className="text-xs text-slate-500 dark:text-slate-400 block truncate">{x.ip || 'IP not recorded'} · signed in {fmtDateLocale(x.createdAt, lang, true)}{x.lastSeenAt ? ' · last seen ' + fmtDateLocale(x.lastSeenAt, lang, true) : ''}</span></span>
                    {x.revoked ? <Badge tone="red">revoked</Badge> : <Btn variant="danger" className="min-h-11" onClick={async () => { try { await apiPost('/v1/admin/sessions/revoke', { sessionId: x.id }); loadExtras(); toast({ kind: 'success', title: 'Session revoked' }) } catch (e: any) { toast({ kind: 'error', title: e.message || 'Could not revoke the session' }) } }}>Revoke</Btn>}
                  </div>
                ))}
                {canSeeMoney && (() => { const activeCount = extras ? extras.sessions.filter((x: any) => !x.revoked).length : 0; return (
                  <Btn variant="danger" className="w-full min-h-11" busy={revokeBusy} disabled={!extras || activeCount === 0 || revokeBusy} title={!extras ? 'Loading sessions…' : activeCount === 0 ? 'No active sessions to revoke' : undefined} onClick={async () => { if (!revokeArm) { setRevokeArm(true); setTimeout(() => setRevokeArm(false), 4000); return } setRevokeBusy(true); try { const r = await apiPost('/v1/admin/sessions/revoke-all', { userId: suidOf(u) }); const n = typeof r?.revoked === 'number' ? r.revoked : activeCount; toast({ kind: 'success', title: 'Force logout done', body: n + ' session' + (n === 1 ? '' : 's') + ' revoked — ' + u.name + ' must sign in again on every device, and push notifications stay stopped until they do.' }); loadExtras() } catch (e: any) { toast({ kind: 'error', title: e.message || 'Force logout failed' }) } finally { setRevokeBusy(false); setRevokeArm(false) } }}>{revokeBusy ? <Loader2 size={16} className="animate-spin" /> : revokeArm ? 'Tap again to confirm — sign out ' + activeCount + ' session' + (activeCount === 1 ? '' : 's') + '?' : 'Force logout all devices' + (extras ? ' (' + activeCount + ' active)' : '')}</Btn>
                ) })()}
                <p className="text-[11px] text-slate-500 dark:text-slate-400">Revoking a session signs that device out on its next request; the user must sign in again, and push notifications to that device stop until they do. Force logout revokes every session at once.</p>
              </div>
            )}
              {capMore('usessions', extras?.sessions.length ?? 0)}
            {section === 'risk' && (() => {
              const openTickets = db.tickets.filter(t => t.userId === u.id && t.status !== 'resolved').length
              const distinctIps = extras ? new Set(extras.sessions.map((x: any) => x.ip).filter(Boolean)).size : 0
              const ageDays = Math.max(0, Math.floor((Date.now() - new Date(u.createdAt).getTime()) / 86400000))
              const rows: [string, string, boolean][] = [
                ['Transaction PIN', pinLocked ? 'Locked — too many wrong attempts' : (u.pinFailCount ?? 0) > 0 ? (u.pinFailCount + ' failed attempt' + ((u.pinFailCount ?? 0) === 1 ? '' : 's')) : 'No failed attempts', pinLocked || (u.pinFailCount ?? 0) >= 3],
                ['Sessions', extras ? extras.sessions.filter((x: any) => !x.revoked).length + ' active · ' + distinctIps + ' different IP' + (distinctIps === 1 ? '' : 's') : 'Loading…', false],
                ['Accounts sharing an IP', extras ? (extras.sameIpUsers.length ? extras.sameIpUsers.map((x: any) => (x.name || '@' + x.username)).join(', ') : 'None') : 'Loading…', !!extras && extras.sameIpUsers.length > 0],
                ['Accounts sharing a device', extras ? ((extras.sameDeviceUsers ?? []).length ? (extras.sameDeviceUsers ?? []).map((x: any) => (x.name || '@' + x.username) + (x.device ? ' (' + x.device + ')' : '')).join(', ') : 'None') : 'Loading…', !!extras && (extras.sameDeviceUsers ?? []).length > 0],
                ['Verification codes sent (7 days)', extras ? String(extras.otpCount7d) : 'Loading…', !!extras && extras.otpCount7d > 10],
                ['Transactions on hold', String(heldTxs.length), heldTxs.length > 0],
                ['Open support chats', String(openTickets), false],
                ['Account age', ageDays + ' day' + (ageDays === 1 ? '' : 's'), false],
              ]
              return (
                <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-2.5 text-sm">
                  {rows.map(([label, value, warn]) => (
                    <div key={label} className="flex justify-between gap-3"><span className="text-slate-500 shrink-0">{label}</span><span className={'font-bold text-right break-all min-w-0 ' + (warn ? 'text-amber-600 dark:text-amber-400' : '')}>{warn ? '' : ''}{value}</span></div>
                  ))}
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 pt-1">Signals only — a shared IP can be a family or office network, and holds may be yours. Judge before acting.</p>
                </div>
              )
            })()}
            {section === 'emails' && (
              <div className="space-y-2">
                {!extras ? <p className="text-sm text-slate-500 dark:text-slate-400">Loading emails…</p> : extras.emails.length === 0 ? <p className="text-sm text-slate-500 dark:text-slate-400">No emails have been sent to this user yet.</p> : extras.emails.slice(0, capN('uemails')).map((e: any) => (
                  <div key={e.id} className="rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 text-sm">
                    <div className="flex items-center gap-2"><b className="flex-1 min-w-0 truncate">{e.subject}</b><Badge tone={e.status === 'sent' ? 'green' : 'red'}>{humanLabel(tr, 'st', e.status)}</Badge></div>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 capitalize">{e.kind} · {fmtDateLocale(e.createdAt, lang, true)}</p>
                  </div>
                ))}
              </div>
            )}
              {capMore('uemails', extras?.emails.length ?? 0)}
            {section === 'message' && (
              <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
                <p className="font-extrabold text-sm">Send a direct message</p>
                <Input label="Title" value={msgTitle} onChange={e => setMsgTitle(e.target.value)} />
                <div>
                  <p className="text-xs font-bold text-slate-500 dark:text-slate-400 mb-1.5">MESSAGE</p>
                  <textarea value={msgBody} onChange={e => setMsgBody(e.target.value)} rows={4} placeholder="Write the message…" className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2.5 text-base font-semibold outline-none focus:ring-2 focus:ring-violet-500" />
                </div>
                <label className="flex items-center gap-2 text-sm font-semibold cursor-pointer"><input type="checkbox" checked={msgEmail} onChange={e => setMsgEmail(e.target.checked)} className="accent-violet-600 w-4 h-4" /> Also send by email</label>
                <Btn className="w-full min-h-11" busy={msgBusy} disabled={msgBusy || !msgTitle.trim() || !msgBody.trim()} title={!msgTitle.trim() || !msgBody.trim() ? 'Write a title and a message first' : undefined} onClick={async () => { setMsgBusy(true); try { await apiPost('/v1/admin/user-message', { userId: suidOf(u), title: msgTitle.trim(), body: msgBody.trim(), email: msgEmail }); setMsgTitle(''); setMsgBody(''); toast({ kind: 'success', title: 'Message sent to ' + u.name }) } catch (e: any) { toast({ kind: 'error', title: e.message || 'Sending failed' }) } setMsgBusy(false) }}>{msgBusy ? <Loader2 size={16} className="animate-spin" /> : <><Send size={15} /> Send message</>}</Btn>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">Delivered as an in-app notification{msgEmail ? ' and by email' : ''}. The send is written to the audit log.</p>
              </div>
            )}
            {section === 'notes' && (
              <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
                <p className="font-extrabold text-sm flex items-center gap-2"><Tag size={15} className="text-violet-500" /> Admin notes & tags <span className="text-slate-500 dark:text-slate-400 font-semibold">— only admins see these</span></p>
                {tagsSel.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {tagsSel.map(tg => (
                      <span key={tg} className="inline-flex items-center gap-1 pl-3 pr-1.5 py-1 rounded-full bg-violet-600 text-white text-xs font-extrabold">{tg}<button onClick={() => setTagsSel(prev => prev.filter(x => x !== tg))} aria-label={'Remove tag ' + tg} className="p-0.5 rounded-full hover:bg-white/25 transition"><X size={12} /></button></span>
                    ))}
                    <span className="text-[11px] text-slate-500 dark:text-slate-400 font-bold self-center">{tagsSel.length}/8 tags</span>
                  </div>
                )}
                <div className="flex flex-wrap gap-1.5">
                  {['VIP', 'Watch', 'Fraud risk', 'Priority support', 'New user'].map(tg => (
                    <button key={tg} aria-pressed={tagsSel.includes(tg)} onClick={() => { if (tagsSel.includes(tg)) setTagsSel(prev => prev.filter(x => x !== tg)); else if (tagsSel.length >= 8) toast({ kind: 'error', title: 'At most 8 tags per user' }); else setTagsSel(prev => [...prev, tg]) }} className={'px-3.5 min-h-11 rounded-full text-xs font-extrabold transition ' + (tagsSel.includes(tg) ? 'bg-violet-600 text-white shadow' : 'bg-slate-100 dark:bg-slate-800 text-slate-500')}>{tg}</button>
                  ))}
                </div>
                <div className="flex gap-2 items-end">
                  <div className="flex-1"><Input label="Custom tag" placeholder="e.g. Chargeback 2026" maxLength={30} value={customTag} onChange={e => setCustomTag(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addCustomTag() } }} /></div>
                  <Btn variant="outline" className="min-h-11" disabled={!customTag.trim()} title={!customTag.trim() ? 'Type a tag first' : undefined} onClick={addCustomTag}>Add</Btn>
                </div>
                <textarea value={notesText} onChange={e => setNotesText(e.target.value)} rows={5} placeholder="Private notes about this customer…" className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2.5 text-base font-semibold outline-none focus:ring-2 focus:ring-violet-500" />
                <Btn className="w-full min-h-11" busy={notesBusy} disabled={notesBusy || !extras} title={!extras ? 'Loading user data…' : undefined} onClick={async () => { setNotesBusy(true); try { await apiPost('/v1/admin/user-notes', { userId: suidOf(u), notes: notesText, tags: tagsSel }); toast({ kind: 'success', title: 'Notes saved' }) } catch (e: any) { toast({ kind: 'error', title: e.message || 'Saving failed' }) } setNotesBusy(false) }}>{notesBusy ? <Loader2 size={16} className="animate-spin" /> : 'Save notes & tags'}</Btn>
              </div>
            )}
            {section === 'referrals' && (
              <div className="space-y-2">
                <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 text-sm space-y-2">
                  <div className="flex justify-between gap-3"><span className="text-slate-500 shrink-0">Referral code</span><b className="break-all text-right min-w-0">{u.referralCode}</b></div>
                  <div className="flex justify-between gap-3"><span className="text-slate-500">Referred by</span>{extras?.referredBy ? <button className="font-bold text-violet-600" onClick={() => navigate('/admin/users/' + extras.referredBy.id)}>{extras.referredBy.name || '@' + extras.referredBy.username}</button> : <b>—</b>}</div>
                  <div className="flex justify-between gap-3"><span className="text-slate-500">People referred</span><b>{extras ? extras.referrals.length : '…'}</b></div>
                  <div className="flex justify-between gap-3"><span className="text-slate-500">Referral commission</span><b>{extras ? usdt(extras.referralCommissionBdt ?? 0) : '…'}</b></div>
                  <div className="flex justify-between gap-3"><span className="text-slate-500">Referral bonuses</span><b>{extras ? usdt(extras.referralBonusBdt ?? 0) : '…'}</b></div>
                  <div className="flex justify-between gap-3"><span className="text-slate-500">Total referral earnings</span><b>{extras ? usdt(extras.referralEarningsBdt) : '…'}</b></div>
                </div>
                {extras?.referrals.slice(0, capN('urefs')).map((r: any) => (
                  <button key={r.id} onClick={() => navigate('/admin/users/' + r.id)} className="w-full flex items-center gap-3 rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 text-left hover:border-violet-300 transition">
                    <span className="flex-1 min-w-0"><span className="block font-bold text-sm truncate">{r.name || '@' + r.username}</span><span className="block text-xs text-slate-500 dark:text-slate-400 mt-0.5 truncate">@{r.username} · joined {fmtDateLocale(r.createdAt, lang, true)}</span></span>
                    <span className="flex shrink-0 gap-1.5">
                      <Badge tone="violet">Level {r.level ?? '—'}</Badge>
                      <Badge tone={r.kyc === 'verified' ? 'green' : r.kyc === 'pending' ? 'amber' : 'slate'}>{r.kyc === 'verified' ? 'KYC verified' : r.kyc === 'pending' ? 'KYC pending' : 'No KYC'}</Badge>
                    </span>
                  </button>
                ))}
              </div>
            )}
              {capMore('urefs', extras?.referrals.length ?? 0)}
            {section === 'activity' && (
              <div className="space-y-2">
                {!extras ? <p className="text-sm text-slate-500 dark:text-slate-400">Loading activity…</p> : extras.audit.length === 0 ? <p className="text-sm text-slate-500 dark:text-slate-400">No recorded activity for this user yet.</p> : extras.audit.slice(0, capN('uaudit')).map((a: any) => (
                  <div key={a.id} className="rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 text-sm">
                    <div className="flex items-center gap-2"><b className="flex-1 min-w-0 truncate">{a.action}</b><span className="text-xs text-slate-500 dark:text-slate-400 shrink-0">{fmtDateLocale(a.createdAt, lang, true)}</span></div>
                    {a.detail ? <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 break-words">{a.detail}</p> : null}
                  </div>
                ))}
              </div>
            )}
              {capMore('uaudit', extras?.audit.length ?? 0)}
            {section === 'viewas' && (
              <div className="space-y-4">
                <div className="rounded-3xl border border-violet-200/70 dark:border-violet-500/25 bg-violet-50/70 dark:bg-violet-500/10 p-4">
                  <p className="font-extrabold text-sm flex items-center gap-2"><Eye size={16} className="text-violet-500" /> Viewing as {u.name} (read-only)</p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">This is what the customer's account looks like right now. Nothing here can be changed — use the other sections for actions.</p>
                </div>
                {viewLoading && !viewData ? (
                  <div className="flex items-center gap-2.5 text-sm text-slate-500 dark:text-slate-400"><Loader2 size={16} className="animate-spin" /> Loading {u.name}'s account view…</div>
                ) : viewError && !viewData ? (
                  <div className="rounded-3xl border border-rose-200/70 dark:border-rose-500/25 bg-rose-50/60 dark:bg-rose-500/5 p-4">
                    <p className="font-bold text-sm text-rose-600">Could not load the user view</p>
                    <p className="text-xs text-slate-500 mt-1">{viewError}</p>
                    <Btn variant="outline" className="mt-3 min-h-11" onClick={loadViewAs}>Try again</Btn>
                  </div>
                ) : viewData && (() => {
                  const v = viewData
                  const vHoldings = Object.entries(v.wallet?.holdings ?? {}).filter(([, a]: any) => Number(a) > 0)
                  return (<>
                    <div className="grid grid-cols-2 gap-2.5">
                      <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-3.5">
                        <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400 flex items-center gap-1.5"><Wallet size={13} /> Available balance</p>
                        <p className="font-extrabold mt-1 tabular-nums whitespace-nowrap text-[clamp(0.95rem,4vw,1.125rem)]">{usdt(v.wallet?.availableBdt ?? 0)}</p>
                      </div>
                      <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-3.5">
                        <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400 flex items-center gap-1.5"><Lock size={13} /> Locked balance</p>
                        <p className="font-extrabold mt-1 tabular-nums whitespace-nowrap text-[clamp(0.95rem,4vw,1.125rem)]">{usdt(v.wallet?.lockedBdt ?? 0)}</p>
                      </div>
                    </div>
                    <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 text-sm space-y-2">
                      <div className="flex justify-between gap-3"><span className="text-slate-500 shrink-0">Account</span><b className="text-right break-all min-w-0">{v.user?.name} · @{v.user?.username}</b></div>
                      <div className="flex justify-between gap-3"><span className="text-slate-500 shrink-0">Email</span><b className="break-all text-right min-w-0">{v.user?.email}</b></div>
                      <div className="flex justify-between gap-3"><span className="text-slate-500">Level</span><b>Level {v.user?.level ?? '—'}</b></div>
                      <div className="flex justify-between gap-3 items-center"><span className="text-slate-500">KYC status</span><Badge tone={v.user?.kyc === 'verified' ? 'green' : v.user?.kyc === 'pending' ? 'amber' : 'slate'}>{v.user?.kyc === 'verified' ? 'Verified' : v.user?.kyc === 'pending' ? '⏳ Pending' : 'Unverified'}</Badge></div>
                      <div className="flex justify-between gap-3 items-center"><span className="text-slate-500">Account status</span><Badge tone={v.user?.status === 'active' ? 'green' : 'red'}>{v.user?.status ?? '—'}</Badge></div>
                      <div className="flex justify-between gap-3"><span className="text-slate-500 shrink-0">Referral code</span><b className="break-all text-right min-w-0">{v.user?.referralCode ?? '—'}</b></div>
                      <div className="flex justify-between gap-3"><span className="text-slate-500">Joined</span><b>{v.user?.createdAt ? fmtDateLocale(v.user.createdAt, lang, true) : '—'}</b></div>
                    </div>
                    <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
                      <p className="font-extrabold text-sm mb-2">Crypto holdings</p>
                      {vHoldings.length === 0 ? <p className="text-sm text-slate-500 dark:text-slate-400">No crypto held.</p> : (
                        <div className="space-y-1.5">{vHoldings.map(([sym, a]: any) => (
                          <div key={sym} className="flex justify-between gap-3 text-sm"><span className="font-bold">{sym}</span><b className="tabular-nums">{fmtCrypto(Number(a), sym)}</b></div>
                        ))}</div>
                      )}
                    </div>
                    <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
                      <p className="font-extrabold text-sm mb-2">Stakes</p>
                      {(v.stakes ?? []).length === 0 ? <p className="text-sm text-slate-500 dark:text-slate-400">No stakes.</p> : (
                        <div className="space-y-2">{(v.stakes ?? []).map((st: any) => (
                          <div key={st.id} className="flex items-center gap-3 text-sm">
                            <span className="flex-1 min-w-0"><b className="block">{usdt(st.amountBdt ?? 0)}</b><span className="text-xs text-slate-500 dark:text-slate-400 block">{st.apy}% APY · {st.termDays === 0 ? 'Flexible' : st.termDays + ' days'} · since {st.startAt ? fmtDateLocale(st.startAt, lang, true) : '—'}</span></span>
                            <Badge tone={statusTone(st.status)}>{humanLabel(tr, 'st', st.status)}</Badge>
                          </div>
                        ))}</div>
                      )}
                    </div>
                    <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
                      <p className="font-extrabold text-sm mb-2">Loans</p>
                      {(v.loans ?? []).length === 0 ? <p className="text-sm text-slate-500 dark:text-slate-400">No loans.</p> : (
                        <div className="space-y-2">{(v.loans ?? []).map((l: any) => (
                          <div key={l.id} className="flex items-center gap-3 text-sm">
                            <span className="flex-1 min-w-0"><b className="block">{usdt(l.principalBdt ?? 0)}</b><span className="text-xs text-slate-500 dark:text-slate-400 block">Paid {usdt(l.paidBdt ?? 0)} · {l.months} months · {l.createdAt ? fmtDateLocale(l.createdAt, lang, true) : '—'}</span></span>
                            <Badge tone={statusTone(l.status)}>{humanLabel(tr, 'st', l.status)}</Badge>
                          </div>
                        ))}</div>
                      )}
                    </div>
                    <div className="rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
                      <p className="font-extrabold text-sm mb-2">Recent transactions</p>
                      {(v.txs ?? []).length === 0 ? <p className="text-sm text-slate-500 dark:text-slate-400">No transactions yet.</p> : (
                        <div className="divide-y divide-slate-100 dark:divide-slate-800">{(v.txs ?? []).map((t: any) => { const dir = txDirection(t.category, t.amountBdt ?? 0); return (
                          <div key={t.id} className="flex items-center gap-2.5 py-2.5">
                            <TxDirIcon dir={dir} />
                            <span className="flex-1 min-w-0"><span className="block font-bold text-[13px] truncate">{t.title}</span><span className="block text-[11px] text-slate-500 dark:text-slate-400 truncate">{t.createdAt ? fmtDateLocale(t.createdAt, lang, true) : ''}{(t.feeBdt ?? 0) > 0 ? ' · fee ' + usdt(t.feeBdt) : ''}</span></span>
                            <span className="text-right shrink-0"><span className={`block font-extrabold text-[13px] ${txAmountCls(dir)}`}>{txSign(dir)}{usdt(Math.abs(t.amountBdt ?? 0))}</span><Badge tone={statusTone(t.status)}>{humanLabel(tr, 'st', t.status)}</Badge></span>
                          </div>
                        ) })}</div>
                      )}
                    </div>
                  </>)
                })()}
              </div>
            )}
            {section === 'control' && (
              <div className="rounded-3xl border border-red-200 dark:border-red-500/30 bg-red-50/60 dark:bg-red-500/5 p-5">
                <p className="font-extrabold text-red-600 flex items-center gap-2"><Trash2 size={17} /> Permanently remove this user</p>
                <p className="text-[11px] font-extrabold uppercase tracking-wider text-red-500 mt-1">Super admin only</p>
                <p className="text-sm text-slate-500 mt-2 leading-relaxed">This permanently deletes the account everywhere: the login (Firebase Auth), profile, wallet and balances, all transactions, deposits and withdrawals, loans and stakes, KYC documents, support chats, referrals, sessions and logs. <b>This cannot be undone.</b></p>
                {u.role === 'admin' ? <p className="text-sm font-bold text-red-600 mt-3">Admin accounts cannot be deleted.</p>
                : u.id === user.id ? <p className="text-sm font-bold text-red-600 mt-3">You cannot delete your own account.</p>
                : myScope !== 'full' ? <p className="text-sm font-bold text-red-600 mt-3">Only the super admin can permanently remove users.</p>
                : (<>
                  <p className="text-sm font-bold mt-4">Type the username <span className="font-mono">{u.username}</span> to confirm:</p>
                  <input value={delText} onChange={e => setDelText(e.target.value)} placeholder={u.username} aria-label="Type the username to confirm deletion" autoComplete="off" autoCapitalize="none" className="mt-2 w-full rounded-2xl border border-red-200 dark:border-red-500/30 bg-white dark:bg-slate-900 px-4 py-3 text-base font-bold min-h-11 outline-none focus:ring-2 ring-red-400" />
                  <Btn variant="danger" className="w-full mt-3 min-h-11" busy={delBusy} disabled={delBusy || delText.trim() !== u.username} title={delText.trim() !== u.username ? 'Type the username exactly to enable deletion' : undefined} onClick={async () => { setDelBusy(true); try { const err = await adminDeleteUser(u); if (err) throw new Error(err); toast({ kind: 'success', title: 'User deleted', body: u.name + ' (' + u.username + ') and all their data were removed.' }); navigate('/admin?tab=users') } catch (e: any) { toast({ kind: 'error', title: e.message || 'Delete failed' }); setDelBusy(false) } }}>{delBusy ? <Loader2 size={16} className="animate-spin" /> : <><Trash2 size={15} /> Delete user permanently</>}</Btn>
                </>)}
              </div>
            )}

          </div>
        </div>
      </main>
    </div>
  )
}
