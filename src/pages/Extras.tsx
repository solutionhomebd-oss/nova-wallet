import { useEffect, useId, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { ArrowLeftRight, Award, BadgePercent, Bell, CheckCircle2, Coins, Download, Globe, Monitor, Nfc, Share, Smartphone, Snowflake, Sparkles, Zap, Expand } from 'lucide-react'
import LogoMark from '../components/LogoMark'
import { useApp } from '../lib/store'
import { floorFee } from '../lib/api'
import { withdrawMethods, CRYPTO_NETWORK_LABELS } from '../lib/localPayments'
import { DEFAULT_AD_TASKS_PER_DAY, SPINS_PER_DAY, SCRATCH_PER_DAY } from '../lib/earn'
import { fmtPts, bdtToPtsDisplay, EarnHistory } from './EarnPages'
import { COIN_META, useMarket } from '../lib/market'
import { Badge, Btn, Card, Empty, FeatureOff, Input, MaxBtn, Modal, Select, TxDirIcon , StepBar, StepUpField, WizardNav } from '../components/ui'
import { byNewest, fmtDateTime, fmtUSDT, txAmountCls, txDirection, txSign, fmtUsdtBdt } from '../lib/utils'
import { PageHead, ResultModal, SuccessModal } from './Services'
import { useStepParam } from '../lib/stepNav'
import { promptInstall } from '../lib/install'

export function Level2GateModal({ open, onClose, feature }: { open: boolean; onClose: () => void; feature: string }) {
  const navigate = useNavigate()
  return (
    <Modal open={open} onClose={onClose} title="Level 2 required">
      <div className="text-center">
        <div className="w-16 h-16 mx-auto rounded-full bg-gradient-to-br from-violet-600 to-cyan-500 text-white flex items-center justify-center shadow-lg shadow-violet-600/30 mb-3"><Award size={30} /></div>
        <p className="font-extrabold text-lg">Upgrade to Level 2</p>
        <p className="text-sm text-slate-500 dark:text-slate-400 mt-1.5 leading-relaxed">{feature} is available on <b className="text-slate-700 dark:text-slate-200">Level 2</b> accounts and above. Your account is currently <b className="text-slate-700 dark:text-slate-200">Level 1</b>. Level 2 unlocks automatically — reach 82.64 USDT in total deposits or complete 50 referrals.</p>
      </div>
      <div className="flex gap-2.5 mt-5">
        <Btn variant="outline" className="flex-1 py-3.5" onClick={onClose}>Cancel</Btn>
        <Btn className="flex-1 py-3.5" onClick={() => { onClose(); navigate('/level') }}>See how to unlock</Btn>
      </div>
    </Modal>
  )
}


export function DirectWithdraw() {
  const { directWithdraw, db, user, walletOf, toast, t, currency, fmtMoney, toBDT, fromBDT, stepUp } = useApp()
  const navigate = useNavigate()
  const outMethods = withdrawMethods(currency)
  const [method, setMethod] = useState(''); const [amount, setAmount] = useState(''); const [dest, setDest] = useState(''); const [network, setNetwork] = useState('')
  const [gate, setGate] = useState(false)
  const [stepPw, setStepPw] = useState('')
  const [done, setDone] = useState(false); const [submitBusy, setSubmitBusy] = useState(false)
  const [lastTx, setLastTx] = useState<{ amount: number; method: string } | null>(null); const [errMsg, setErrMsg] = useState('')
  const amt = Number(amount) || 0
  const amtBDT = Math.round(toBDT(amt))
  // Step in ?step= so back returns to the previous step; review needs a
  // valid amount + destination (also blocks back-after-submit).
  const [dwStep, goDwStep, backDwStep, resetDwStep] = useStepParam(1, () => amtBDT >= 50 && !!dest.trim())
  const disc = db.levels.find(l => l.level === user?.level)?.feeDiscountPct ?? 0
  const effPct = db.settings.cashoutFeePct * (1 - disc / 100)
  const fee = floorFee(Math.round(amtBDT * effPct / 100)) // server floors any non-zero fee at ৳1
  const w = user ? walletOf(user.id) : null
  const mine = byNewest(db.txs.filter(x => x.userId === user?.id && x.category === 'direct_withdraw'))
  const activeOut = outMethods.includes(method) ? method : outMethods[0]
  const isCrypto = activeOut === 'Crypto Wallet'
  const activeNetwork = CRYPTO_NETWORK_LABELS.includes(network) ? network : CRYPTO_NETWORK_LABELS[0]
  const fullMethod = isCrypto ? 'Crypto Wallet · ' + activeNetwork : activeOut
  const destLabel = !isCrypto ? 'Destination account / number / address' : activeNetwork === 'Binance Pay' ? 'Binance Pay ID / email' : 'Wallet address'
  const submit = async () => {
    if (submitBusy) return
    if (!amtBDT || amtBDT < 50) return toast({ kind: 'error', title: 'Minimum payment is ' + fmtMoney(50) })
    if (!dest.trim()) return toast({ kind: 'error', title: 'Enter the destination account' })
    if (user && user.level < 2) return setGate(true)
    setSubmitBusy(true)
    try {
    const suThD = db.settings.stepUpThresholdBdt ?? 0
    if (suThD && amtBDT > suThD) {
      if (!stepPw) return setErrMsg('This withdrawal is above ' + fmtMoney(suThD) + ' — enter your account password for the extra verification.')
      const se = await stepUp(stepPw); if (se) return setErrMsg(se); setStepPw('')
    }
    const err = await directWithdraw({ method: fullMethod, amount: amtBDT, destination: dest.trim() })
    if (err) return setErrMsg(err)
    setLastTx({ amount: amtBDT, method: fullMethod }); setDone(true); setAmount(''); resetDwStep()
    toast({ kind: 'success', title: 'Payment completed', body: 'Money sent instantly — no admin review needed.' })
    } finally { setSubmitBusy(false) }
  }
  if (!user) return null
  if (db.settings.features?.withdrawals === false) return (
    <div>
      <PageHead title="Payment" sub="Instant · No PIN needed · Level 2" />
      <FeatureOff label="Payment" />
    </div>
  )
  return (
    <div>
      <PageHead title="Payment" sub={`Instant · No PIN needed · Level 2 · ${t('available')} (cash): ${fmtMoney(w?.available ?? 0)}${(w?.holdings.USDT ?? 0) > 0 ? ` · Incl. USDT: ${fmtMoney((w?.available ?? 0) + (w?.holdings.USDT ?? 0) * db.settings.bdtPerUsd)}` : ''}`} />
      {user.level < 2 && (
        <div className="rounded-2xl border border-amber-300/70 bg-amber-50 dark:bg-amber-500/10 p-4 mb-4 flex items-center gap-3">
          <Award size={20} className="text-amber-600 dark:text-amber-400 shrink-0" />
          <p className="text-xs font-semibold text-amber-700 dark:text-amber-300 flex-1">Payment needs Level 2. It unlocks automatically at 82.64 USDT in total deposits or 50 referrals.</p>
          <Btn variant="outline" onClick={() => navigate('/level')}>Unlock</Btn>
        </div>
      )}
      <Card className="p-5 lg:max-w-xl lg:mx-auto">
        <StepBar steps={['Details', 'Review']} current={dwStep} />
        {dwStep === 0 ? (
        <div className="space-y-4 anim-fade-up">
        <Select label="Payment method" value={activeOut} onChange={(e: any) => setMethod(e.target.value)}>{outMethods.map(m => <option key={m}>{m}</option>)}</Select>
        {isCrypto && <Select label="Crypto network / transfer system" value={activeNetwork} onChange={(e: any) => setNetwork(e.target.value)}>{CRYPTO_NETWORK_LABELS.map(n => <option key={n}>{n}</option>)}</Select>}
        <div className="relative">
          <Input label={`Amount (${currency})`} type="number" inputMode="decimal" className="pr-20" value={amount} onChange={e => setAmount(e.target.value)} />
          <MaxBtn onClick={() => setAmount(String(Math.round(fromBDT(w?.available ?? 0) * 100) / 100))} />
        </div>
        <Input label={destLabel} value={dest} autoCapitalize="off" autoCorrect="off" spellCheck={false} autoComplete="off" onChange={e => setDest(e.target.value)} />
        {amount !== '' && amtBDT + fee > (w?.available ?? 0) && <p className="-mt-2 text-xs font-semibold text-rose-600 dark:text-rose-400">Amount + fee is more than your available balance of {fmtMoney(w?.available ?? 0)}.</p>}
        {dest.trim() && dest.trim().length < 6 && <p className="-mt-2 text-xs font-semibold text-amber-600 dark:text-amber-400">That destination looks too short — double-check it before continuing.</p>}
        <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-1.5 text-sm tabular-nums">
          <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Payment fee ({Number(effPct.toFixed(2))}%)</span><span className="font-bold">{fmtMoney(fee)}</span></div>
          <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Recipient receives</span><span className="font-bold text-emerald-600 dark:text-emerald-400">{fmtMoney(Math.max(amtBDT - fee, 0))}</span></div>
          <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Speed</span><span className="font-bold text-emerald-600 dark:text-emerald-400">⚡ Instant</span></div>
          <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">PIN / password</span><span className="font-bold text-emerald-600 dark:text-emerald-400">Not required</span></div>
          <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Account level</span><span className="font-bold">Level 2+</span></div>
        </div>
        <WizardNav nextLabel="Review payment" onNext={() => {
          if (!amtBDT || amtBDT < 50) return toast({ kind: 'error', title: 'Minimum payment is ' + fmtMoney(50) })
          if (!dest.trim()) return toast({ kind: 'error', title: 'Enter the destination account' })
          if (user && user.level < 2) return setGate(true)
          goDwStep(1)
        }} />
        </div>
        ) : (
        <div className="space-y-4 anim-fade-up">
          <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-1.5 text-sm tabular-nums">
            <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Method</span><span className="font-bold">{fullMethod}</span></div>
            <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Destination</span><span className="font-bold text-right break-all">{dest}</span></div>
            <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Amount</span><span className="font-extrabold">{fmtMoney(amtBDT)}</span></div>
            <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Fee ({Number(effPct.toFixed(2))}%)</span><span className="font-bold">{fmtMoney(fee)}</span></div>
            <div className="flex justify-between border-t border-slate-200 dark:border-slate-700 pt-2"><span className="text-slate-500 dark:text-slate-400">Recipient receives</span><span className="font-extrabold text-emerald-600 dark:text-emerald-400">{fmtMoney(Math.max(amtBDT - fee, 0))}</span></div>
          </div>
          <div className="rounded-2xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200/70 dark:border-amber-500/25 p-4 text-sm"><b>⚡ Instant and final.</b> Payments are sent immediately with no PIN and no review — double-check the destination before confirming.</div>
          <StepUpField amountBdt={amtBDT} value={stepPw} onChange={setStepPw} />
          <WizardNav onBack={backDwStep} nextLabel={submitBusy ? 'Paying…' : 'Confirm — Pay now'} nextBusy={submitBusy} nextDisabled={submitBusy} onNext={submit} />
        </div>
        )}
      </Card>
      <h3 className="font-extrabold mt-6 mb-3">Payment history</h3>
      {mine.length === 0 ? <Card className="pb-6"><Empty title="No payments yet" body="Instant payments you send will appear here." /><div className="text-center -mt-4"><Btn variant="outline" onClick={() => navigate('/add')}>{t('act_add')}</Btn></div></Card> : (
        <div className="space-y-2">{mine.map(x => (
          <Card key={x.id} className="p-4 flex items-center gap-3"><TxDirIcon dir={txDirection(x.category, x.amount)} /><div className="flex-1 min-w-0"><p className="font-bold break-words">{x.title}</p><p className="text-xs text-slate-500 dark:text-slate-400 break-all">{x.id} · {fmtDateTime(x.createdAt)}</p></div><div className="text-right shrink-0"><p className={`font-bold tabular-nums break-words ${txAmountCls(txDirection(x.category, x.amount))}`}>{txSign(txDirection(x.category, x.amount))}{fmtMoney(Math.abs(x.amount))}</p><Badge tone="green">completed</Badge></div></Card>
        ))}</div>
      )}
      <Level2GateModal open={gate} onClose={() => setGate(false)} feature="Payment" />
      <SuccessModal open={done} onClose={() => setDone(false)} title="Payment completed ⚡"
        rows={lastTx ? [['Amount', fmtMoney(lastTx?.amount ?? 0)], ['Method', lastTx?.method ?? ''], ['Speed', 'Instant'], ['Status', 'Completed']] : []} />
      <ResultModal open={!!errMsg} onClose={() => setErrMsg('')} kind="error" title="Payment failed" body={errMsg} />
    </div>
  )
}

const PLANS = [
  { days: 0, apy: 5, label: 'Flexible', note: 'Withdraw anytime' },
  { days: 30, apy: 8, label: '30 days', note: 'Short term' },
  { days: 90, apy: 12, label: '90 days', note: 'Best value' },
  { days: 180, apy: 16, label: '180 days', note: 'Max return' },
]
export function EarnPage() {
  const { user, db, earnInfo, convertPoints, toast, t, refreshServer } = useApp()
  // Earn state is DB-synced: pull server truth on open so points and
  // claimed states are never the stale local copy after a refresh.
  useEffect(() => { refreshServer() }, []) // eslint-disable-line react-hooks/exhaustive-deps
  const [converting, setConverting] = useState(false)
  if (!user) return null
  const einfo = earnInfo()
  const pts = einfo.points ?? 0
  const perUsd = einfo.pointsPerUsd ?? 1000
  const minConvert = einfo.minConvertPts ?? 1000
  const ptsOf = (bdt: number) => fmtPts(bdtToPtsDisplay(bdt, db.settings.bdtPerUsd, perUsd))
  const convert = async () => {
    if (converting) return
    setConverting(true)
    const r = await convertPoints().finally(() => setConverting(false))
    if (r.err) return toast({ kind: 'error', title: r.err })
    toast({ kind: 'success', title: '🎉 ' + fmtPts(r.points ?? 0) + ' → ' + (r.amountUsdt ?? 0).toFixed(2) + ' USDT', body: t('earn_converted') })
  }
  const todayL = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dhaka' })
  const promoOpen = (einfo.promoTasks ?? []).filter(x => !x.claimed)
  const promoClaimable = promoOpen.filter(x => x.eligible).length
  const dailyTasks = einfo.dailyTasks ?? []
  const dailyClaimable = dailyTasks.filter(x => x.eligible && !x.claimed).length
  const dailyDone = dailyTasks.filter(x => x.claimed).length
  const adLeft = einfo.adTasks?.left ?? Math.max(DEFAULT_AD_TASKS_PER_DAY - einfo.ads, 0)
  const tasksOpen = promoOpen.length + dailyTasks.filter(x => !x.claimed).length + adLeft
  const tasksClaimable = promoClaimable + dailyClaimable
  const dailyOptions = [
    { to: '/earn/checkin', icon: '📅', title: 'Daily Check-in', sub: 'Up to ' + ptsOf(50) + ' a day', badge: einfo.lastCheckin === todayL ? '✓ Claimed' : 'Claim now' },
    { to: '/earn/quiz', icon: '🧠', title: 'Daily Quiz', sub: 'Answer 10 questions, earn per correct', badge: einfo.quizDay === todayL ? '✓ Played' : 'Play now' },
    { to: '/earn/scratch', icon: '🎫', title: 'Scratch Card', sub: 'Win up to ' + ptsOf(50), badge: Math.max(SCRATCH_PER_DAY - einfo.scratches, 0) + ' cards left' },
    { to: '/earn/ads', icon: '📺', title: 'View Ads', sub: fmtPts(einfo.adTasks?.rewardPts ?? 50) + ' per ad', badge: (einfo.adTasks?.left ?? Math.max(DEFAULT_AD_TASKS_PER_DAY - einfo.ads, 0)) + ' left today' },
    { to: '/earn/spin', icon: '🎡', title: 'Spin Wheel', sub: 'Win up to ' + ptsOf(50), badge: Math.max(SPINS_PER_DAY - einfo.spins, 0) + ' spins left' },
    { to: '/earn/tasks', icon: '✅', title: 'Complete Tasks', sub: tasksClaimable > 0 ? tasksClaimable + ' ready to claim' : 'Verified · Daily ' + dailyDone + '/' + dailyTasks.length + ' · Ads ' + adLeft + ' left', badge: tasksOpen + ' open' },
  ]
  return (
    <div>
      <PageHead title="Earn" sub={'Earn points every day — ' + perUsd.toLocaleString('en-US') + ' ' + t('earn_how_points')} />
      {/* Points balance + convert */}
      <Card className="p-5 mb-4 !bg-gradient-to-br from-violet-600/10 to-cyan-500/10 !border-violet-200/60 dark:!border-violet-500/20">
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div className="min-w-0">
            <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">⭐ {t('earn_points_balance')}</p>
            <p className="text-3xl font-extrabold tabular-nums mt-1">{fmtPts(pts)}</p>
            <p className="text-xs font-bold text-slate-500 dark:text-slate-400 mt-0.5">≈ {(pts / perUsd).toFixed(2)} USDT · {t('earn_convert_min')} {fmtPts(minConvert)}</p>
          </div>
          <div className="text-right shrink-0">
            <p className="text-lg font-extrabold">🔥 {einfo.streak}</p>
            <p className="text-[11px] font-bold text-slate-500 dark:text-slate-400">{t('earn_streak')}</p>
            <span className={`inline-block mt-1.5 text-[11px] font-extrabold px-2 py-0.5 rounded-full ${einfo.fullRate ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'}`}>{einfo.fullRate ? t('earn_full_rate') : t('earn_reduced_rate') + ' ' + (einfo.reducedRatePct ?? 25) + '%'}</span>
          </div>
        </div>
        <div className="mt-4">
          <div className="h-2.5 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden" role="progressbar" aria-valuemin={0} aria-valuemax={minConvert} aria-valuenow={Math.min(pts, minConvert)} aria-label={t('earn_convert')}>
            <div className="h-full rounded-full bg-gradient-to-r from-violet-600 to-cyan-500 transition-all" style={{ width: Math.min(100, pts / Math.max(1, minConvert) * 100) + '%' }} />
          </div>
          <p className="text-[11px] font-bold text-slate-500 dark:text-slate-400 mt-1.5 tabular-nums">{fmtPts(Math.min(pts, minConvert))} / {fmtPts(minConvert)} {t('earn_progress_to')}</p>
        </div>
        <Btn className="w-full py-3.5 mt-4" busy={converting} disabled={converting || !einfo.canConvert} onClick={convert}>{converting ? t('earn_converting') : t('earn_convert') + (pts >= minConvert ? ' · ' + fmtPts(pts) + ' → ' + (pts / perUsd).toFixed(2) + ' USDT' : '')}</Btn>
        {!einfo.fullRate && (
          <div className="mt-3 rounded-2xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200/70 dark:border-amber-500/25 p-3.5 flex items-center gap-3 flex-wrap">
            <p className="text-xs font-semibold flex-1 min-w-[200px]">{t('earn_reduced_note')}</p>
            <Link to="/add" className="inline-flex items-center min-h-[44px] px-4 rounded-2xl bg-gradient-to-r from-violet-600 to-indigo-600 text-white text-sm font-semibold">{t('earn_deposit_cta')}</Link>
          </div>
        )}
        {einfo.pool && (
          <p className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 mt-3 tabular-nums">{einfo.pool.exhausted ? '⏸ ' + t('earn_pool_done') : '🎁 ' + t('earn_pool') + ': ' + fmtPts(einfo.pool.remainingPts) + ' ' + t('earn_pool_left')}</p>
        )}
      </Card>
      {/* Weekly lucky draw */}
      {einfo.draw && (() => {
        const d = einfo.draw
        const done = Math.min(d.weekCheckins, d.minDays)
        const left = Math.max(0, d.minDays - d.weekCheckins)
        const checked = new Set((d.checkinDays ?? []).map(x => (new Date(x + 'T00:00:00Z').getUTCDay() + 6) % 7))
        const dayLabels = ['M', 'T', 'W', 'T', 'F', 'S', 'S']
        const nextAt = d.nextDrawAt ? new Date(d.nextDrawAt) : null
        return (
        <Card className="p-5 mb-6 !bg-gradient-to-br from-amber-500/10 to-violet-600/10 !border-amber-200/60 dark:!border-amber-500/20">
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div className="min-w-0">
              <p className="font-extrabold">🏆 {t('earn_draw_title')}</p>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">{t('earn_draw_need')} {d.minDays} {t('earn_draw_days')}</p>
            </div>
            <div className="text-right shrink-0">
              <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">{t('earn_draw_prize')}</p>
              <p className="text-xl font-extrabold text-emerald-600 dark:text-emerald-400 tabular-nums">{fmtPts(d.prizePts)}</p>
            </div>
          </div>
          <div className="mt-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[11px] font-bold text-slate-500 dark:text-slate-400">{t('earn_draw_progress')}</p>
              <p className="text-[11px] font-extrabold tabular-nums">{done}/{d.minDays} ✓</p>
            </div>
            <div className="h-2.5 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden mt-1.5" role="progressbar" aria-valuemin={0} aria-valuemax={d.minDays} aria-valuenow={done} aria-label={t('earn_draw_title')}>
              <div className="h-full rounded-full bg-gradient-to-r from-amber-500 to-violet-600 transition-all" style={{ width: Math.min(100, d.weekCheckins / Math.max(1, d.minDays) * 100) + '%' }} />
            </div>
            <div className="flex items-center gap-1.5 mt-3" aria-hidden>
              {dayLabels.map((l, i) => (
                <span key={i} className={`flex-1 h-8 rounded-xl flex items-center justify-center text-[11px] font-extrabold ${checked.has(i) ? 'bg-emerald-500 text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-400 dark:text-slate-500'}`}>{checked.has(i) ? '✓' : l}</span>
              ))}
            </div>
          </div>
          <div className="mt-3.5 flex items-center gap-2 flex-wrap">
            {d.eligible
              ? <span className="text-[11px] font-extrabold px-2.5 py-1 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">✓ {t('earn_draw_entered')}</span>
              : <span className="text-[11px] font-extrabold px-2.5 py-1 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 tabular-nums">{left} {t('earn_draw_more')}</span>}
            {nextAt && !isNaN(nextAt.getTime()) && <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">🗓 {t('earn_draw_next')}: {nextAt.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}</span>}
          </div>
          {d.lastWinner && <p className="text-xs font-bold mt-3 pt-3 border-t border-slate-200/70 dark:border-slate-700/60">👑 {t('earn_draw_last')}: {d.lastWinner.name} · <span className="text-emerald-600 dark:text-emerald-400 tabular-nums">{fmtPts(d.lastWinner.prizePts)}</span></p>}
        </Card>
        )
      })()}
      <h3 className="font-extrabold mb-3">{t('earn_daily_title')}</h3>
      <div className="grid grid-cols-2 lg:grid-cols-3 gap-2.5 mb-6">
        {dailyOptions.map(o => (
          <Link key={o.to} to={o.to} className="block">
            <Card className="p-4 h-full hover:border-violet-400 transition">
              <span className="text-2xl">{o.icon}</span>
              <p className="font-extrabold text-sm mt-1.5">{o.title}</p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">{o.sub}</p>
              <span className="inline-block mt-2 text-[11px] font-extrabold px-2 py-0.5 rounded-full bg-violet-50 dark:bg-violet-500/10 text-violet-600 dark:text-violet-300">{o.badge}</span>
            </Card>
          </Link>
        ))}
      </div>
      <EarnHistory />
    </div>
  )
}

export function StakingPage() {
  const { user, db, walletOf, stake, unstake, toast, addTicket, replyTicket } = useApp()
  const [amount, setAmount] = useState(''); const [plan, setPlan] = useState(1)
  const [relReq, setRelReq] = useState<any>(null); const [relMsg, setRelMsg] = useState(''); const [okModal, setOkModal] = useState<{ title: string; rows: [string, string][] } | null>(null); const [errMsg, setErrMsg] = useState('')
  const [stakeBusy, setStakeBusy] = useState(false); const [unstakingId, setUnstakingId] = useState<string | null>(null); const [unstakeReq, setUnstakeReq] = useState<any>(null)
  if (!user) return null
  const usd = (bdt: number) => fmtUsdtBdt(bdt, db.settings.bdtPerUsd)
  const w = walletOf(user.id)
  const availUsd = w.available / db.settings.bdtPerUsd + (w.holdings.USDT ?? 0)
  const amt = Number(amount) || 0
  const amtBDT = Math.round(amt * db.settings.bdtPerUsd)
  const myStakes = byNewest(db.stakes.filter(s => s.userId === user.id))
  const accrued = (s: typeof myStakes[number]) => Math.round(s.amount * s.apy / 100 * Math.max(0, (Date.now() - new Date(s.startAt).getTime()) / 86_400_000) / 365)
  const unlockAt = (s: typeof myStakes[number]) => new Date(s.startAt).getTime() + s.termDays * 86_400_000
  const isLocked = (s: typeof myStakes[number]) => s.termDays > 0 && Date.now() < unlockAt(s)
  const fmtDay = (ts: number) => new Date(ts).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
  const openRelease = (s: typeof myStakes[number]) => {
    setRelReq(s)
    setRelMsg('Hello, please release my stake early.\\n\\nStake: ' + usd(s.amount) + ' · ' + s.apy + '% APY · ' + s.termDays + '-day plan\\nStarted: ' + fmtDay(new Date(s.startAt).getTime()) + ' · Unlocks: ' + fmtDay(unlockAt(s)) + '\\n\\nReason: ')
  }
  const sendRelease = () => {
    if (!relReq || !relMsg.trim()) return
    const open = db.tickets.find(t => t.userId === user.id && t.status !== 'resolved')
    if (open) replyTicket(open.id, relMsg.trim(), 'user')
    else addTicket('Early stake release request', relMsg.trim())
    setRelReq(null); setRelMsg('')
    toast({ kind: 'success', title: 'Request sent to Support', body: 'Support can release this stake early from your account. You will be notified when they reply.' })
  }
  // Stat tiles: no USDT suffix (label carries it), fewer decimals above
  // 10k, clamped size — money never truncates.
  const statUsd = (u: number) => Math.abs(u) >= 10000
    ? Math.round(u).toLocaleString('en-US')
    : u.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  const statCls = 'font-extrabold mt-1 tabular-nums break-words leading-tight text-[clamp(0.95rem,4.5vw,1.125rem)]'
  const totalStaked = myStakes.filter(s => s.status === 'active').reduce((a, s) => a + s.amount, 0)
  const totalEarned = myStakes.filter(s => s.status === 'active').reduce((a, s) => a + accrued(s), 0)
  const submit = async () => {
    if (stakeBusy) return
    if (!amt || amt < 1) return toast({ kind: 'error', title: 'Minimum stake is $1.00' })
    setStakeBusy(true)
    const err = await stake(amtBDT, PLANS[plan].apy, PLANS[plan].days).finally(() => setStakeBusy(false))
    if (err) return setErrMsg(err)
    setAmount(''); setOkModal({ title: 'Staked successfully ✓', rows: [['Amount', fmtUSDT(amt)], ['Plan', PLANS[plan].label + ' · ' + PLANS[plan].apy + '% APY'], ['Status', 'Active — earning daily']] })
  }
  return (
    <div>
      <PageHead title="Staking" sub="Stake USDT and earn daily interest. Unstake anytime (flexible) or at term." />
      <div className="grid grid-cols-3 gap-2 sm:gap-3 mb-4 lg:max-w-xl lg:mx-auto">
        <Card className="p-3 sm:p-4 text-center min-w-0"><p className="text-[10px] sm:text-[11px] leading-tight break-words text-slate-500 dark:text-slate-400 uppercase font-bold">Available (USDT)</p><p className={statCls}>{statUsd(availUsd)}</p></Card>
        <Card className="p-3 sm:p-4 text-center min-w-0"><p className="text-[10px] sm:text-[11px] leading-tight break-words text-slate-500 dark:text-slate-400 uppercase font-bold">Staked (USDT)</p><p className={statCls + ' text-violet-600 dark:text-violet-300'}>{statUsd(totalStaked / db.settings.bdtPerUsd)}</p></Card>
        <Card className="p-3 sm:p-4 text-center min-w-0"><p className="text-[10px] sm:text-[11px] leading-tight break-words text-slate-500 dark:text-slate-400 uppercase font-bold">Earned (USDT)</p><p className={statCls + ' text-emerald-600 dark:text-emerald-400'}>{statUsd(totalEarned / db.settings.bdtPerUsd)}</p></Card>
      </div>
      <Card className="p-5 space-y-4 lg:max-w-xl lg:mx-auto">
        <h3 className="font-extrabold">Choose a plan</h3>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
          {PLANS.map((p, i) => (
            <button key={p.label} aria-pressed={plan === i} onClick={() => setPlan(i)} className={`rounded-2xl border-2 p-3.5 text-left ${plan === i ? 'border-violet-500 bg-violet-50 dark:bg-violet-500/10' : 'border-slate-200/80 dark:border-slate-700/70 bg-slate-50/60 dark:bg-slate-800/50'}`}>
              <p className="font-extrabold text-lg text-violet-600 dark:text-violet-300">{p.apy}% <span className="text-xs">APY</span></p>
              <p className="font-bold text-sm">{p.label}</p><p className="text-[11px] text-slate-500 dark:text-slate-400">{p.note}</p>
            </button>
          ))}
        </div>
        <div className="relative">
          <Input label="Amount (USDT)" type="number" inputMode="decimal" autoComplete="off" className="pr-20" placeholder="e.g. 100" value={amount} onChange={e => setAmount(e.target.value)} />
          <MaxBtn onClick={() => setAmount(String(Math.floor(availUsd * 100) / 100))} />
        </div>
        {amt > availUsd && <p className="-mt-2 text-xs font-semibold text-rose-600 dark:text-rose-400">More than your available balance of {fmtUSDT(availUsd)}.</p>}
        {amt > 0 && (
          <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-1.5 text-sm tabular-nums">
            <div className="flex justify-between gap-3"><span className="text-slate-500 dark:text-slate-400">Plan</span><span className="font-bold text-right">{PLANS[plan].label} · {PLANS[plan].apy}% APY</span></div>
            <div className="flex justify-between gap-3"><span className="text-slate-500 dark:text-slate-400">{PLANS[plan].days > 0 ? 'Interest at maturity' : 'Projected yearly earning'}</span><span className="font-bold text-emerald-600 dark:text-emerald-400">{fmtUSDT(amt * PLANS[plan].apy / 100 * (PLANS[plan].days > 0 ? PLANS[plan].days / 365 : 1))}</span></div>
            <div className="flex justify-between gap-3"><span className="text-slate-500 dark:text-slate-400">Total return{PLANS[plan].days > 0 ? ' at maturity' : ' after 1 year'}</span><span className="font-extrabold">{fmtUSDT(amt + amt * PLANS[plan].apy / 100 * (PLANS[plan].days > 0 ? PLANS[plan].days / 365 : 1))}</span></div>
            <div className="flex justify-between gap-3"><span className="text-slate-500 dark:text-slate-400">Maturity date</span><span className="font-bold">{PLANS[plan].days > 0 ? fmtDay(Date.now() + PLANS[plan].days * 86_400_000) : 'Flexible — unstake anytime'}</span></div>
          </div>
        )}
        {PLANS[plan].days > 0 && <p className="text-xs font-semibold text-amber-600 dark:text-amber-400">🔒 This is a fixed-term plan — it locks until {fmtDay(Date.now() + PLANS[plan].days * 86_400_000)}. Only the Flexible plan can be unstaked anytime; early release is possible via Support.</p>}
        <Btn className="w-full py-3.5" busy={stakeBusy} disabled={stakeBusy || amt > availUsd} onClick={submit}>{stakeBusy ? 'Staking…' : 'Stake now'}</Btn>
      </Card>
      <h3 className="font-extrabold mt-6 mb-3">My stakes</h3>
      {myStakes.length === 0 ? <Card className="pb-6"><Empty title="No stakes yet" body="Pick a plan above to start earning." /><div className="text-center -mt-4"><Btn variant="outline" onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}>Stake now</Btn></div></Card> : (
        <div className="space-y-2">{myStakes.map(s => (
          <Card key={s.id} className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex-1 min-w-0"><p className="font-bold break-words tabular-nums">{usd(s.amount)} · {s.apy}% APY</p>
                <p className="text-xs text-slate-500 dark:text-slate-400">{s.termDays === 0 ? 'Flexible' : s.termDays + ' days'} · started {fmtDateTime(s.startAt)} · earned so far <b className="text-emerald-600 dark:text-emerald-400">{usd(accrued(s))}</b></p></div>
              {s.status !== 'active' ? <Badge tone="slate">closed</Badge>
                : isLocked(s)
                  ? <div className="flex flex-col items-end gap-1.5 shrink-0">
                      <span className="text-[11px] font-extrabold text-amber-600 dark:text-amber-400">🔒 Locked until {fmtDay(unlockAt(s))}</span>
                      <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">{Math.ceil((unlockAt(s) - Date.now()) / 86_400_000)} days left</span>
                      <Btn variant="outline"  onClick={() => openRelease(s)}>Request early release</Btn>
                    </div>
                  : <Btn variant="outline" busy={unstakingId === s.id} disabled={unstakingId === s.id} onClick={() => setUnstakeReq(s)}>{unstakingId === s.id ? 'Unstaking…' : 'Unstake'}</Btn>}
            </div>
          </Card>
        ))}</div>
      )}
      <SuccessModal open={!!okModal} onClose={() => setOkModal(null)} title={okModal?.title ?? ''} rows={okModal?.rows ?? []} />
      <ResultModal open={!!errMsg} onClose={() => setErrMsg('')} kind="error" title="That didn't work" body={errMsg} />
      <Modal open={!!unstakeReq} onClose={() => setUnstakeReq(null)} title="Confirm unstake">
        {unstakeReq && (
          <div className="space-y-4">
            <p className="text-sm text-slate-500 dark:text-slate-400 leading-relaxed">Unstaking returns your principal plus the interest earned so far to your available balance, and stops this stake from earning.</p>
            <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-1.5 text-sm tabular-nums">
              <div className="flex justify-between gap-3"><span className="text-slate-500 dark:text-slate-400">Principal</span><span className="font-bold">{usd(unstakeReq.amount)}</span></div>
              <div className="flex justify-between gap-3"><span className="text-slate-500 dark:text-slate-400">Interest earned</span><span className="font-bold text-emerald-600 dark:text-emerald-400">{usd(accrued(unstakeReq))}</span></div>
              <div className="flex justify-between gap-3 border-t border-slate-200 dark:border-slate-700 pt-2"><span className="text-slate-500 dark:text-slate-400">Returned to balance</span><span className="font-extrabold">{usd(unstakeReq.amount + accrued(unstakeReq))}</span></div>
            </div>
            <Btn className="w-full py-3.5" busy={unstakingId === unstakeReq.id} disabled={!!unstakingId} onClick={async () => { if (unstakingId) return; const req = unstakeReq; setUnstakingId(req.id); const back = req.amount + accrued(req); const e = await unstake(req.id).finally(() => setUnstakingId(null)); setUnstakeReq(null); if (e) setErrMsg(e); else setOkModal({ title: 'Unstaked ✓', rows: [['Returned to balance', usd(back)], ['Principal', usd(req.amount)], ['Interest earned', usd(accrued(req))], ['Status', 'Completed']] }) }}>{unstakingId ? 'Unstaking…' : 'Confirm unstake'}</Btn>
            <Btn variant="ghost" className="w-full" disabled={!!unstakingId} onClick={() => setUnstakeReq(null)}>Keep staking</Btn>
          </div>
        )}
      </Modal>
      <Modal open={!!relReq} onClose={() => setRelReq(null)} title="Request early release">
        {relReq && (
          <div className="space-y-4">
            <p className="text-sm text-slate-500 dark:text-slate-400 leading-relaxed">This <b>{relReq.termDays}-day plan</b> is locked until <b>{fmtDay(unlockAt(relReq))}</b> — fixed-term stakes can't be unstaked early by yourself. If you need the money sooner, message Support below and an admin can release it for you.</p>
            <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-3.5 text-sm flex justify-between gap-3"><span className="font-semibold">Stake</span><b>{usd(relReq.amount)} · {relReq.apy}% APY</b></div>
            <label className="block">
              <span className="block text-xs font-semibold text-slate-500 dark:text-slate-400 mb-1.5 uppercase tracking-wide">Message to Support</span>
              <textarea value={relMsg} onChange={e => setRelMsg(e.target.value)} rows={6} className="w-full rounded-2xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800/70 px-4 py-3 text-[15px] outline-none focus:ring-2 focus:ring-violet-500 resize-none" />
            </label>
            <Btn className="w-full py-3.5" disabled={!relMsg.trim()} onClick={sendRelease}>Send to Support</Btn>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 text-center">Goes to your Support chat — replies arrive there and as a notification.</p>
          </div>
        )}
      </Modal>
    </div>
  )
}

export function SwapPage() {
  const { user, db, walletOf, swap, toast } = useApp()
  const { coins } = useMarket()
  const [from, setFrom] = useState('USDT'); const [to, setTo] = useState('BTC'); const [amount, setAmount] = useState(''); const [receiveAmt, setReceiveAmt] = useState(''); const [okModal, setOkModal] = useState<{ title: string; rows: [string, string][] } | null>(null); const [errMsg, setErrMsg] = useState(''); const [swapBusy, setSwapBusy] = useState(false)
  if (!user) return null
  const w = walletOf(user.id)
  const prices = useMemo(() => Object.fromEntries(coins.map(c => [c.symbol, c.priceUsd])), [coins])
  const priceOf = (sym: string) => sym === 'USDT' ? 1 : (prices[sym] ?? 0)
  const amt = Number(amount) || 0
  const usdGross = amt * priceOf(from)
  const dpOf = (sym: string) => sym === 'USDT' ? 2 : 6
  const fmtIn = (v: number, sym: string) => String(Math.round(v * 10 ** dpOf(sym)) / 10 ** dpOf(sym))
  const onFromAmt = (v: string) => { setAmount(v); const a = Number(v) || 0; setReceiveAmt(v && priceOf(to) ? fmtIn(a * priceOf(from) * 0.995 / priceOf(to), to) : '') }
  const onReceiveAmt = (v: string) => { setReceiveAmt(v); const r = Number(v) || 0; setAmount(v && priceOf(from) ? fmtIn(r * priceOf(to) / 0.995 / priceOf(from), from) : '') }
  const spendableUSDT = (w.holdings.USDT ?? 0) + w.available / db.settings.bdtPerUsd
  const balanceOf = (sym: string) => sym === 'BDT' ? w.available : sym === 'USDT' ? spendableUSDT : (w.holdings[sym] ?? 0)
  const assets = ['USDT', ...Object.keys(COIN_META).filter(s => s !== 'USDT')]
  const fmtAmt = (sym: string, v: number) => sym === 'USDT' ? v.toFixed(2) + ' USDT' : v.toFixed(6) + ' ' + sym
  const submit = async () => {
    if (swapBusy) return
    if (!amt) return toast({ kind: 'error', title: 'Enter an amount' })
    if (amt > balanceOf(from)) return toast({ kind: 'error', title: 'More than your ' + from + ' balance of ' + fmtAmt(from, balanceOf(from)) })
    setSwapBusy(true)
    const err = await swap(from, to, amt, prices).finally(() => setSwapBusy(false))
    if (err) return setErrMsg(err)
    setOkModal({ title: 'Swap completed ✓', rows: [['You swapped', fmtAmt(from, amt)], ['You receive (approx.)', fmtAmt(to, Number(receiveAmt) || 0)], ['Swap fee (0.5%)', fmtUSDT(usdGross * 0.005)], ['Status', 'Completed']] })
    setAmount(''); setReceiveAmt('')
  }
  return (
    <div>
      <PageHead title="Swap" sub="Instantly exchange USDT and crypto at live prices · 0.5% swap fee." />
      <Card className="p-5 space-y-4 lg:max-w-xl lg:mx-auto">
        <div>
          <Select label="From" value={from} onChange={(e: any) => { setFrom(e.target.value); if (e.target.value === to) setTo(from); setAmount(''); setReceiveAmt('') }}>{assets.map(a => <option key={a} value={a}>{a} — balance {fmtAmt(a, balanceOf(a))}</option>)}</Select>
          <div className="relative">
            <Input className="mt-3 pr-20" type="number" inputMode="decimal" placeholder="0.00" value={amount} onChange={e => onFromAmt(e.target.value)} />
            <MaxBtn onClick={() => onFromAmt(fmtIn(balanceOf(from), from))} />
          </div>
          {from === 'USDT' && w.available > 0 && <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1.5">Includes {fmtUSDT(w.available / db.settings.bdtPerUsd)} from your added-money balance — it converts automatically when you swap.</p>}
          {amt > balanceOf(from) && <p className="text-xs font-semibold text-rose-600 dark:text-rose-400 mt-1.5">More than your {from} balance of {fmtAmt(from, balanceOf(from))}.</p>}
        </div>
        <div className="flex justify-center">
          <button onClick={() => { setFrom(to); setTo(from); setAmount(''); setReceiveAmt('') }} className="w-11 h-11 rounded-full bg-gradient-to-br from-violet-600 to-cyan-500 text-white flex items-center justify-center shadow-lg active:scale-95 transition" aria-label="Flip pair"><ArrowLeftRight size={19} /></button>
        </div>
        <div>
          <Select label="To" value={to} onChange={(e: any) => { setTo(e.target.value); if (e.target.value === from) setFrom(to); setAmount(''); setReceiveAmt('') }}>{assets.map(a => <option key={a} value={a}>{a} — balance {fmtAmt(a, balanceOf(a))}</option>)}</Select>
          <div className="mt-3 rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4">
            <p className="text-xs text-slate-500 dark:text-slate-400 font-bold">YOU RECEIVE (EST.)</p>
            <div className="flex items-baseline gap-2 mt-0.5">
              <input value={receiveAmt} onChange={e => onReceiveAmt(e.target.value)} type="number" inputMode="decimal" autoComplete="off" aria-label="Amount you receive (estimated)" placeholder="0.00" className="w-full min-w-0 bg-transparent text-2xl font-extrabold tabular-nums outline-none placeholder:text-slate-400 dark:placeholder:text-slate-500" />
              <span className="font-extrabold text-slate-500 dark:text-slate-400 shrink-0">{to}</span>
            </div>
          </div>
        </div>
        <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-1.5 text-sm tabular-nums">
          <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Rate</span><span className="font-bold">1 {from} ≈ {priceOf(to) ? (priceOf(from) / priceOf(to)).toPrecision(4) : '—'} {to}</span></div>
          <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Swap fee (0.5%)</span><span className="font-bold">{fmtUSDT(usdGross * 0.005)}</span></div>
        </div>
        <Btn className="w-full py-3.5" busy={swapBusy} disabled={swapBusy || amt > balanceOf(from)} onClick={submit}>{swapBusy ? 'Swapping…' : 'Swap now'}</Btn>
      </Card>
      <SuccessModal open={!!okModal} onClose={() => setOkModal(null)} title={okModal?.title ?? ''} rows={okModal?.rows ?? []} />
      <ResultModal open={!!errMsg} onClose={() => setErrMsg('')} kind="error" title="Swap failed" body={errMsg} />
    </div>
  )
}

/** Cards — the owner's main-nav section (2026-11-23), between Transactions
 * and News. Design + wishlist rules are the owner's (2026-11-23): the logo
 * sits tile-less on the card, the chip carries SIM-style contact lines,
 * there is no "Card holder" label (the name alone), and tapping the card
 * flips it to a realistic back (magnetic stripe, signature strip, masked
 * CVV ***, website + support email, fine print). "Notify me" is a real
 * server wishlist: KYC-verified accounts only — anyone else gets the
 * verify-first toast — and joining sends the user a confirmation email
 * and lists them in Admin → Users → Cards Wishlist. */
export function CardsPage() {
  const { user, t, toast, joinCardWishlist } = useApp()
  const [flipped, setFlipped] = useState(false)
  const [busy, setBusy] = useState(false)
  const chipId = useId().replace(/[^a-zA-Z0-9]/g, '')
  if (!user) return null
  const joined = !!user.cardWishlistJoined
  const notify = async () => {
    if (user.kyc !== 'verified') return toast({ kind: 'error', title: t('cards_verify_first'), body: t('cards_verify_body') })
    setBusy(true)
    const err = await joinCardWishlist()
    setBusy(false)
    if (err === 'kyc_required') return toast({ kind: 'error', title: t('cards_verify_first'), body: t('cards_verify_body') })
    if (err) return toast({ kind: 'error', title: err })
    toast({ kind: 'success', title: t('cards_notified') })
  }
  return (
    <div className="flex flex-col min-h-[calc(100dvh-12.25rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] md:min-h-[calc(100dvh-13rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] lg:min-h-0">
      <PageHead title={t('nav_cards')} sub={t('cards_soon_title')} />
      <div className="max-w-md lg:max-w-xl lg:mx-auto w-full flex-1 flex flex-col gap-5">
        <div>
          <div className="@container [perspective:1400px] cursor-pointer select-none rounded-[28px] outline-none focus-visible:ring-4 focus-visible:ring-violet-500/50" onClick={() => setFlipped(f => !f)} role="button" tabIndex={0} aria-pressed={flipped} aria-label={t('cards_flip_hint')} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setFlipped(f => !f) } }}>
            <div className={`relative aspect-[8/5] transition-transform duration-700 [transform-style:preserve-3d] ${flipped ? '[transform:rotateY(180deg)]' : ''}`}>
              <div className="absolute inset-0 [backface-visibility:hidden] overflow-hidden rounded-[28px] bg-gradient-to-br from-violet-600 via-purple-600 to-cyan-500 text-white shadow-2xl shadow-violet-600/30">
                <div className="absolute -top-16 -right-16 w-56 h-56 rounded-full bg-white/10" />
                <div className="absolute -bottom-24 -left-10 w-56 h-56 rounded-full bg-black/10" />
                <div className="relative h-full flex flex-col" style={{ padding: 'min(1.5rem, 5.5cqw)' }}>
                  <div className="flex items-start justify-between gap-2">
                    <span className="block shrink-0" style={{ width: 'min(44px, 13cqw)' }}><LogoMark size={44} className="block w-full h-auto" /></span>
                    <span className="font-extrabold tracking-[0.25em] uppercase bg-white/20 rounded-full whitespace-nowrap" style={{ fontSize: 'min(11px, 3.4cqw)', padding: 'min(0.375rem, 1.4cqw) min(0.75rem, 3cqw)' }}>{t('cards_virtual')}</span>
                  </div>
                  <div className="flex items-center gap-3" style={{ marginTop: 'min(1rem, 4cqw)' }}>
                    <svg width="46" height="34" viewBox="0 0 46 34" aria-hidden="true" className="h-auto shrink-0" style={{ width: 'min(46px, 15cqw)' }}>
                      <defs><linearGradient id={'nwchip' + chipId} x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stopColor="#fde68a" /><stop offset="100%" stopColor="#f59e0b" /></linearGradient></defs>
                      <rect x="0.6" y="0.6" width="44.8" height="32.8" rx="5" fill={`url(#nwchip${chipId})`} stroke="#92400e" strokeOpacity="0.45" />
                      <path d="M1 12 H15 M1 22 H15 M45 12 H31 M45 22 H31 M15 7 V27 M31 7 V27" stroke="#92400e" strokeOpacity="0.55" strokeWidth="1.1" fill="none" />
                      <rect x="15" y="12" width="16" height="10" rx="2" fill="none" stroke="#92400e" strokeOpacity="0.55" strokeWidth="1.1" />
                    </svg>
                    <Nfc size={22} className="opacity-80 h-auto shrink-0" style={{ width: 'min(22px, 7cqw)' }} />
                  </div>
                  <p className="flex justify-between gap-1 font-mono" style={{ marginTop: 'min(0.75rem, 3cqw)', fontSize: 'min(14px, 4.2cqw)' }}>{(user.novaAddress ?? '').match(/.{1,4}/g)?.map((g, i) => <span key={i}>{g}</span>)}</p>
                  <div className="mt-auto flex items-end justify-between gap-3 min-w-0" style={{ paddingTop: 'min(0.75rem, 3cqw)' }}>
                    <p className="font-bold uppercase truncate min-w-0" style={{ fontSize: 'min(14px, 4.3cqw)' }}>{user.name}</p>
                    <span className="font-extrabold tracking-tight text-white drop-shadow-md shrink-0 whitespace-nowrap" style={{ fontSize: 'min(20px, 6.2cqw)' }}>Nova<span className="text-violet-200">Wallet</span></span>
                  </div>
                </div>
              </div>
              <div className="absolute inset-0 [backface-visibility:hidden] [transform:rotateY(180deg)] overflow-hidden rounded-[28px] bg-gradient-to-br from-slate-800 via-indigo-950 to-violet-900 text-white shadow-2xl shadow-violet-600/30">
                <div className="h-[8.5cqw] mt-[4cqw] bg-neutral-900" />
                <div className="px-[6cqw] pt-[3cqw]">
                  <p className="uppercase tracking-[0.2em] text-white/75" style={{ fontSize: 'max(10px, 2.6cqw)' }}>Authorized signature — not valid unless signed</p>
                  <div className="mt-[1.6cqw] flex items-stretch gap-[2cqw]">
                    <div className="flex-1 bg-slate-100 rounded h-[8.5cqw]" />
                    <div className="bg-white text-slate-900 rounded px-[2.5cqw] py-[1cqw] text-center shrink-0"><span className="block font-extrabold tracking-widest text-slate-600" style={{ fontSize: 'max(10px, 2.4cqw)' }}>CVV</span><span className="block font-mono font-bold leading-none text-[3.6cqw]">***</span></div>
                  </div>
                  <div className="mt-[2.2cqw] space-y-0 leading-[1.35] text-white/90 font-semibold" style={{ fontSize: 'max(11px, 3cqw)' }}>
                    <p>novawallet.pp.ua</p>
                    <p>support@novawallet.pp.ua</p>
                  </div>
                  <div className="mt-[2cqw] flex items-end gap-[3cqw]">
                    <p className="flex-1 leading-[1.4] text-white/75" style={{ fontSize: 'max(10px, 2.5cqw)' }}>This is a preview of the NovaWallet virtual card. The card remains the property of NovaWallet and may only be used by the named holder, subject to the NovaWallet terms. Questions about this card? Contact us at the email above.</p>
                    <span className="shrink-0 block w-[6.5cqw]"><LogoMark size={24} className="block w-full h-auto" /></span>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <p className="text-center text-xs text-slate-500 dark:text-slate-400 mt-2.5">{t('cards_flip_hint')}</p>
        </div>
        <Card className="p-6 flex-1 flex flex-col gap-4">
          <h3 className="font-extrabold text-lg flex items-center gap-2.5 flex-wrap"><span className="text-[11px] font-extrabold uppercase tracking-wider bg-emerald-500 text-white rounded-full px-2.5 py-1 shadow-lg shadow-emerald-500/40">{t('cards_free')}</span>{t('cards_soon_title')}</h3>
          <p className="text-sm text-slate-500 dark:text-slate-400 leading-relaxed">{t('cards_soon_body')}</p>
          <ul className="flex-1 flex flex-col justify-evenly gap-3 text-sm font-semibold">
            <li className="flex items-center gap-3"><span className="p-2 rounded-xl bg-violet-100 dark:bg-violet-500/15 text-violet-600 dark:text-violet-300"><Sparkles size={16} /></span>{t('cards_feat_issuance')}</li>
            <li className="flex items-center gap-3"><span className="p-2 rounded-xl bg-violet-100 dark:bg-violet-500/15 text-violet-600 dark:text-violet-300"><Coins size={16} /></span>{t('cards_feat_cashback')}</li>
            <li className="flex items-center gap-3"><span className="p-2 rounded-xl bg-violet-100 dark:bg-violet-500/15 text-violet-600 dark:text-violet-300"><Globe size={16} /></span>{t('cards_feat_online')}</li>
            <li className="flex items-center gap-3"><span className="p-2 rounded-xl bg-violet-100 dark:bg-violet-500/15 text-violet-600 dark:text-violet-300"><Snowflake size={16} /></span>{t('cards_feat_freeze')}</li>
            <li className="flex items-center gap-3"><span className="p-2 rounded-xl bg-violet-100 dark:bg-violet-500/15 text-violet-600 dark:text-violet-300"><BadgePercent size={16} /></span>{t('cards_feat_fee')}</li>
          </ul>
          <Btn className="w-full" busy={busy} disabled={joined || busy} onClick={notify}>{joined ? '✓ ' + t('cards_notified') : busy ? 'Joining the list…' : t('cards_notify')}</Btn>
        </Card>
      </div>
    </div>
  )
}

