import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { Award, CheckCircle2, ChevronLeft, ChevronRight, Check, Copy, Download, Landmark, Loader2, Share2, ShieldAlert, Smartphone, Upload, XCircle, Zap } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { useApp } from '../lib/store'
import { Avatar, Badge, Btn, Card, CheckLine, CopyBtn, Empty, FeatureOff, Input, Modal, PinBoxes, Select, StepBar, StepUpField, WizardNav, statusTone , MaxBtn } from '../components/ui'
import { byNewest, fileToScaledDataUrl, fmtDateTime, fmtUSDT, isRasterImage, RASTER_IMAGE_ACCEPT } from '../lib/utils'
import { apiGet, floorFee } from '../lib/api'
import { usePushedHistory, useStepParam } from '../lib/stepNav'
import type { PayMethod } from '../lib/types'

import { depositMethods, CRYPTO_NETWORK_LABELS, payMethodTitle, payMethodValue } from '../lib/localPayments'

function PageHead({ title, sub }: { title: string; sub: string }) {
  return <div className="mb-5 anim-fade-up"><h1 className="text-2xl font-extrabold text-slate-900 dark:text-white">{title}</h1><p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">{sub}</p></div>
}
function SuccessModal({ open, onClose, title, rows }: any) {
  const { t } = useApp()
  return (
    <Modal open={open} onClose={onClose} title={title}>
      <div className="text-center py-2"><CheckCircle2 size={56} className="mx-auto text-emerald-600 dark:text-emerald-400" /></div>
      <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-2">
        {(rows ?? []).map(([k, v]: any) => <div key={k} className="flex justify-between gap-3 text-sm tabular-nums"><span className="text-slate-500 dark:text-slate-400">{k}</span><span className="font-bold text-right break-words min-w-0">{v}</span></div>)}
      </div>
      <Btn className="w-full mt-4" onClick={onClose}>{t('done')}</Btn>
    </Modal>
  )
}

/** Result modal for submit outcomes — success (green check) or failure (red cross,
 * stays until dismissed so the user always knows whether it worked). */
function ResultModal({ open, onClose, kind, title, body, rows }: any) {
  const { t } = useApp()
  return (
    <Modal open={open} onClose={onClose} title={kind === 'error' ? 'Something went wrong' : title}>
      <div className="text-center py-2">{kind === 'error' ? <XCircle size={56} className="mx-auto text-rose-600 dark:text-rose-400" /> : <CheckCircle2 size={56} className="mx-auto text-emerald-600 dark:text-emerald-400" />}</div>
      {kind === 'error' && <p className="text-center font-extrabold text-lg -mt-1">{title}</p>}
      {body && <p className="text-center text-sm text-slate-500 dark:text-slate-400 mt-1.5 leading-relaxed">{body}</p>}
      {(rows ?? []).length > 0 && (
        <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-2 mt-3">
          {(rows ?? []).map(([k, v]: any) => <div key={k} className="flex justify-between gap-3 text-sm tabular-nums"><span className="text-slate-500 dark:text-slate-400">{k}</span><span className="font-bold text-right break-words min-w-0">{v}</span></div>)}
        </div>
      )}
      <Btn className="w-full mt-4" variant={kind === 'error' ? 'danger' : 'primary'} onClick={onClose}>{kind === 'error' ? 'Try again' : t('done')}</Btn>
    </Modal>
  )
}

const COIN_GLYPH: Record<string, string> = { USDT: '₮', USDC: '$', BTC: '₿', ETH: 'Ξ', BNB: '◆', SOL: '◎', TRX: '▲', LTC: 'Ł', DOGE: 'Ð', XRP: '✕', TON: '✈' }
const COIN_BG: Record<string, string> = { USDT: 'bg-emerald-500', USDC: 'bg-sky-500', BTC: 'bg-amber-500', ETH: 'bg-indigo-500', BNB: 'bg-yellow-500', SOL: 'bg-violet-500', TRX: 'bg-rose-500' }