export function InstallPage() {
  const { user, appInstalled, claimAppBonus, toast, t } = useApp()
  const [claiming, setClaiming] = useState(false); const [installing, setInstalling] = useState(false)
  useEffect(() => {
    const done = () => toast({ kind: 'success', title: t('install_done'), body: t('install_open_hint') })
    window.addEventListener('appinstalled', done)
    return () => window.removeEventListener('appinstalled', done)
  }, [])
  if (!user) return null
  const claimed = !!user.appBonusAt
  const install = async () => {
    if (installing) return
    setInstalling(true)
    try {
      const r = await promptInstall()
      if (r === 'unavailable') toast({ kind: 'info', title: t('install_unavailable') })
    } finally { setInstalling(false) }
  }
  const claim = async () => { if (claiming) return; setClaiming(true); try { await claimAppBonus() } finally { setClaiming(false) } }
  const ua = navigator.userAgent
  const platform = /iphone|ipad|ipod/i.test(ua) ? 'ios' : /android/i.test(ua) ? 'android' : 'desktop'
  const benefits = [
    { icon: Zap, title: t('install_b_fast'), sub: t('install_b_fast_sub') },
    { icon: Bell, title: t('install_b_notif'), sub: t('install_b_notif_sub') },
    { icon: Expand, title: t('install_b_full'), sub: t('install_b_full_sub') },
    { icon: Smartphone, title: t('install_b_home'), sub: t('install_b_home_sub') },
  ]
  const platforms = [
    { id: 'android', icon: Smartphone, label: t('install_android'), how: t('install_android_how') },
    { id: 'ios', icon: Share, label: t('install_ios_label'), how: t('install_ios_steps') },
    { id: 'desktop', icon: Monitor, label: t('install_desktop'), how: t('install_desktop_how') },
  ].sort((a, b) => (a.id === platform ? -1 : b.id === platform ? 1 : 0))
  return (
    <div className="space-y-4 anim-fade-up">
      <PageHead title={t('act_install')} sub={t('install_body')} />
      {/* Hero */}
      <div className="relative overflow-hidden rounded-[28px] bg-gradient-to-br from-violet-700 via-purple-700 to-indigo-800 text-white p-7 text-center shadow-2xl shadow-violet-700/30 lg:max-w-xl lg:mx-auto">
        <div className="absolute -right-10 -top-10 w-48 h-48 rounded-full bg-cyan-400/20 blur-2xl" />
        <div className="absolute -left-8 -bottom-14 w-44 h-44 rounded-full bg-fuchsia-500/20 blur-2xl" />
        <div className="relative">
          <span className="inline-block rounded-[26px] bg-white/15 backdrop-blur p-2.5 shadow-lg ring-1 ring-white/25"><LogoMark size={64} /></span>
          <h2 className="font-extrabold text-2xl mt-4 tracking-tight">{t('install_title')}</h2>
          <p className="text-sm text-white/85 mt-1.5 leading-relaxed max-w-sm mx-auto">{t('install_body')}</p>
          <p className="mt-4 inline-flex items-center gap-1.5 text-xs font-extrabold px-3.5 py-1.5 rounded-full bg-amber-400 text-amber-950 shadow"><Sparkles size={13} aria-hidden /> 2,000 pts bonus ($2)</p>
          {appInstalled ? (
            <div className="mt-6">
              <div className="rounded-2xl bg-emerald-400/20 ring-1 ring-emerald-300/40 text-emerald-100 font-extrabold py-3.5 px-4 flex items-center justify-center gap-2"><CheckCircle2 size={18} aria-hidden /> {t('install_done')}</div>
              {claimed
                ? <p className="mt-3 text-sm font-bold text-emerald-200">✓ {t('install_claimed')}</p>
                : <button className="w-full mt-3 rounded-2xl bg-white text-violet-700 font-extrabold py-3.5 shadow-lg active:scale-[.98] transition disabled:opacity-60" disabled={claiming} aria-busy={claiming} onClick={claim}>{claiming ? 'Claiming…' : t('install_claim')}</button>}
            </div>
          ) : (
            <div className="mt-6">
              {claimed && <p className="mb-3 text-sm font-bold text-emerald-200">✓ {t('install_claimed')}</p>}
              <button className="w-full rounded-2xl bg-white text-violet-700 font-extrabold py-4 text-[15px] shadow-lg active:scale-[.98] transition disabled:opacity-60 inline-flex items-center justify-center gap-2" disabled={installing} aria-busy={installing} onClick={install}>
                {installing ? <span className="w-4 h-4 rounded-full border-2 border-violet-300 border-t-violet-700 animate-spin" aria-hidden /> : <Download size={17} aria-hidden />}
                {installing ? 'Opening install…' : t('install_now')}
              </button>
              <p className="mt-3 text-[11px] font-semibold text-white/70">novawallet.pp.ua</p>
            </div>
          )}
        </div>
      </div>
      {/* Benefits */}
      <div className="lg:max-w-xl lg:mx-auto">
        <h3 className="font-extrabold mb-3">{t('install_benefits')}</h3>
        <div className="grid grid-cols-2 gap-3">
          {benefits.map(b => (
            <Card key={b.title} className="p-4">
              <span className="w-10 h-10 rounded-2xl bg-violet-100 dark:bg-violet-500/15 text-violet-600 dark:text-violet-300 flex items-center justify-center"><b.icon size={19} aria-hidden /></span>
              <p className="font-extrabold text-sm mt-2.5">{b.title}</p>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">{b.sub}</p>
            </Card>
          ))}
        </div>
      </div>
      {/* Steps per platform */}
      {!appInstalled && (
        <Card className="p-5 lg:max-w-xl lg:mx-auto">
          <h3 className="font-extrabold mb-4">{t('install_how_title')}</h3>
          <ol className="space-y-4">
            {platforms.map((pf, i) => (
              <li key={pf.id} className={`flex gap-3 rounded-2xl p-3.5 ${pf.id === platform ? 'bg-violet-50 dark:bg-violet-500/10 ring-1 ring-violet-200/70 dark:ring-violet-500/25' : ''}`}>
                <span className="shrink-0 w-9 h-9 rounded-xl bg-gradient-to-br from-violet-600 to-indigo-700 text-white flex items-center justify-center shadow"><pf.icon size={16} aria-hidden /></span>
                <div className="min-w-0">
                  <p className="font-extrabold text-sm flex items-center gap-2 flex-wrap">{i + 1}. {pf.label}
                    {pf.id === platform && <span className="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-violet-600 text-white">{t('install_your_device')}</span>}
                  </p>
                  <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">{pf.how}</p>
                </div>
              </li>
            ))}
          </ol>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-4 leading-relaxed">{t('install_open_hint')}</p>
        </Card>
      )}
    </div>
  )
}