/** Binance diamond mark (brand yellow), drawn inline so no image asset is needed. */
const BinanceLogo = ({ size = 30 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 48 48" fill="#F0B90B" aria-hidden="true">
    <path d="M24 16.5 31.5 24 24 31.5 16.5 24Z" />
    <path d="M24 2.5 29.5 8 24 13.5 18.5 8Z" />
    <path d="M24 34.5 29.5 40 24 45.5 18.5 40Z" />
    <path d="M8 18.5 13.5 24 8 29.5 2.5 24Z" />
    <path d="M40 18.5 45.5 24 40 29.5 34.5 24Z" />
  </svg>
)
/** Send-money recipient as resolved locally or via /v1/lookup — never carries an email. */
type Recipient = { id: string; username: string; name: string; photo?: string; level: number; kyc: string; novaAddress?: string; status?: string }

/** Quick amount chips (10 / 50 / 100 / Max USDT) under amount inputs. */
function AmountChips({ onPick, maxUsdt, value }: { onPick: (v: string) => void; maxUsdt?: number; value?: string }) {
  const chip = (sel: boolean) => `flex-1 min-w-0 min-h-[44px] rounded-xl border px-0.5 py-2 whitespace-nowrap text-[clamp(0.6875rem,3.4vw,0.875rem)] font-extrabold tabular-nums active:scale-95 transition ${sel ? 'border-violet-600 bg-violet-600 text-white dark:bg-violet-500' : 'border-violet-200 dark:border-violet-500/30 bg-violet-50 dark:bg-violet-500/10 text-violet-700 dark:text-violet-300'}`
  const maxStr = maxUsdt !== undefined ? String(Math.max(Math.floor(maxUsdt * 100) / 100, 0)) : ''
  return (
    <div className="flex gap-1.5 sm:gap-2 -mt-1">
      {[10, 50, 100].map(v => <button key={v} type="button" aria-pressed={value === String(v)} className={chip(value === String(v))} onClick={() => onPick(String(v))}>{v} USDT</button>)}
      {maxUsdt !== undefined && <button type="button" aria-pressed={value === maxStr && maxStr !== ''} className={chip(value === maxStr && maxStr !== '')} onClick={() => onPick(maxStr)}>Max</button>}
    </div>
  )
}
const LevelBadge = ({ level }: { level: number }) => {
  const { t } = useApp()
  return (
  <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-extrabold ${level >= 2 ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300' : 'bg-amber-100 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300'}`}>{t('level')} {level}</span>
  )
}

const MFS_BG: Record<string, string> = { bkash: 'bg-[#E2136E]', nagad: 'bg-[#F6921E]', rocket: 'bg-[#8C3494]', upay: 'bg-[#00A651]', cellfin: 'bg-[#0054A6]' }

type DepChannel = 'binance' | 'crypto' | 'bank' | 'mfs'

/** Add Money: four channels (Binance / Crypto / Bank / MFS) in a 2x2 grid,
 * each listing the methods the admin configured in Admin -> Payment Methods
 * (synced from the database). A channel with nothing configured shows a
 * "Currently Unavailable" toast. Crypto keeps the Rizon/Kolo deposit screen;
 * the backend is unchanged — deposits credit after admin approval. */
export function AddMoney() {
  const { addDeposit, db, user, toast, t, hydrated } = useApp()
  const allMethods = depositMethods(undefined, db.settings.payMethods)
  const byChannel: Record<DepChannel, PayMethod[]> = {
    binance: allMethods.filter(m => m.kind === 'binance'),
    crypto: allMethods.filter(m => m.kind === 'crypto' && m.label.toUpperCase() === 'USDT'),
    bank: allMethods.filter(m => m.kind === 'bank'),
    mfs: allMethods.filter(m => m.kind === 'mfs'),
  }
  // Step lives in the URL (?view=&channel=&method=) so back goes to the
  // previous step instead of Home (owner's order 2026-12-21). Binance and
  // Bank have a single method each, so they skip the method-list page and
  // go straight to the deposit detail; back from there returns to the
  // channel grid.
  const [params] = useSearchParams(); const location = useLocation(); const hist = usePushedHistory()
  const [amount, setAmount] = useState(''); const [trx, setTrx] = useState(''); const [receipt, setReceipt] = useState(''); const [receiptName, setReceiptName] = useState('')
  const [done, setDone] = useState(false); const [lastAmt, setLastAmt] = useState(0); const [lastMethodLabel, setLastMethodLabel] = useState('')
  const [submitted, setSubmitted] = useState(false); const [submitBusy, setSubmitBusy] = useState(false); const [receiptBusy, setReceiptBusy] = useState(false)
  const chanParam = params.get('channel')
  const channel: DepChannel = chanParam === 'binance' || chanParam === 'crypto' || chanParam === 'bank' || chanParam === 'mfs' ? chanParam : 'crypto'
  const singleStep = channel === 'binance' || channel === 'bank'
  const chanMethods = byChannel[channel]
  const methodParam = params.get('method') ?? ''
  const paramMethod = chanMethods.find(m => m.id === methodParam)
  let view: 'channels' | 'methods' | 'deposit' = params.get('view') === 'methods' ? 'methods' : params.get('view') === 'deposit' ? 'deposit' : 'channels'
  if (submitted) view = 'channels'
  else if (view === 'methods' && (singleStep || !chanMethods.length)) view = singleStep && chanMethods.length ? 'deposit' : 'channels'
  else if (view === 'deposit' && !paramMethod && !(singleStep && chanMethods.length) && !(methodParam && allMethods.length === 0)) view = chanMethods.length ? 'methods' : 'channels'
  const urlFor = (v: 'channels' | 'methods' | 'deposit', c: DepChannel, methodId?: string) =>
    v === 'channels' ? location.pathname
      : location.pathname + '?view=' + v + '&channel=' + c + (v === 'deposit' && methodId ? '&method=' + encodeURIComponent(methodId) : '')
  // Deep link (?view=deposit&method=…): payMethods hydrate from the server
  // after first paint, so an unknown method id may simply not have arrived
  // yet. Wait for hydration (bounded) before stripping the method param.
  const [hydrateWaitDone, setHydrateWaitDone] = useState(false)
  useEffect(() => { const t = setTimeout(() => setHydrateWaitDone(true), 4000); return () => clearTimeout(t) }, [])
  const waitingForMethods = !!methodParam && !paramMethod && allMethods.length === 0 && !hydrateWaitDone
  const canonicalUrl = view === 'deposit'
    ? urlFor('deposit', channel, (paramMethod ?? chanMethods[0])?.id)
    : view === 'methods' ? urlFor('methods', channel) : location.pathname
  useEffect(() => {
    if (waitingForMethods) return // keep the deep-linked method until payMethods hydrate
    if (location.pathname + location.search !== canonicalUrl) hist.replace(canonicalUrl)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.pathname, location.search, canonicalUrl, waitingForMethods])
  const [ack, setAck] = useState(false)
  // The acknowledgement confirms a specific amount + method + TrxID —
  // changing any of them (incl. picking another method) clears it.
  useEffect(() => { setAck(false) }, [methodParam, channel])
  const fileRef = useRef<HTMLInputElement>(null)
  const mine = byNewest(db.deposits.filter(d => d.userId === user?.id))
  const bonusPct = db.settings.firstDepositBonusPct ?? 100
  const firstDep = bonusPct > 0 && !mine.some(d => d.status === 'approved')
  const depMethods = chanMethods
  const activeMethod = paramMethod ?? depMethods[0] ?? allMethods[0]
  const isCrypto = activeMethod?.kind === 'crypto'
  const methodLabel = activeMethod ? payMethodTitle(activeMethod) : ''
  // Amount is always entered in USDT (owner's rule), with the taka
  // equivalent shown underneath.
  const amtInput = Number(amount) || 0
  const amtBDT = Math.round(amtInput * db.settings.bdtPerUsd)
  const minBDT = Math.round(10 * db.settings.bdtPerUsd)
  const fmtAmt = (n: number) => fmtUSDT(n)
  const bonusAmt = amtInput * bonusPct / 100
  const submit = async () => {
    if (submitBusy) return
    if (!amtBDT || amtBDT < minBDT) return toast({ kind: 'error', title: 'Minimum deposit is ' + fmtUSDT(10) })
    if (amtInput > 10000) return toast({ kind: 'error', title: 'Maximum deposit is ' + fmtUSDT(10000) + ' per transaction' })
    if (!isCrypto && trx.trim().length < 6) return toast({ kind: 'error', title: 'Enter the payment Transaction ID' })
    setSubmitBusy(true)
    const depErr = await addDeposit({ method: methodLabel, amount: amtBDT, trxId: trx.trim() || 'CRYPTO-' /* stable placeholder — a timestamp would break the idempotency cache key across retries */, receipt: receipt || undefined, methodId: activeMethod.id, kind: activeMethod.kind, verification: activeMethod.verification ?? 'manual' }).finally(() => setSubmitBusy(false))
    if (depErr) return toast({ kind: 'error', title: depErr })
    setLastAmt(amtBDT); setLastMethodLabel(methodLabel); setDone(true); setAmount(''); setTrx(''); setReceipt(''); setReceiptName(''); setAck(false); setSubmitted(true); hist.resetTo(location.pathname)
  }
  const openChannel = (c: DepChannel) => {
    if (!hydrated) return
    if (!byChannel[c].length) return toast({ kind: 'error', title: 'Currently Unavailable', body: 'This channel is not available yet. Please choose another.' })
    setSubmitted(false)
    // Binance / Bank: single account each — straight to the deposit page.
    if (c === 'binance' || c === 'bank') hist.push(urlFor('deposit', c, byChannel[c][0].id))
    else hist.push(urlFor('methods', c))
  }
  const methodIcon = (m: PayMethod) => {
    if (m.kind === 'binance') return <span className="w-11 h-11 shrink-0 rounded-full bg-[#1E2329] flex items-center justify-center"><BinanceLogo size={24} /></span>
    if (m.kind === 'mfs') return <span className={`w-11 h-11 shrink-0 rounded-full ${MFS_BG[m.label.toLowerCase()] ?? 'bg-pink-500'} text-white flex items-center justify-center font-extrabold text-lg`}>{m.label.slice(0, 1).toUpperCase()}</span>
    if (m.kind === 'bank') return <span className="w-11 h-11 shrink-0 rounded-full bg-violet-500 text-white flex items-center justify-center"><Landmark size={20} /></span>
    return <span className={`w-11 h-11 shrink-0 rounded-full ${COIN_BG[m.label.toUpperCase()] ?? 'bg-violet-500'} text-white flex items-center justify-center font-extrabold text-lg`}>{COIN_GLYPH[m.label.toUpperCase()] ?? m.label.slice(0, 1).toUpperCase()}</span>
  }
  const channelMeta: { id: DepChannel; name: string; sub: string; logo: ReactNode; ring: string }[] = [
    { id: 'binance', name: 'Binance', sub: 'Binance Pay · UID', ring: 'bg-[#1E2329]', logo: <BinanceLogo size={34} /> },
    { id: 'crypto', name: 'Crypto', sub: 'USDT · all networks', ring: 'bg-emerald-500', logo: <span className="text-white font-extrabold text-3xl">₮</span> },
    { id: 'bank', name: 'Bank', sub: 'Bank transfer', ring: 'bg-violet-500', logo: <Landmark size={30} className="text-white" /> },
    { id: 'mfs', name: 'MFS', sub: 'bKash · Nagad · Rocket', ring: 'bg-[#E2136E]', logo: <Smartphone size={30} className="text-white" /> },
  ]
  const infoRow = (label: string, value?: string) => value ? (
    <div key={label} className="flex justify-between gap-3 py-2 text-sm">
      <span className="text-slate-500 dark:text-slate-400">{label}</span><span className="font-bold text-right">{value}</span>
    </div>
  ) : null
  const copyRow = (label: string, value?: string) => value ? (
    <div key={label} className="py-2">
      <p className="text-[11px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-1.5">{label}</p>
      <div className="flex items-start gap-2 rounded-2xl bg-white/80 dark:bg-slate-800/90 border border-slate-200/80 dark:border-slate-700/70 px-3 py-2.5">
        <span className="font-mono font-bold text-sm text-slate-800 dark:text-slate-100 break-all flex-1 leading-relaxed">{value}</span>
        <CopyBtn value={value} />
      </div>
    </div>
  ) : null
  if (db.settings.features?.deposits === false) return (
    <div>
      <PageHead title={t('add_title')} sub={t('add_sub')} />
      <FeatureOff label="Add Money" />
    </div>
  )
  return (
    <div>
      <PageHead title={t('add_title')} sub={t('add_sub')} />
      {firstDep && view === 'channels' && (
        <div className="rounded-[28px] bg-gradient-to-br from-amber-500 via-orange-500 to-rose-500 text-white p-5 mb-4 shadow-xl shadow-orange-500/20">
          <p className="font-extrabold text-lg">🎁 First deposit? Get {bonusPct}% extra{bonusPct === 100 ? ' — 2x your money!' : ''}</p>
          <p className="text-sm text-white/90 mt-1">We match your first approved deposit with a {bonusPct}% bonus, credited the moment it is approved{bonusPct === 100 ? ' — deposit 50, receive 100 total' : ''}. It also counts toward Level 2 — {fmtUSDT(10000 / db.settings.bdtPerUsd)} in total deposits unlocks Cash Out &amp; Payment.</p>
        </div>
      )}

      {view === 'channels' && (
        <div className="anim-fade-up">
          <h2 className="font-extrabold text-lg">{t('dep_choose')}</h2>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5 mb-4">{t('dep_choose_sub')}</p>
          <div className="grid grid-cols-2 gap-3 lg:max-w-xl lg:mx-auto" aria-busy={!hydrated}>
            {!hydrated ? channelMeta.map(c => (
              <div key={c.id} aria-hidden="true" className="rounded-3xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 p-5 flex flex-col items-center gap-2.5 shadow-sm">
                <span className="w-16 h-16 rounded-full bg-slate-200 dark:bg-slate-800 animate-pulse" />
                <span className="h-4 w-20 rounded bg-slate-200 dark:bg-slate-800 animate-pulse" />
                <span className="h-3 w-24 rounded bg-slate-200 dark:bg-slate-800 animate-pulse" />
              </div>
            )) : channelMeta.map(c => (
              <button key={c.id} onClick={() => openChannel(c.id)} disabled={!hydrated}
                className="rounded-3xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 p-5 flex flex-col items-center gap-2.5 active:scale-[0.98] transition shadow-sm disabled:opacity-60">
                <span className={`w-16 h-16 rounded-full ${c.ring} flex items-center justify-center`}>{c.logo}</span>
                <span className="font-extrabold text-slate-900 dark:text-white">{c.name}</span>
                <span className="text-[11px] text-slate-500 dark:text-slate-400 text-center leading-tight">{c.sub}</span>
              </button>
            ))}
          </div>
          <h3 className="font-extrabold mt-6 mb-3">My deposit requests</h3>
          {mine.length === 0 ? <Card className="pb-6"><Empty title="No deposits yet" body="Your deposit requests will appear here once you add money." /><div className="text-center -mt-4"><Btn onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}>{t('act_add')}</Btn></div></Card> : (
            <div className="space-y-2">{mine.map(d => (
              <Card key={d.id} className="p-4 flex items-center gap-3">
                <div className="flex-1 min-w-0"><p className="font-bold break-words tabular-nums">{fmtUSDT(d.amount / db.settings.bdtPerUsd)} · {d.method}</p><p className="text-xs text-slate-500 dark:text-slate-400 break-all">{d.id} · TrxID {d.trxId}{d.verification === 'auto' ? ' · ⚡ Auto-verify (admin-reviewed for now)' : ''} · {fmtDateTime(d.createdAt)}</p></div>
                <Badge tone={statusTone(d.status)}>{d.status}</Badge>
              </Card>))}
            </div>
          )}
        </div>
      )}

      {view === 'methods' && (
        <div className="anim-fade-up">
          <button onClick={() => hist.back(location.pathname)} className="flex items-center gap-1 text-sm font-bold text-violet-600 dark:text-violet-400 mb-3">
            <ChevronLeft size={18} /> {t('dep_back')}
          </button>
          <h2 className="font-extrabold text-lg">{channelMeta.find(c => c.id === channel)?.name}</h2>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5 mb-4">{t('dep_choose_sub')}</p>
          <div className="space-y-2.5">
            {depMethods.map(m => (
              <button key={m.id} onClick={() => hist.push(urlFor('deposit', channel, m.id))}
                className="w-full text-left rounded-3xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 p-4 flex items-center gap-3.5 active:scale-[0.99] transition shadow-sm">
                {methodIcon(m)}
                <span className="flex-1 min-w-0">
                  <span className="block font-extrabold text-slate-900 dark:text-white">{m.kind === 'crypto' ? (m.network ?? m.label) : m.label}</span>
                  <span className="block text-xs text-slate-500 dark:text-slate-400 mt-0.5 break-words">{m.kind === 'crypto' ? m.label : m.kind === 'bank' ? 'Bank transfer' : (m.network ?? '')}</span>
                  <span className="block text-xs font-semibold text-emerald-600 dark:text-emerald-400 mt-1">{t('dep_fee_free')} · {m.verification === 'auto' ? '⚡ ' + t('dep_auto_verify') : t('dep_after_approval')}</span>
                </span>
                <ChevronRight size={20} className="text-slate-300 dark:text-slate-600 shrink-0" />
              </button>
            ))}
          </div>
        </div>
      )}

      {view === 'deposit' && !activeMethod && waitingForMethods && (
        <Card className="p-6 text-center anim-fade-up"><Loader2 size={28} className="mx-auto animate-spin text-violet-600 dark:text-violet-300" /><p className="text-sm font-semibold text-slate-500 dark:text-slate-400 mt-3">Loading payment methods…</p></Card>
      )}
      {view === 'deposit' && activeMethod && (
        <div className="anim-fade-up">
          <button onClick={() => hist.back(singleStep ? location.pathname : urlFor('methods', channel))} className="flex items-center gap-1 text-sm font-bold text-violet-600 dark:text-violet-400 mb-3">
            <ChevronLeft size={18} /> {t('dep_back')}
          </button>
          <div className="flex items-center gap-3 mb-4">
            {methodIcon(activeMethod)}
            <div>
              <h2 className="font-extrabold text-xl leading-tight">{isCrypto ? (activeMethod.network ?? activeMethod.label) : activeMethod.label}</h2>
              {isCrypto && <span className="inline-block mt-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-violet-100 dark:bg-violet-500/15 text-violet-700 dark:text-violet-300">{t('dep_deposit')} {activeMethod.label}</span>}
              {activeMethod.kind === 'binance' && <span className="inline-block mt-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-yellow-100 dark:bg-yellow-500/15 text-yellow-700 dark:text-yellow-300">{t('dep_deposit')} USDT · {activeMethod.network ?? 'Pay ID'}</span>}
              {activeMethod.kind === 'mfs' && activeMethod.network && <span className="inline-block mt-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-pink-100 dark:bg-pink-500/15 text-pink-700 dark:text-pink-300">{activeMethod.network} account</span>}
            </div>
          </div>

          {isCrypto ? (
            <>
              <div className="rounded-[28px] bg-white border border-slate-200/70 dark:border-slate-800 p-5 flex flex-col items-center shadow-sm">
                <QRCodeSVG value={payMethodValue(activeMethod)} size={196} />
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-3">{t('dep_address')}</p>
              </div>
              <div className="mt-3">{copyRow(t('dep_address'), payMethodValue(activeMethod))}</div>
              <div className="rounded-2xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200/70 dark:border-amber-500/20 p-4 flex gap-3 mt-1">
                <ShieldAlert size={20} className="text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <p className="text-sm leading-relaxed text-amber-800 dark:text-amber-200">{t('dep_warn_a')} <b>{activeMethod.label}{activeMethod.network ? ' · ' + activeMethod.network : ''}</b> {t('dep_warn_b')}</p>
              </div>
            </>
          ) : activeMethod.kind === 'binance' ? (
            <>
              <div className="rounded-3xl bg-gradient-to-b from-yellow-50 to-white dark:from-yellow-500/10 dark:to-slate-900 border border-yellow-100 dark:border-yellow-500/20 p-4">
                <p className="font-extrabold text-yellow-700 dark:text-yellow-300 flex items-center gap-2"><BinanceLogo size={18} /> Send USDT to this Binance account</p>
                <div className="divide-y divide-slate-100 dark:divide-slate-800 mt-1">
                  {infoRow('Transfer type', activeMethod.network ?? 'Pay ID')}
                  {infoRow('Account Name', activeMethod.accountName)}
                  {copyRow(activeMethod.network === 'UID' ? 'Binance UID' : activeMethod.network === 'Email' ? 'Binance email' : 'Binance Pay ID', payMethodValue(activeMethod))}
                </div>
              </div>
              <div className="rounded-2xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200/70 dark:border-amber-500/20 p-4 flex gap-3 mt-3">
                <ShieldAlert size={20} className="text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <p className="text-sm leading-relaxed text-amber-800 dark:text-amber-200">Send <b>USDT only</b> from your own Binance account, then enter the order / transaction ID below so we can verify it.</p>
              </div>
            </>
          ) : activeMethod.kind === 'mfs' ? (
            <div className="rounded-3xl bg-gradient-to-b from-pink-50 to-white dark:from-pink-500/10 dark:to-slate-900 border border-pink-100 dark:border-pink-500/20 p-4">
              <p className="font-extrabold text-pink-700 dark:text-pink-300">📱 Send money to this {activeMethod.label} number</p>
              <div className="divide-y divide-slate-100 dark:divide-slate-800 mt-1">
                {infoRow('Provider', activeMethod.label)}
                {infoRow('Account type', activeMethod.network)}
                {infoRow('Account Name', activeMethod.accountName)}
                {copyRow('Number', payMethodValue(activeMethod))}
              </div>
            </div>
          ) : (
            <div className="rounded-3xl bg-gradient-to-b from-violet-50 to-white dark:from-violet-500/10 dark:to-slate-900 border border-violet-100 dark:border-violet-500/20 p-4">
              <p className="font-extrabold text-violet-700 dark:text-violet-300">🏦 Send money to this account</p>
              <div className="divide-y divide-slate-100 dark:divide-slate-800 mt-1">
                {infoRow('Bank', activeMethod.label)}
                {infoRow('Account Name', activeMethod.accountName)}
                {copyRow('Account No.', payMethodValue(activeMethod))}
                {copyRow('Routing', activeMethod.routing)}
                {copyRow('SWIFT', activeMethod.swift)}
                {infoRow('Branch', activeMethod.branch)}
                {!activeMethod.accountNumber && activeMethod.detail && copyRow('Details', activeMethod.detail)}
              </div>
            </div>
          )}

          <Card className="p-4 mt-4">
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {isCrypto && infoRow(t('dep_network'), activeMethod.network)}
              {infoRow(t('dep_minimum'), fmtUSDT(10))}
              {infoRow('Maximum', fmtUSDT(10000))}
              {infoRow(t('dep_fee_free').split(':')[0], t('dep_fee_free').split(':')[1]?.trim())}
              {infoRow(t('dep_arrival'), activeMethod.verification === 'auto' ? '⚡ ' + t('dep_auto_verify') : t('dep_after_approval'))}
            </div>
          </Card>

          <div className="space-y-4 mt-5 lg:max-w-xl lg:mx-auto">
            <div>
              <Input label={`${t('dep_amount_sent')} (USDT)`} type="number" inputMode="decimal" autoComplete="off" placeholder="e.g. 50" value={amount} onChange={e => { setAmount(e.target.value); setAck(false) }} />
              {amtInput > 0 && <p className="text-sm font-bold text-slate-500 dark:text-slate-400 mt-1.5 tabular-nums">= ৳{amtBDT.toLocaleString('en-US')}</p>}
            </div>
            {firstDep && amtBDT > 0 && (
              <div className="rounded-2xl bg-gradient-to-br from-emerald-500 to-teal-600 text-white p-4">
                <p className="font-extrabold">🎁 First deposit bonus — {bonusPct}% match</p>
                <p className="text-sm text-white/85 mt-1 leading-relaxed">Deposit {fmtAmt(amtInput)} + bonus {fmtAmt(bonusAmt)} = <b>{fmtAmt(amtInput + bonusAmt)}</b> in your wallet when the deposit is approved.</p>
              </div>
            )}
            <Input label={isCrypto ? 'Transaction hash (optional)' : activeMethod.kind === 'binance' ? 'Binance order / transaction ID' : 'Transaction ID'} placeholder={isCrypto ? 'Paste the transaction hash' : 'e.g. FT2601187456'} value={trx} autoCapitalize="off" autoCorrect="off" spellCheck={false} autoComplete="off" onChange={e => { setTrx(e.target.value); setAck(false) }} />
            <div>
              <span className="block text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wide mb-1.5">Payment receipt (optional)</span>
              <input ref={fileRef} type="file" accept={RASTER_IMAGE_ACCEPT} className="hidden" onChange={async e => {
                const f = e.target.files?.[0]; e.target.value = ''
                if (!f) return
                if (!isRasterImage(f)) return toast({ kind: 'error', title: 'Receipt must be a PNG, JPG, WebP or GIF image', body: 'SVG files are not accepted. Please choose a screenshot or photo of the payment.' })
                setReceiptBusy(true)
                try {
                  // Recompressed progressively to fit ≤900KB — tall
                  // screenshots shrink instead of being rejected/dropped.
                  const dataUrl = await fileToScaledDataUrl(f, 800, 900_000)
                  setReceipt(dataUrl); setReceiptName(f.name)
                } catch (err: any) { toast({ kind: 'error', title: err?.message || 'Could not read that image', body: 'Please try a different screenshot.' }) } finally { setReceiptBusy(false) }
              }} />
              <Btn variant="outline" busy={receiptBusy} disabled={receiptBusy} onClick={() => fileRef.current?.click()}><Upload size={16} /> {receiptBusy ? 'Reading image…' : receiptName || 'Upload receipt screenshot'}</Btn>
              {receipt && <img loading="lazy" decoding="async" src={receipt} alt="Payment receipt preview" className="mt-2.5 h-28 w-auto max-w-full rounded-2xl border border-slate-200 dark:border-slate-700 object-cover" />}
            </div>
            <label className="flex items-start gap-3 min-h-[44px] rounded-2xl border-2 border-slate-200/70 dark:border-slate-700/60 p-4 cursor-pointer">
              <input type="checkbox" checked={ack} onChange={e => setAck(e.target.checked)} className="mt-0.5 w-5 h-5 shrink-0 accent-violet-600" />
              <span className="text-sm leading-relaxed">I confirm I sent{amtInput > 0 ? <> <b>{fmtAmt(amtInput)}</b></> : ' the amount above'} via <b>{methodLabel}</b> from my own account, and the Transaction ID above is correct.</span>
            </label>
            <Btn className="w-full py-3.5" busy={submitBusy} disabled={!ack || submitBusy} onClick={submit}>{submitBusy ? 'Submitting…' : t('dep_submit')}</Btn>
            <p className="text-xs text-slate-500 dark:text-slate-400 text-center leading-relaxed">Your deposit stays <b>pending</b> until an admin verifies the payment. You will get a notification the moment it is approved or rejected.</p>
          </div>
        </div>
      )}

      <SuccessModal open={done} onClose={() => setDone(false)} title="Request submitted"
        rows={[['Status', 'Pending review'], ['Method', lastMethodLabel], ['Amount', fmtUSDT(lastAmt / db.settings.bdtPerUsd)], ['Note', 'You will be notified when an admin approves it.']]} />
    </div>
  )
}

export function CashOut() {
  const { requestWithdraw, db, user, walletOf, toast, t, stepUp, fmtMoney } = useApp()
  const navigate = useNavigate()
  const [amount, setAmount] = useState(''); const [dest, setDest] = useState(''); const [pin, setPin] = useState(''); const [network, setNetwork] = useState('')
  const [done, setDone] = useState(false); const [errMsg, setErrMsg] = useState(''); const [submitBusy, setSubmitBusy] = useState(false)
  const [stepPw, setStepPw] = useState('')
  // Cash out is USDT-only (owner's rule); the network choices are the same
  // USDT networks configured in Admin -> Payment Methods.
  const payNets = [...new Set(depositMethods(undefined, db.settings.payMethods)
    .filter(m => m.kind === 'crypto' && m.label.toUpperCase() === 'USDT' && m.network)
    .map(m => m.network as string))]
  const networks = payNets.length ? payNets : CRYPTO_NETWORK_LABELS
  const activeNetwork = networks.includes(network) ? network : networks[0]
  const fullMethod = 'USDT · ' + activeNetwork
  const destLabel = activeNetwork === 'Binance Pay' ? 'Binance Pay ID / email' : 'Your USDT wallet address'
  const amt = Number(amount) || 0
  const amtBDT = Math.round(amt * db.settings.bdtPerUsd)
  const minCashUsdt = db.settings.minCashoutUsdt ?? 10
  const minCashBDT = Math.round(minCashUsdt * db.settings.bdtPerUsd)
  // Step in ?step= so back returns to the previous step; review/confirm
  // need a valid amount + destination (also blocks back-after-submit).
  const [cstep, goCstep, backCstep, resetCstep] = useStepParam(2, () => amtBDT >= minCashBDT && !!dest.trim())
  const disc = db.levels.find(l => l.level === user?.level)?.feeDiscountPct ?? 0
  const effPct = db.settings.cashoutFeePct * (1 - disc / 100)
  const fee = floorFee(Math.round(amtBDT * effPct / 100)) // server floors any non-zero fee at ৳1
  const mine = byNewest(db.withdrawals.filter(d => d.userId === user?.id))
  const w = user ? walletOf(user.id) : null
  const submit = async () => {
    if (submitBusy) return
    if (!amtBDT || amtBDT < minCashBDT) return toast({ kind: 'error', title: 'Minimum cash out is ' + fmtUSDT(minCashUsdt) })
    if (!dest.trim()) return toast({ kind: 'error', title: 'Enter the destination account' })
    if (user && user.level < 2) return toast({ kind: 'error', title: 'Level 2 required', body: 'Cash out unlocks at Level 2 — reach ' + fmtUSDT(10000 / db.settings.bdtPerUsd) + ' in deposits or refer 50 friends.' })
    setSubmitBusy(true)
    try {
    const suThC = db.settings.stepUpThresholdBdt ?? 0
    if (suThC && amtBDT > suThC) {
      if (!stepPw) return setErrMsg('This cash out is above ' + fmtMoney(suThC) + ' — enter your account password for the extra verification.')
      const se = await stepUp(stepPw); if (se) return setErrMsg(se); setStepPw('')
    }
    const err = await requestWithdraw({ method: fullMethod, amount: amtBDT, destination: dest.trim(), pin })
    if (err) return setErrMsg(err)
    setDone(true); setAmount(''); setPin(''); resetCstep()
    toast({ kind: 'success', title: 'Cash out requested', body: 'Amount locked until processed.' })
    } finally { setSubmitBusy(false) }
  }
  if (db.settings.features?.withdrawals === false) return (
    <div>
      <PageHead title={t('cashout_title')} sub="Withdraw USDT to your wallet" />
      <FeatureOff label="Cash Out" />
    </div>
  )
  return (
    <div>
      <PageHead title={t('cashout_title')} sub="Withdraw USDT to your wallet" />
      <div className="flex flex-wrap gap-2 mb-4 tabular-nums">
        <span className="rounded-full bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 px-3.5 py-2 text-xs font-bold break-words">{t('available')}: <b>{fmtUSDT((w?.available ?? 0) / db.settings.bdtPerUsd)}</b>{(w?.holdings.USDT ?? 0) > 0 ? <> · Incl. USDT holdings: <b>{fmtUSDT((w?.available ?? 0) / db.settings.bdtPerUsd + (w?.holdings.USDT ?? 0))}</b></> : null}</span>
        <span className="rounded-full bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 px-3.5 py-2 text-xs font-bold">Fee <b>{Number(effPct.toFixed(2))}%</b>{disc ? ` (Level ${user?.level} −${disc}%)` : ''}</span>
        <span className="rounded-full bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 px-3.5 py-2 text-xs font-bold break-words">Daily limit <b>{fmtUSDT((db.levels.find(l => l.level === user?.level)?.dailyLimit ?? 0) / db.settings.bdtPerUsd)}</b></span>
      </div>
      {user && user.level < 2 && (
        <div className="rounded-2xl border border-amber-300/70 bg-amber-50 dark:bg-amber-500/10 p-4 mb-4 flex items-center gap-3">
          <Award size={20} className="text-amber-600 dark:text-amber-400 shrink-0" />
          <p className="text-xs font-semibold text-amber-700 dark:text-amber-300 flex-1">Cash out needs Level 2. It unlocks automatically at {fmtUSDT(10000 / db.settings.bdtPerUsd)} in total deposits or 50 referrals.</p>
          <Btn variant="outline" onClick={() => navigate('/level')}>Unlock</Btn>
        </div>
      )}
      <Card className="p-5 lg:max-w-xl lg:mx-auto">
        <StepBar steps={['Details', 'Review', 'Confirm']} current={cstep} />
        {cstep === 0 && (
          <div className="space-y-4 anim-fade-up">
            <Select label="Network" value={activeNetwork} onChange={(e: any) => { setNetwork(e.target.value); setPin(''); setStepPw('') }}>{networks.map(n => <option key={n}>{n}</option>)}</Select>
            <div className="relative">
              <Input label="Amount (USDT)" type="number" inputMode="decimal" className="pr-20" placeholder={'Minimum ' + minCashUsdt + ' USDT'} value={amount} onChange={e => { setAmount(e.target.value); setPin(''); setStepPw('') }} />
              <MaxBtn onClick={() => { setAmount(String(Math.floor((w?.available ?? 0) / db.settings.bdtPerUsd * 100) / 100)); setPin(''); setStepPw('') }} />
            </div>
            <AmountChips value={amount} maxUsdt={(w?.available ?? 0) / db.settings.bdtPerUsd} onPick={v => { setAmount(v); setPin(''); setStepPw('') }} />
            {amount !== '' && amtBDT < minCashBDT && <p className="-mt-2 text-xs font-semibold text-rose-600 dark:text-rose-400">Minimum cash out is {fmtUSDT(minCashUsdt)}.</p>}
            {amount !== '' && amtBDT > (w?.available ?? 0) && <p className="-mt-2 text-xs font-semibold text-rose-600 dark:text-rose-400">More than your available balance of {fmtUSDT((w?.available ?? 0) / db.settings.bdtPerUsd)}.</p>}
            <Input label={destLabel} value={dest} autoCapitalize="off" autoCorrect="off" spellCheck={false} autoComplete="off" onChange={e => { setDest(e.target.value); setPin(''); setStepPw('') }} />
            {dest.trim() && dest.trim().length < 6 && <p className="-mt-2 text-xs font-semibold text-amber-600 dark:text-amber-400">That destination looks too short — double-check it before continuing.</p>}
            {amtBDT >= minCashBDT && (
              <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-1.5 text-sm tabular-nums">
                <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Cash out amount</span><span className="font-extrabold">{fmtUSDT(amt)}</span></div>
                <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Fee ({Number(effPct.toFixed(2))}%)</span><span className="font-bold">{fmtUSDT(fee / db.settings.bdtPerUsd)}</span></div>
                <div className="flex justify-between border-t border-slate-200 dark:border-slate-700 pt-2"><span className="text-slate-500 dark:text-slate-400">You will receive</span><span className="font-extrabold text-emerald-600 dark:text-emerald-400">{fmtUSDT(Math.max(amtBDT - fee, 0) / db.settings.bdtPerUsd)}</span></div>
              </div>
            )}
            <WizardNav nextLabel="Review cash out" onNext={() => {
              if (!amtBDT || amtBDT < minCashBDT) return toast({ kind: 'error', title: 'Minimum cash out is ' + fmtUSDT(minCashUsdt) })
              if (!dest.trim()) return toast({ kind: 'error', title: 'Enter the destination account' })
              goCstep(1)
            }} />
          </div>
        )}
        {cstep === 1 && (
          <div className="space-y-4 anim-fade-up">
            <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-1.5 text-sm tabular-nums">
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Method</span><span className="font-bold">{fullMethod}</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Destination</span><span className="font-bold text-right break-all">{dest}</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Amount</span><span className="font-extrabold">{fmtUSDT(amt)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Withdrawal fee ({Number(effPct.toFixed(2))}%)</span><span className="font-bold">{fmtUSDT(fee / db.settings.bdtPerUsd)}</span></div>
              <div className="flex justify-between border-t border-slate-200 dark:border-slate-700 pt-2"><span className="text-slate-500 dark:text-slate-400">You will receive</span><span className="font-extrabold text-emerald-600 dark:text-emerald-400">{fmtUSDT(Math.max(amtBDT - fee, 0) / db.settings.bdtPerUsd)}</span></div>
            </div>
            <div className="space-y-2.5">
              <CheckLine ok={dest.trim().length >= 6}>Destination looks complete ({dest.trim().length} characters) — a wrong destination is the top reason cash outs fail</CheckLine>
              <CheckLine ok={amtBDT <= (w?.available ?? 0)}>Amount within your balance of {fmtUSDT((w?.available ?? 0) / db.settings.bdtPerUsd)}</CheckLine>
              <CheckLine ok warn={false}>The amount is locked while your request is processed, and returned in full if it is rejected</CheckLine>
            </div>
            <WizardNav onBack={backCstep} nextLabel="Continue to confirm" onNext={() => goCstep(2)} />
          </div>
        )}
        {cstep === 2 && (
          <div className="space-y-4 anim-fade-up">
            <div className="rounded-2xl bg-violet-50 dark:bg-violet-500/10 border border-violet-100 dark:border-violet-500/20 p-4">
              <p className="font-extrabold text-sm">Acknowledgement</p>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">Cash outs are reviewed before payout. Submitting locks <b>{fmtUSDT(amt)}</b> until an admin completes or rejects the request — you will be notified either way.</p>
            </div>
            <PinBoxes label={t('transaction_pin')} value={pin} onChange={setPin} />
            <StepUpField amountBdt={amtBDT} value={stepPw} onChange={setStepPw} />
            <Btn className="w-full py-3.5" busy={submitBusy} disabled={submitBusy || pin.length !== 4} onClick={submit}>{submitBusy ? 'Submitting…' : 'Submit for Approval'}</Btn>
            <button onClick={backCstep} className="w-full min-h-[44px] text-center text-sm font-bold text-slate-500 dark:text-slate-400">Back to review</button>
            <p className="text-center text-xs text-slate-500 dark:text-slate-400">{t('pin_forgot_prefix')} <Link to="/withdraw" className="font-bold text-violet-600 dark:text-violet-300 underline underline-offset-2">{t('act_withdraw')}</Link></p>
          </div>
        )}
      </Card>
      <h3 className="font-extrabold mt-6 mb-3">Withdrawal history</h3>
      {mine.length === 0 ? <Card className="pb-6"><Empty title="No withdrawals yet" body="Cash out requests you submit will appear here." /><div className="text-center -mt-4"><Btn variant="outline" onClick={() => navigate('/add')}>{t('act_add')}</Btn></div></Card> : (
        <div className="space-y-2">{mine.map(d => (
          <Card key={d.id} className="p-4 flex items-center gap-3">
            <div className="flex-1 min-w-0"><p className="font-bold break-words tabular-nums">{fmtUSDT(d.amount / db.settings.bdtPerUsd)} · {d.method}</p><p className="text-xs text-slate-500 dark:text-slate-400 break-all tabular-nums">{d.id} → {d.destination} · fee {fmtUSDT(d.fee / db.settings.bdtPerUsd)} · {fmtDateTime(d.createdAt)}</p></div>
            <Badge tone={statusTone(d.status)}>{d.status}</Badge>
          </Card>))}
        </div>
      )}
      <SuccessModal open={done} onClose={() => setDone(false)} title="Cash out pending"
        rows={[['Status', 'Pending → Processing → Completed'], ['Track it', 'Withdrawal history above & Transactions']]} />
      <ResultModal open={!!errMsg} onClose={() => setErrMsg('')} kind="error" title="Cash out failed" body={errMsg} />
    </div>
  )
}

export function SendMoney() {
  const { db, user, sendMoney, walletOf, toast, t, currency, fmtMoney, toBDT } = useApp()
  const navigate = useNavigate()
  const [q, setQ] = useState(''); const [to, setTo] = useState<Recipient | null>(null)
  const [amount, setAmount] = useState(''); const [note, setNote] = useState(''); const [receipt, setReceipt] = useState<any>(null); const [errMsg, setErrMsg] = useState(''); const [submitBusy, setSubmitBusy] = useState(false)
  // Recipient lookup is EXACT-match only (owner's order): no live dropdown
  // of partial matches. A full username / email / NW address that exists
  // shows a green tick beside the field; anything else shows a red cross.
  // The directory no longer carries other users' emails, so email (and any
  // local miss) resolves through GET /v1/lookup; username/NW-address hits
  // in the local directory still match instantly.
  const localMatch = useMemo<Recipient | null>(() => {
    const s = q.trim().toLowerCase()
    if (!s) return null
    const u = db.users.find(u => u.id !== user?.id && u.role === 'user' && (u.username.toLowerCase() === s || (u.novaAddress || '').toLowerCase() === s || (u.phone && u.phone.replace(/[\s-]/g, '') === s.replace(/[\s-]/g, ''))))
    return u ? { id: u.id, username: u.username, name: u.name, photo: u.photo, level: u.level, kyc: u.kyc, novaAddress: u.novaAddress, status: u.status } : null
  }, [q, db.users, user])
  const [remote, setRemote] = useState<{ q: string; user: Recipient | null } | null>(null)
  const [lookupBusy, setLookupBusy] = useState(false)
  useEffect(() => {
    const s = q.trim()
    if (!s || localMatch) { setRemote(null); setLookupBusy(false); return }
    setLookupBusy(true)
    let cancelled = false
    const t = setTimeout(() => {
      apiGet('/v1/lookup?q=' + encodeURIComponent(s))
        .then(r => { if (!cancelled) setRemote({ q: s, user: r?.user && r.user.id !== user?.id ? r.user : null }) })
        .catch(() => { if (!cancelled) setRemote({ q: s, user: null }) })
        .finally(() => { if (!cancelled) setLookupBusy(false) })
    }, 400)
    return () => { cancelled = true; clearTimeout(t) }
  }, [q, localMatch, user?.id])
  const match = localMatch ?? (remote && remote.q === q.trim() ? remote.user : null)
  const searching = !!q.trim() && !match && lookupBusy
  useEffect(() => { setTo(match) }, [match])
  const amt = Number(amount) || 0
  const amtBDT = Math.round(toBDT(amt))
  const minSendUsdt = db.settings.minSendUsdt ?? 10
  const minSendBDT = Math.round(minSendUsdt * db.settings.bdtPerUsd)
  const discS = db.levels.find(l => l.level === user?.level)?.feeDiscountPct ?? 0
  const effPctS = db.settings.sendFeePct * (1 - discS / 100)
  const fee = floorFee(Math.round(amtBDT * effPctS / 100 * 100) / 100) // server floors any non-zero fee at ৳1
  const w = user ? walletOf(user.id) : null
  // Step in ?step= so back returns to the previous step; review/confirm
  // need a recipient + valid amount (also blocks back-after-submit).
  const [sstep, goSstep, backSstep, resetSstep] = useStepParam(2, () => !!to && amtBDT >= minSendBDT)
  const submit = async () => {
    if (submitBusy) return
    if (!to) return toast({ kind: 'error', title: 'Select a recipient first' })
    if (!amtBDT || amtBDT < minSendBDT) return toast({ kind: 'error', title: 'Minimum send amount is ' + fmtUSDT(minSendUsdt) })
    if (to.status === 'suspended' || to.status === 'frozen') return setErrMsg('This account is ' + to.status + ' and cannot receive money. Please contact support if you think this is a mistake.')
    if (to.level < 2) return setErrMsg('This is a Level ' + to.level + ' account — money can only be transferred to Level 2 or higher accounts.')
    setSubmitBusy(true)
    const r = await sendMoney({ toUserId: to.id, amount: amtBDT, note: note || undefined }).finally(() => setSubmitBusy(false))
    if (typeof r === 'string') return setErrMsg(r)
    setReceipt(r); setAmount(''); setNote(''); setQ(''); resetSstep()
  }
  return (
    <div>
      <PageHead title={t('send_title')} sub={`Fee ${Number(effPctS.toFixed(2))}%${discS ? ` (Level ${user?.level} −${discS}%)` : ''} · ${t('available')} ${fmtMoney(w?.available ?? 0)}`} />
      <div className="mb-4 lg:max-w-xl lg:mx-auto rounded-3xl bg-gradient-to-br from-violet-500 to-purple-600 text-white p-4 flex items-start gap-3 shadow-lg">
        <Zap size={22} className="shrink-0 mt-0.5" />
        <p className="text-sm font-semibold leading-relaxed">{t('send_banner')}</p>
      </div>
      <Card className="p-5 lg:max-w-xl lg:mx-auto">
        <StepBar steps={['Recipient & amount', 'Review', 'Confirm']} current={sstep} />
        {sstep === 0 && (
          <div className="space-y-4 anim-fade-up">
            <div className="relative">
              <Input label={t('send_username')} placeholder="Username, email, phone or NW address…" value={q} autoCapitalize="off" autoCorrect="off" spellCheck={false} autoComplete="off" onChange={e => setQ(e.target.value)} className="pr-11" />
              {q.trim() && (match
                ? <CheckCircle2 size={22} className="absolute right-3.5 bottom-3.5 text-emerald-600 dark:text-emerald-400 pointer-events-none" />
                : searching
                  ? <Loader2 size={22} className="absolute right-3.5 bottom-3.5 text-slate-500 dark:text-slate-400 animate-spin pointer-events-none" />
                  : <XCircle size={22} className="absolute right-3.5 bottom-3.5 text-rose-600 dark:text-rose-400 pointer-events-none" />)}
            </div>
            {q.trim() && !match && !searching && <p className="-mt-2 text-xs font-semibold text-rose-600 dark:text-rose-400">No account matches that exactly — check the spelling.</p>}
            {to && (
              <div className="rounded-2xl bg-violet-50 dark:bg-violet-500/10 p-4 flex items-center gap-3">
                <Avatar name={to.name} size={44} photo={to.photo} />
                <div className="flex-1 min-w-0"><p className="font-bold truncate">{to.name} {to.kyc === 'verified' && '✅'}</p><p className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1.5 flex-wrap">@{to.username} <LevelBadge level={to.level} /> <span className="truncate">{to.id}</span></p></div>
                <button onClick={() => setQ('')} className="min-h-[44px] px-3 -my-2 text-xs font-bold text-violet-600 dark:text-violet-300">Change</button>
              </div>
            )}
            {to && (to.status === 'suspended' || to.status === 'frozen') && (
              <p className="rounded-2xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200/70 dark:border-rose-500/25 px-4 py-3 text-xs font-semibold text-rose-700 dark:text-rose-200">⛔ This account is {to.status} — it cannot receive money.</p>
            )}
            {to && to.level < 2 && (
              <p className="rounded-2xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200/70 dark:border-amber-500/25 px-4 py-3 text-xs font-semibold text-amber-700 dark:text-amber-200">⚠️ This is a Level {to.level} account — money can only be transferred to Level 2 or higher accounts.</p>
            )}
            <Input label={`Amount (${currency})`} type="number" inputMode="decimal" placeholder={'Minimum ' + minSendUsdt + ' USDT'} value={amount} onChange={e => setAmount(e.target.value)} />
            <AmountChips value={amount} maxUsdt={(w?.available ?? 0) / db.settings.bdtPerUsd} onPick={setAmount} />
            {amount !== '' && amtBDT < minSendBDT && <p className="-mt-2 text-xs font-semibold text-rose-600 dark:text-rose-400">Minimum send amount is {fmtUSDT(minSendUsdt)}.</p>}
            {amount !== '' && amtBDT + fee > (w?.available ?? 0) && <p className="-mt-2 text-xs font-semibold text-rose-600 dark:text-rose-400">Amount + fee is more than your available balance of {fmtMoney(w?.available ?? 0)}.</p>}
            <Input label="Note (optional)" placeholder="What's it for?" value={note} onChange={e => setNote(e.target.value)} />
            <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-1.5 text-sm tabular-nums">
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Transfer fee ({Number(effPctS.toFixed(2))}%)</span><span className="font-bold">{fmtMoney(fee)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Total debit</span><span className="font-bold">{fmtMoney(amtBDT + fee)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Your available balance</span><span className="font-bold">{fmtMoney(w?.available ?? 0)}</span></div>
            </div>
            <WizardNav nextLabel="Review transfer" nextDisabled={!to} onNext={() => {
              if (!to) return toast({ kind: 'error', title: 'Select a recipient first' })
              if (!amtBDT || amtBDT < minSendBDT) return toast({ kind: 'error', title: 'Minimum send amount is ' + fmtUSDT(minSendUsdt) })
              if (amtBDT + fee > (w?.available ?? 0)) return toast({ kind: 'error', title: 'Insufficient balance (amount + fee exceeds available balance)' })
              if (to.status === 'suspended' || to.status === 'frozen') return toast({ kind: 'error', title: 'This account is ' + to.status, body: 'It cannot receive money.' })
              if (to.level < 2) return toast({ kind: 'error', title: 'This is a Level ' + to.level + ' account', body: 'Money can only be transferred to Level 2 or higher accounts.' })
              goSstep(1)
            }} />
          </div>
        )}
        {sstep === 1 && to && (
          <div className="space-y-4 anim-fade-up">
            <div className="rounded-3xl bg-gradient-to-b from-violet-50 to-white dark:from-violet-500/10 dark:to-slate-900 border border-violet-100 dark:border-violet-500/20 p-4 flex items-center gap-3">
              <Avatar name={to.name} size={52} photo={to.photo} />
              <div><p className="text-[11px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider">You are sending to</p><p className="font-extrabold text-lg leading-tight">{to.name} {to.kyc === 'verified' && '✅'}</p><p className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1.5 flex-wrap">@{to.username} <LevelBadge level={to.level} /> {to.id}</p></div>
            </div>
            <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-1.5 text-sm tabular-nums">
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Amount</span><span className="font-extrabold">{fmtMoney(amtBDT)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Transfer fee ({Number(effPctS.toFixed(2))}%)</span><span className="font-bold">{fmtMoney(fee)}</span></div>
              <div className="flex justify-between border-t border-slate-200 dark:border-slate-700 pt-2"><span className="text-slate-500 dark:text-slate-400">Total debit from your wallet</span><span className="font-extrabold">{fmtMoney(amtBDT + fee)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">{to.name.split(' ')[0]} receives</span><span className="font-bold text-emerald-600 dark:text-emerald-400">{fmtMoney(amtBDT)}</span></div>
              {note && <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Note</span><span className="font-bold">{note}</span></div>}
            </div>
            {amtBDT >= 50000 && <div className="rounded-2xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200/70 dark:border-amber-500/25 p-4 text-sm"><b>⚠ Large transfer.</b> Please double-check the recipient — NovaWallet transfers are instant and cannot be reversed.</div>}
            <div className="space-y-2.5">
              <CheckLine ok={to.status !== 'suspended' && to.status !== 'frozen'}>Recipient account is {to.status === 'suspended' || to.status === 'frozen' ? to.status : 'active'}{to.kyc === 'verified' ? ' and KYC-verified' : ''}</CheckLine>
              <CheckLine ok={to.level >= 2}>Receiving account is Level 2 or higher (currently Level {to.level})</CheckLine>
              <CheckLine ok={amtBDT + fee <= (w?.available ?? 0)}>Amount + fee within your available balance</CheckLine>
            </div>
            <WizardNav onBack={backSstep} nextLabel="Continue to confirm" onNext={() => goSstep(2)} />
          </div>
        )}
        {sstep === 2 && (
          <div className="space-y-4 anim-fade-up">
            {to && (
              <div className="rounded-2xl bg-violet-50 dark:bg-violet-500/10 p-4 flex items-center gap-3">
                <Avatar name={to.name} size={44} photo={to.photo} />
                <div className="flex-1 min-w-0"><p className="font-bold truncate">{to.name} {to.kyc === 'verified' && '✅'}</p><p className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1.5 flex-wrap">@{to.username} <LevelBadge level={to.level} /></p></div>
              </div>
            )}
            {to && to.level < 2 && (
              <p className="rounded-2xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200/70 dark:border-amber-500/25 px-4 py-3 text-sm font-semibold text-amber-700 dark:text-amber-200">⚠️ This is a Level {to.level} account — money can only be transferred to Level 2 or higher accounts. Ask {to.name.split(' ')[0]} to reach Level 2 first, then try again.</p>
            )}
            <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 text-sm space-y-1.5">
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Amount</span><span className="font-extrabold">{fmtMoney(amtBDT)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Transfer fee ({Number(effPctS.toFixed(2))}%)</span><span className="font-bold">{fmtMoney(fee)}</span></div>
              <div className="flex justify-between border-t border-slate-200 dark:border-slate-700 pt-2"><span className="text-slate-500 dark:text-slate-400">Total debit</span><span className="font-extrabold">{fmtMoney(amtBDT + fee)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">{to?.name.split(' ')[0]} receives</span><span className="font-bold text-emerald-600 dark:text-emerald-400">{fmtMoney(amtBDT)}</span></div>
            </div>
            <Btn className="w-full py-3.5" busy={submitBusy} disabled={!to || to.level < 2 || submitBusy} onClick={submit}>{submitBusy ? 'Sending…' : <>Confirm &amp; Send {fmtMoney(amtBDT)}</>}</Btn>
            <button onClick={backSstep} className="w-full min-h-[44px] text-center text-sm font-bold text-slate-500 dark:text-slate-400">Back to review</button>
            <p className="text-[11px] text-center text-slate-500 dark:text-slate-400">No PIN needed — sends are instant. The receiving account must be Level 2 or higher; this is enforced server-side.</p>
          </div>
        )}
      </Card>
      <SuccessModal open={!!receipt} onClose={() => { setReceipt(null); navigate('/transactions') }} title="Transfer successful 🎉"
        rows={receipt ? [['Transaction ID', receipt.id], ['To', receipt.counterparty], ['Amount', fmtMoney(receipt.amount)], ['Fee', fmtMoney(receipt.fee)], ['Status', 'Completed']] : []} />
      <ResultModal open={!!errMsg} onClose={() => setErrMsg('')} kind="error" title="Transfer failed" body={errMsg} />
    </div>
  )
}

export function ReceiveMoney() {
  const { user, db, toast, t } = useApp()
  const qrRef = useRef<HTMLDivElement>(null)
  const [copiedKey, setCopiedKey] = useState('')
  const [savingQr, setSavingQr] = useState(false)
  if (!user) return null
  const payload = user.novaAddress || user.id
  const incoming = byNewest(db.txs.filter(t => t.userId === user.id && t.category === 'receive'))
  const copy = (text: string, label: string) => {
    navigator.clipboard?.writeText(text)
    setCopiedKey(label); setTimeout(() => setCopiedKey(''), 1600)
    toast({ kind: 'success', title: label + ' copied' })
  }
  // Branded share card PNG (1080x1350): violet gradient, NovaWallet logo,
  // white card with the QR (quiet zone kept), name/@username/ID, domain.
  const saveQr = async () => {
    if (savingQr) return
    const svg = qrRef.current?.querySelector('svg')
    if (!svg) return toast({ kind: 'error', title: 'QR code is not ready yet' })
    setSavingQr(true)
    try {
      const loadImg = (src: string) => new Promise<HTMLImageElement>((resolve, reject) => {
        const im = new Image(); im.onload = () => resolve(im); im.onerror = reject; im.src = src
      })
      const clone = svg.cloneNode(true) as SVGSVGElement
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
      clone.setAttribute('width', '620'); clone.setAttribute('height', '620')
      const svgUrl = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(clone)], { type: 'image/svg+xml;charset=utf-8' }))
      const qrImg = await loadImg(svgUrl)
      const logoImg = await loadImg('/icons/icon-512.png').catch(() => null)
      const W = 1080, H = 1350
      const canvas = document.createElement('canvas'); canvas.width = W; canvas.height = H
      const ctx = canvas.getContext('2d'); if (!ctx) throw new Error('canvas unavailable')
      const rr = (x: number, y: number, w: number, h: number, r: number) => {
        ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r)
        ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath()
      }
      // Background gradient + glows (brand violet -> indigo)
      const grad = ctx.createLinearGradient(0, 0, W, H)
      grad.addColorStop(0, '#6d28d9'); grad.addColorStop(0.55, '#7e22ce'); grad.addColorStop(1, '#3730a3')
      ctx.fillStyle = grad; ctx.fillRect(0, 0, W, H)
      const glow = (x: number, y: number, r: number, color: string) => {
        const g = ctx.createRadialGradient(x, y, 0, x, y, r)
        g.addColorStop(0, color); g.addColorStop(1, 'rgba(0,0,0,0)')
        ctx.fillStyle = g; ctx.fillRect(x - r, y - r, r * 2, r * 2)
      }
      glow(W - 60, 40, 420, 'rgba(34,211,238,0.35)')
      glow(40, H - 60, 420, 'rgba(217,70,239,0.30)')
      ctx.textAlign = 'center'
      const fit = (text: string, weight: number, size: number, maxW: number, family = 'system-ui, sans-serif') => {
        let sz = size
        ctx.font = `${weight} ${sz}px ${family}`
        while (ctx.measureText(text).width > maxW && sz > 20) { sz -= 2; ctx.font = `${weight} ${sz}px ${family}` }
        return sz
      }
      // Logo + brand
      const logoSize = 168, logoX = (W - logoSize) / 2, logoY = 84
      ctx.save(); rr(logoX, logoY, logoSize, logoSize, 44); ctx.clip()
      if (logoImg) ctx.drawImage(logoImg, logoX, logoY, logoSize, logoSize)
      else { ctx.fillStyle = 'rgba(255,255,255,0.16)'; ctx.fillRect(logoX, logoY, logoSize, logoSize)
        ctx.fillStyle = '#ffffff'; ctx.font = '800 96px system-ui, sans-serif'; ctx.fillText('N', W / 2, logoY + 122) }
      ctx.restore()
      ctx.strokeStyle = 'rgba(255,255,255,0.35)'; ctx.lineWidth = 2; rr(logoX, logoY, logoSize, logoSize, 44); ctx.stroke()
      ctx.fillStyle = '#ffffff'; fit('NovaWallet', 800, 72, 900); ctx.fillText('NovaWallet', W / 2, 348)
      ctx.fillStyle = 'rgba(255,255,255,0.85)'; fit('USDT Crypto Wallet · Staking · Loans · Rewards', 600, 30, 920)
      ctx.fillText('USDT Crypto Wallet · Staking · Loans · Rewards', W / 2, 398)
      // White card with QR + identity
      const cardX = 90, cardY = 448, cardW = W - 180, cardH = 700
      ctx.save(); ctx.shadowColor = 'rgba(0,0,0,0.35)'; ctx.shadowBlur = 48; ctx.shadowOffsetY = 18
      ctx.fillStyle = '#ffffff'; rr(cardX, cardY, cardW, cardH, 48); ctx.fill(); ctx.restore()
      ctx.drawImage(qrImg, (W - 500) / 2, cardY + 44, 500, 500) // quiet zone inside white card
      URL.revokeObjectURL(svgUrl)
      ctx.fillStyle = '#0f172a'; fit(user.name, 800, 46, cardW - 120); ctx.fillText(user.name, W / 2, cardY + 612)
      ctx.fillStyle = '#64748b'; fit('@' + user.username + '  ·  ' + user.id, 600, 30, cardW - 120)
      ctx.fillText('@' + user.username + '  ·  ' + user.id, W / 2, cardY + 658)
      // Scan hint + domain
      ctx.fillStyle = 'rgba(255,255,255,0.9)'; fit('Scan to pay me on NovaWallet', 700, 34, 920)
      ctx.fillText('Scan to pay me on NovaWallet', W / 2, 1222)
      ctx.fillStyle = '#ffffff'; fit('novawallet.pp.ua', 800, 54, 920); ctx.fillText('novawallet.pp.ua', W / 2, 1296)
      const a = document.createElement('a')
      a.href = canvas.toDataURL('image/png')
      a.download = 'novawallet-qr.png'
      document.body.appendChild(a); a.click(); a.remove()
      toast({ kind: 'success', title: 'QR card saved', body: 'Your NovaWallet QR card has been downloaded.' })
    } catch {
      toast({ kind: 'error', title: 'Could not save the QR card', body: 'Please try again, or screenshot the QR code instead.' })
    } finally { setSavingQr(false) }
  }
  return (
    <div className="flex flex-col min-h-[calc(100dvh-12.25rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] md:min-h-[calc(100dvh-13rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] lg:min-h-0">
      <PageHead title={t('receive_title')} sub={t('receive_sub')} />
      <Card className="p-6 text-center lg:max-w-xl lg:mx-auto w-full flex-1 flex flex-col">
        <div ref={qrRef} className="mx-auto w-[clamp(170px,25dvh,220px)] max-w-full rounded-3xl bg-white p-4 shadow-lg border border-slate-100 [&>svg]:block [&>svg]:w-full [&>svg]:h-auto">
          <QRCodeSVG value={payload} size={190} />
        </div>
        <p className="mt-4 font-extrabold text-lg">{user.name}</p>
        <p className="text-sm text-slate-500 dark:text-slate-400">@{user.username}</p>
        <div className="mt-4 flex-1 flex flex-col justify-center gap-2 text-left">
          {[['NovaWallet address', user.novaAddress || '—'], ['Payment ID (User ID)', user.id], ['Phone', user.phone]].map(([k, v]) => (
            <div key={k} className="flex items-center gap-2 rounded-2xl bg-slate-50 dark:bg-slate-800/70 px-4 py-3">
              <div className="flex-1 min-w-0"><p className="text-[11px] text-slate-500 dark:text-slate-400 uppercase font-bold">{k}</p><p className="font-mono text-sm break-all">{v}</p></div>
              {copiedKey === k && <span className="text-xs font-extrabold text-emerald-600 dark:text-emerald-400 shrink-0">Copied</span>}
              <button onClick={() => copy(v, k)} aria-label={'Copy ' + k} className="w-11 h-11 shrink-0 flex items-center justify-center rounded-xl bg-white dark:bg-slate-900 shadow">{copiedKey === k ? <Check size={16} className="text-emerald-600 dark:text-emerald-400" /> : <Copy size={15} />}</button>
            </div>
          ))}
        </div>
        <div className="flex gap-3 mt-4">
          <Btn variant="ghost" className="flex-1" onClick={() => { if (navigator.share) navigator.share({ title: 'Pay me on NovaWallet', text: payload }); else copy(payload, 'NovaWallet address') }}><Share2 size={16} /> Share</Btn>
          <Btn variant="ghost" className="flex-1" busy={savingQr} disabled={savingQr} onClick={saveQr}><Download size={16} /> {savingQr ? 'Saving…' : 'Save QR'}</Btn>
        </div>
      </Card>
      <h3 className="font-extrabold mt-6 mb-3">Incoming payments</h3>
      {incoming.length === 0 ? <Card className="pb-6"><Empty title="No incoming payments yet" body="Share your QR code or NovaWallet address to get paid." /><div className="text-center -mt-4"><Btn variant="outline" onClick={() => copy(payload, 'NovaWallet address')}>Copy my address</Btn></div></Card> : (
        <div className="space-y-2">{incoming.map(t => (
          <Card key={t.id} className="p-4 flex items-center gap-3">
            <div className="flex-1 min-w-0"><p className="font-bold break-words">{t.title}</p><p className="text-xs text-slate-500 dark:text-slate-400 break-all">{t.id} · {fmtDateTime(t.createdAt)}</p></div>
            <p className="font-extrabold text-emerald-600 dark:text-emerald-400 tabular-nums break-words text-right">+{fmtUSDT(t.amount / db.settings.bdtPerUsd)}</p><Badge tone={statusTone(t.status)}>{t.status}</Badge>
          </Card>))}
        </div>
      )}
    </div>
  )
}
export { PageHead, SuccessModal, ResultModal }
