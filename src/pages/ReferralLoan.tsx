import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ArrowLeft, Award, Check, CheckCircle2, Coins, Copy, FilePlus2, Gift, HandCoins, History as HistoryIcon, Share2, Trophy, Wallet, XCircle } from 'lucide-react'
import { useApp } from '../lib/store'
import { Avatar, Badge, Btn, Card, CheckLine, Empty, FeatureOff, Input, Modal, ModalDesc, ModalRow, PinBoxes, Select, StepBar, WizardNav } from '../components/ui'
import { byNewest, emiCalc, fmtDate, fmtDateTime, fmtUSDT, fileToScaledDataUrl, RASTER_IMAGE_ACCEPT } from '../lib/utils'
import { depositMethods, payMethodTitle, payMethodValue } from '../lib/localPayments'
import { PageHead, ResultModal, SuccessModal } from './Services'
import { useStepParam } from '../lib/stepNav'

export function Referral() {
  const { user, db, toast, t, fmtMoney } = useApp()
  const [copiedKey, setCopiedKey] = useState('')
  // The server actually pays referralPct x 0.1 (default 5 -> 0.5%) — show
  // the effective rate users receive, not the raw admin setting.
  const effRefPct = Number((db.settings.referralPct * 0.1).toFixed(2))
  if (!user) return null
  const link = `https://novawallet.pp.ua/r/${user.referralCode}`
  // Server-authoritative referral data: loadState ships myReferrals,
  // referralLeaders and profile counters (the local user list holds only
  // this device's account, so the old local computation always showed 0).
  const serverRefs = db.myReferrals ?? []
  const refs: { id: string; name: string; photo?: string; createdAt: string; kyc: string }[] = serverRefs.length
    ? serverRefs.map(r => ({ id: r.id, name: r.name || r.username, createdAt: r.createdAt, kyc: 'active' }))
    : db.users.filter(u => u.referredBy === user.id)
  const totalReferred = user.referralTotal ?? refs.length
  const activeRefs = user.referralCount ?? refs.filter(r => r.kyc === 'verified').length
  const txEarnings = byNewest(db.txs.filter(x => x.userId === user.id && x.category === 'referral' && x.status === 'completed')).map(x => ({ id: x.id, userId: user.id, fromUser: 'a referred user', amount: x.amount, createdAt: x.createdAt }))
  const earnings = txEarnings.length ? txEarnings : db.referralEarnings.filter(r => r.userId === user.id)
  const totalEarned = user.referralEarningsBdt ?? earnings.reduce((s, r) => s + r.amount, 0)
  const localLeaderboard = useMemo(() => {
    return db.users.filter(u => u.role === 'user').map(u => ({
      u, count: db.users.filter(x => x.referredBy === u.id).length,
      earned: db.referralEarnings.filter(r => r.userId === u.id).reduce((s, r) => s + r.amount, 0),
    })).sort((a, b) => b.earned - a.earned).slice(0, 5)
  }, [db])
  const leaderboard: { u: { id: string; name: string; photo?: string }; count: number; earned: number }[] = (db.referralLeaders ?? []).length
    ? (db.referralLeaders ?? []).map(l => ({ u: { id: l.id, name: l.name }, count: l.count, earned: l.earnedBdt }))
    : localLeaderboard
  const copy = (text: string, l: string) => {
    navigator.clipboard?.writeText(text)
    setCopiedKey(l); setTimeout(() => setCopiedKey(''), 1600)
    toast({ kind: 'success', title: l + ' copied' })
  }
  const copyBtn = (text: string, l: string) => (
    <>
      {copiedKey === l && <span className="text-xs font-extrabold text-emerald-600 dark:text-emerald-400 shrink-0">Copied</span>}
      <button onClick={() => copy(text, l)} aria-label={'Copy ' + l.toLowerCase()} className="w-11 h-11 shrink-0 flex items-center justify-center rounded-xl bg-white dark:bg-slate-900 shadow">{copiedKey === l ? <Check size={16} className="text-emerald-600 dark:text-emerald-400" /> : <Copy size={16} />}</button>
    </>
  )
  return (
    <div>
      <PageHead title={t('ref_title')} sub="Give $5, get $10 — plus commission on their deposits" />
      <div className="rounded-[28px] bg-gradient-to-br from-amber-500 via-orange-500 to-rose-500 text-white p-6 shadow-xl shadow-orange-500/25">
        <p className="text-xs uppercase tracking-widest font-bold text-white/75">Total referral earnings</p>
        <p className="font-extrabold mt-1 tabular-nums break-words leading-tight text-[clamp(1.75rem,8vw,2.25rem)]">{fmtMoney(totalEarned)}</p>
        <div className="grid grid-cols-2 gap-3 mt-4">
          <div className="rounded-2xl bg-white/15 p-3"><p className="text-[11px] text-white/85">Total referred</p><p className="font-extrabold text-lg tabular-nums">{totalReferred}</p></div>
          <div className="rounded-2xl bg-white/15 p-3"><p className="text-[11px] text-white/85">Active referrals</p><p className="font-extrabold text-lg tabular-nums">{activeRefs}</p></div>
        </div>
      </div>
      <div className="mt-4 rounded-3xl bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200/70 dark:border-emerald-500/20 p-4 flex items-start gap-3">
        <Gift size={22} className="text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
        <p className="text-sm text-emerald-800 dark:text-emerald-200 leading-relaxed">When a friend joins with your code and completes <b>KYC verification</b>, they automatically get a <b>$5 bonus</b> and you get <b>$10</b> — credited instantly, no need to claim. You also keep earning {effRefPct}% commission on their deposits.</p>
      </div>
      <Card className="p-5 mt-4 space-y-3 lg:max-w-xl lg:mx-auto">
        <div className="flex items-center gap-2 rounded-2xl bg-slate-50 dark:bg-slate-800/70 px-4 py-3">
          <div className="flex-1 min-w-0"><p className="text-[11px] text-slate-500 dark:text-slate-400 uppercase font-bold">Your referral code</p><p className="font-mono font-extrabold text-lg break-all">{user.referralCode}</p></div>
          {copyBtn(user.referralCode, 'Code')}
        </div>
        <div className="flex items-center gap-2 rounded-2xl bg-slate-50 dark:bg-slate-800/70 px-4 py-3">
          <div className="flex-1 min-w-0"><p className="text-[11px] text-slate-500 dark:text-slate-400 uppercase font-bold">Referral link</p><p className="font-mono text-xs break-all">{link}</p></div>
          {copyBtn(link, 'Link')}
        </div>
        <Btn className="w-full" onClick={() => { if (navigator.share) navigator.share({ title: 'Join NovaWallet', text: 'Join NovaWallet with my code ' + user.referralCode + ' and get a $5 bonus after KYC verification!', url: link }); else copy(link, 'Link') }}><Share2 size={16} /> Share invite</Btn>
        <p className="text-[11px] text-slate-500 dark:text-slate-400 text-center">Anti-fraud: self-referrals and duplicate accounts are automatically blocked.</p>
      </Card>

      <h3 className="font-extrabold mt-6 mb-3 flex items-center gap-2"><Trophy size={18} className="text-amber-600 dark:text-amber-400" /> Leaderboard</h3>
      <Card className="p-2">
        {leaderboard.map((r, i) => (
          <div key={r.u.id} className="flex items-center gap-3 p-3">
            <span className={`w-7 text-center font-extrabold ${i === 0 ? 'text-amber-600 dark:text-amber-400' : 'text-slate-500 dark:text-slate-400'}`}>{i + 1}</span>
            <Avatar name={r.u.name} size={36} photo={r.u.photo} />
            <div className="flex-1 min-w-0"><p className="font-bold text-sm break-words">{r.u.name}{r.u.id === user.id && ' (You)'}</p><p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">{r.count} referrals</p></div>
            <span className="font-extrabold text-violet-600 dark:text-violet-300 tabular-nums break-words text-right shrink-0">{fmtMoney(r.earned)}</span>
          </div>
        ))}
      </Card>

      <h3 className="font-extrabold mt-6 mb-3">My referrals</h3>
      {refs.length === 0 ? <Card className="pb-6"><Empty title="No referrals yet" body="Share your link to start earning." /><div className="text-center -mt-4"><Btn variant="outline" onClick={() => copy(link, 'Link')}>Copy my referral link</Btn></div></Card> : (
        <div className="space-y-2">{refs.map(r => (
          <Card key={r.id} className="p-4 flex items-center gap-3"><Avatar name={r.name} photo={r.photo} /><div className="flex-1 min-w-0"><p className="font-bold break-words">{r.name}</p><p className="text-xs text-slate-500 dark:text-slate-400">Joined {fmtDateTime(r.createdAt)}</p></div><Badge tone={r.kyc === 'verified' || r.kyc === 'active' ? 'green' : 'amber'}>{r.kyc === 'verified' || r.kyc === 'active' ? 'Active' : r.kyc}</Badge></Card>
        ))}</div>
      )}
      <h3 className="font-extrabold mt-6 mb-3">Earnings history</h3>
      {earnings.length === 0 ? <Card className="pb-6"><Empty title="No earnings yet" body="Commission from your referrals' deposits will appear here." /><div className="text-center -mt-4"><Btn variant="outline" onClick={() => copy(link, 'Link')}>Copy my referral link</Btn></div></Card> : (
        <div className="space-y-2">{earnings.map(e => (
          <Card key={e.id} className="p-4 flex items-center gap-3"><div className="flex-1 min-w-0"><p className="font-bold break-words">Commission from {e.fromUser}</p><p className="text-xs text-slate-500 dark:text-slate-400">{fmtDateTime(e.createdAt)}</p></div><span className="font-extrabold text-emerald-600 dark:text-emerald-400 tabular-nums break-words text-right shrink-0">+{fmtMoney(e.amount)}</span></Card>
        ))}</div>
      )}
    </div>
  )
}

export type LoanView = 'hub' | 'apply' | 'active' | 'repay' | 'close' | 'noc' | 'history'
export function LoanPage({ view = 'hub' }: { view?: LoanView }) {
  const { user, db, applyLoan, repayLoan, submitLoanFee, addTicket, verifyTxPin, toast, t, currency, fmtMoney, fmtAmount, toBDT, fromBDT } = useApp()
  const [amount, setAmount] = useState(''); const [months, setMonths] = useState('12'); const [repayAmt, setRepayAmt] = useState<Record<string, string>>({})
  const [appName, setAppName] = useState(user?.name ?? ''); const [code, setCode] = useState('+880'); const [phoneNum, setPhoneNum] = useState(user?.phone ?? '')
  const [whatsapp, setWhatsapp] = useState(''); const [nid, setNid] = useState(''); const [photo, setPhoto] = useState('')
  const [idType, setIdType] = useState('National ID'); const [idPhoto, setIdPhoto] = useState('')
  const [gName, setGName] = useState(''); const [gPhone, setGPhone] = useState('')
  const [feePay, setFeePay] = useState<string | null>(null); const [feeMethod, setFeeMethod] = useState(''); const [feeRef, setFeeRef] = useState('')
  const [ack, setAck] = useState(false); const [submittedApp, setSubmittedApp] = useState(false)
  const [submittedSummary, setSubmittedSummary] = useState<{ amtBDT: number; mo: number; emi: number } | null>(null)
  // Step in ?step= so back returns to the previous step; later steps need
  // an eligible amount (and complete documents from Verify on), which also
  // blocks back-after-submit resurrecting the application.
  const amtBDTg = Math.round(toBDT(Number(amount) || 0))
  const effLimitG = user?.loanLimitOverride ?? db.levels.find(l => l.level === user?.level)?.loanLimit ?? db.settings.loanLimit
  const docsOkG = !!(appName.trim() && phoneNum.replace(/\D/g, '').length >= 6 && whatsapp.trim() && nid.trim() && idPhoto && photo && gName.trim() && gPhone.trim())
  const [wstep, goWstep, backWstep, resetWstep] = useStepParam(3, st => amtBDTg >= db.settings.minLoan && amtBDTg <= db.settings.maxLoan && amtBDTg <= effLimitG && (st < 2 || docsOkG))
  const [applyBusy, setApplyBusy] = useState(false); const [feeBusy, setFeeBusy] = useState(false); const [repayBusy, setRepayBusy] = useState(false)
  // Single-flight guard for every PIN verify (repay / close / NOC / apply):
  // a double tap must not verify twice or submit twice.
  const [pinBusy, setPinBusy] = useState(false)
  const verifyPinOnce = async (): Promise<string | null> => {
    if (pinBusy) return 'Please wait — verifying your PIN…'
    setPinBusy(true)
    try { return await verifyTxPin(txPin) } finally { setPinBusy(false) }
  }
  const navigate = useNavigate(); const go = (v: LoanView) => navigate(v === 'hub' ? '/loan' : '/loan/' + v); const [closeDone, setCloseDone] = useState(false); const [closeArm, setCloseArm] = useState(false); const [txPin, setTxPin] = useState(''); const [okModal, setOkModal] = useState<{ title: string; rows: [string, string][] } | null>(null); const [errMsg, setErrMsg] = useState('')
  if (!user) return null
  const s = db.settings
  const effLoanLimit = user?.loanLimitOverride ?? db.levels.find(l => l.level === user?.level)?.loanLimit ?? s.loanLimit
  const amt = Number(amount) || 0; const mo = Number(months) || 12
  const amtBDT = Math.round(toBDT(amt))
  const calc = emiCalc(amtBDT, s.loanRatePct, mo)
  const myLoans = byNewest(db.loans.filter(l => l.userId === user.id))
  const active = myLoans.find(l => l.status === 'active')
  const outstanding = active ? active.totalPayable - active.paid : 0
  const repaidLoans = myLoans.filter(l => l.status === 'repaid')
  const pendingApps = myLoans.filter(l => l.status === 'pending').length
  const feeDue = myLoans.filter(l => l.processingFee && l.feeStatus !== 'paid' && l.feeStatus !== 'submitted').length
  const nextRepay = (() => {
    if (!active) return null
    const emisPaid = Math.min(active.months, Math.floor(active.paid / active.emi))
    if (emisPaid >= active.months) return null
    const due = new Date(active.createdAt); due.setMonth(due.getMonth() + emisPaid + 1)
    const today = new Date(); today.setHours(0, 0, 0, 0)
    const days = Math.ceil((new Date(due.getFullYear(), due.getMonth(), due.getDate()).getTime() - today.getTime()) / 86400000)
    return { due, days, emiNo: emisPaid + 1 }
  })()
  const repayTxs = [...db.txs].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()).filter(x => x.userId === user.id && x.category === 'loan_repayment')
  // Stat tiles: no USDT suffix (label carries it), fewer decimals above
  // 10k, clamped size — money never truncates.
  const statMoney = (bdt: number) => { const u = bdt / db.settings.bdtPerUsd; return Math.abs(u) >= 10000 ? Math.round(u).toLocaleString('en-US') : fmtAmount(bdt) }
  const statCls = 'font-extrabold mt-1 tabular-nums break-words leading-tight text-[clamp(0.95rem,4.5vw,1.125rem)]'
  const sectionHead = (title: string, sub: string) => (
    <div className="mb-5 anim-fade-up">
      <button onClick={() => go('hub')} className="inline-flex items-center gap-1.5 min-h-[44px] text-sm font-bold text-violet-600 dark:text-violet-300 mb-2"><ArrowLeft size={16} /> All loan services</button>
      <h1 className="text-2xl font-extrabold text-slate-900 dark:text-white">{title}</h1>
      <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">{sub}</p>
    </div>
  )
  const validateDocs = (): boolean => {
    if (!appName.trim()) { toast({ kind: 'error', title: 'Enter your full name' }); return false }
    if (phoneNum.replace(/\D/g, '').length < 6) { toast({ kind: 'error', title: 'Enter your phone number' }); return false }
    if (!whatsapp.trim()) { toast({ kind: 'error', title: 'Enter your WhatsApp number' }); return false }
    if (!nid.trim()) { toast({ kind: 'error', title: 'Enter your ' + idType + ' number' }); return false }
    if (!idPhoto) { toast({ kind: 'error', title: 'Upload a photo of your ' + idType }); return false }
    if (!photo) { toast({ kind: 'error', title: 'Upload your photo' }); return false }
    if (!gName.trim() || !gPhone.trim()) { toast({ kind: 'error', title: 'Enter guarantor name and mobile number' }); return false }
    return true
  }
  const submit = async () => {
    if (applyBusy || pinBusy) return
    if (user.level < 2) return toast({ kind: 'error', title: 'Level 2 required', body: 'Loans unlock at Level 2 — reach ' + fmtUSDT(10000 / db.settings.bdtPerUsd) + ' in deposits or refer 50 friends.' })
    setApplyBusy(true)
    const pinErr = await verifyPinOnce(); if (pinErr) { setApplyBusy(false); return setErrMsg(pinErr) }
    if (!validateDocs()) { setApplyBusy(false); return }
    if (amtBDT < s.minLoan || amtBDT > s.maxLoan) { setApplyBusy(false); return toast({ kind: 'error', title: `Loan amount must be between ${fmtMoney(s.minLoan)} and ${fmtMoney(s.maxLoan)}` }) }
    if (amtBDT > effLoanLimit) { setApplyBusy(false); return toast({ kind: 'error', title: user.loanLimitOverride ? `Your personal loan limit is ${fmtMoney(effLoanLimit)}.` : `Your Level ${user.level} loan limit is ${fmtMoney(effLoanLimit)} — upgrade your level for a higher limit.` }) }
    // Await the server before claiming success — previously the success
    // modal showed instantly, even when the server rejected the apply.
    const err = await (applyLoan(amtBDT, mo, { applicantName: appName.trim(), phone: code + ' ' + phoneNum.trim(), whatsapp: whatsapp.trim(), nid: nid.trim(), photo, guarantorName: gName.trim(), guarantorPhone: gPhone.trim(), idType, idPhoto }) as unknown as Promise<string | null | undefined>).finally(() => setApplyBusy(false))
    if (typeof err === 'string' && err) return setErrMsg(err)
    setSubmittedSummary({ amtBDT, mo, emi: calc.emi }); setSubmittedApp(true); setTxPin(''); setAmount(''); setAck(false); resetWstep(); setOkModal({ title: 'Application submitted 🎉', rows: [['Amount', fmtMoney(amtBDT)], ['Duration', mo + ' months'], ['Monthly EMI', fmtMoney(calc.emi)], ['Status', 'Pending approval'], ['Note', 'Loans are never auto-approved — an admin reviews every application.']] })
  }
  // --- wizard derived state ---
  const eligAmountOk = amtBDT >= s.minLoan && amtBDT <= s.maxLoan
  const eligLimitOk = amtBDT > 0 && amtBDT <= effLoanLimit
  const nameMatch = appName.trim().toLowerCase() === user.name.toLowerCase()
  const nidDigits = nid.replace(/\D/g, '')
  const nidFormatOk = idType === 'National ID' ? [10, 13, 17].includes(nidDigits.length) : nid.trim().length >= 6
  const phoneOk = (code + phoneNum).replace(/\D/g, '').length >= 11
  const gPhoneOk = gPhone.replace(/\D/g, '').length >= 10
  return (
    <div>
      {view === 'hub' && <PageHead title={t('loan_title')} sub={t('loan_sub')} />}
      <SuccessModal open={!!okModal} onClose={() => setOkModal(null)} title={okModal?.title ?? ''} rows={okModal?.rows ?? []} />
      <ResultModal open={!!errMsg} onClose={() => setErrMsg('')} kind="error" title="That didn't work" body={errMsg} />
      <Modal open={!!feePay} onClose={() => setFeePay(null)} title="Pay processing fee">
        {(() => {
          const loan = db.loans.find(l => l.id === feePay); if (!loan) return null
          const methods = depositMethods(currency, db.settings.payMethods)
          const sel = methods.find(m => m.id === feeMethod) ?? methods[0]
          return (
            <div>
              <ModalDesc>Pay <b>{fmtMoney(loan.processingFee ?? 0)}</b> for loan {loan.id} using any option below — the same payment options as on the main website.</ModalDesc>
              {methods.length === 0 && <p className="rounded-2xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200/70 dark:border-amber-500/25 px-4 py-3 text-sm font-semibold text-amber-700 dark:text-amber-200">Currently Unavailable — no payment methods are configured right now. Please contact support.</p>}
              <div className="space-y-2">
                {methods.map(m => (
                  <button key={m.id} onClick={() => { setFeeMethod(m.id); setFeeRef('') }} className="w-full text-left">
                    <ModalRow><span className="flex items-center gap-2.5"><span className={`w-4 h-4 rounded-full border-2 shrink-0 ${sel.id === m.id ? 'bg-violet-600 border-violet-600' : 'border-slate-300 dark:border-slate-600'}`} /><span className="font-bold text-sm">{m.kind === 'crypto' ? '₿ ' : m.kind === 'binance' ? '◆ ' : m.kind === 'mfs' ? '📱 ' : '🏦 '}{payMethodTitle(m)}</span></span></ModalRow>
                  </button>
                ))}
              </div>
              {sel && (
                <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 mt-3">
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 font-bold">SEND PAYMENT TO</p>
                  <p className="font-mono font-bold break-all mt-0.5">{payMethodValue(sel)}</p>
                  {sel.kind === 'bank' && (sel.routing || sel.swift) && <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">{sel.routing ? 'Routing: ' + sel.routing : ''}{sel.routing && sel.swift ? ' · ' : ''}{sel.swift ? 'SWIFT: ' + sel.swift : ''}</p>}
                </div>
              )}
              <div className="mt-4"><Input label="Your TrxID / sender number" value={feeRef} autoCapitalize="off" autoCorrect="off" spellCheck={false} autoComplete="off" onChange={e => setFeeRef(e.target.value)} /></div>
              <Btn className="w-full py-3.5 mt-4" busy={feeBusy} disabled={feeBusy || !sel} onClick={async () => { if (feeBusy || !sel) return; if (!feeRef.trim()) return toast({ kind: 'error', title: 'Enter the TrxID or sender number' }); setFeeBusy(true); const err = await (submitLoanFee(loan.id, sel ? payMethodTitle(sel) : '', feeRef.trim()) as unknown as Promise<string | null | undefined>).finally(() => setFeeBusy(false)); if (typeof err === 'string' && err) return toast({ kind: 'error', title: err }); setFeePay(null); setOkModal({ title: 'Processing fee submitted ✓', rows: [['Loan', loan.id], ['Fee', fmtMoney(loan.processingFee ?? 0)], ['Status', 'Pending verification'], ['Note', 'The admin will confirm your payment shortly.']] }) }}>{feeBusy ? 'Submitting…' : 'Submit payment'}</Btn>
            </div>
          )
        })()}
      </Modal>

      {view === 'hub' && (<>
      {user.level < 2 && (
        <div className="rounded-2xl border border-amber-300/70 bg-amber-50 dark:bg-amber-500/10 p-4 mb-4 flex items-center gap-3">
          <Award size={20} className="text-amber-600 dark:text-amber-400 shrink-0" />
          <p className="text-xs font-semibold text-amber-700 dark:text-amber-300 flex-1">Loans need Level 2. It unlocks automatically at {fmtUSDT(10000 / db.settings.bdtPerUsd)} in total deposits or 50 referrals.</p>
          <Btn variant="outline" onClick={() => navigate('/level')}>Unlock</Btn>
        </div>
      )}
      <div className="grid grid-cols-3 gap-2 sm:gap-3 mb-4">
        <Card className="p-3 sm:p-4 text-center min-w-0"><p className="text-[10px] sm:text-[11px] leading-tight break-words text-slate-500 dark:text-slate-400 uppercase font-bold">Loan limit (USDT)</p><p className={statCls}>{statMoney(effLoanLimit)}</p>{user?.loanLimitOverride ? <p className="text-[11px] text-violet-600 dark:text-violet-300 font-bold mt-0.5">Custom limit by admin</p> : null}</Card>
        <Card className="p-3 sm:p-4 text-center min-w-0"><p className="text-[10px] sm:text-[11px] leading-tight break-words text-slate-500 dark:text-slate-400 uppercase font-bold">Outstanding (USDT)</p><p className={statCls + ' text-rose-600 dark:text-rose-400'}>{statMoney(outstanding)}</p></Card>
        <Card className="p-3 sm:p-4 text-center min-w-0"><p className="text-[10px] sm:text-[11px] leading-tight break-words text-slate-500 dark:text-slate-400 uppercase font-bold">Account level</p><p className={statCls}>{t('level')} {user.level}</p></Card>
      </div>
      <div className="grid grid-cols-3 lg:grid-cols-6 gap-3">
        {([
          { id: 'apply' as const, icon: FilePlus2, title: 'Apply Loan', sub: pendingApps > 0 ? pendingApps + ' pending' : 'Up to ' + fmtMoney(effLoanLimit), badge: pendingApps > 0 ? String(pendingApps) : '' },
          { id: 'active' as const, icon: Wallet, title: 'Active Loan', sub: active ? 'EMI ' + fmtMoney(active.emi) : 'None', badge: '' },
          { id: 'repay' as const, icon: Coins, title: 'Repayment', sub: active ? fmtMoney(outstanding) + ' due' : 'Nothing due', badge: '' },
          { id: 'close' as const, icon: XCircle, title: 'Close Loan', sub: active ? 'Pay off in full' : repaidLoans.length > 0 ? 'Closed ✓' : 'No loan', badge: '' },
          { id: 'noc' as const, icon: Award, title: 'Request NOC', sub: repaidLoans.length > 0 ? 'Available' : 'After repayment', badge: '' },
          { id: 'history' as const, icon: HistoryIcon, title: 'Loan History', sub: myLoans.length + ' record' + (myLoans.length === 1 ? '' : 's'), badge: feeDue > 0 ? String(feeDue) : '' },
        ]).map(m => (
          <button key={m.id} onClick={() => go(m.id)} className="relative flex flex-col items-center text-center gap-1.5 rounded-3xl border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 px-2 py-4 shadow-sm active:scale-[.96] transition">
            <span className="w-12 h-12 rounded-2xl bg-gradient-to-br from-violet-500/15 to-cyan-500/15 dark:from-violet-500/25 dark:to-cyan-500/20 text-violet-600 dark:text-violet-300 flex items-center justify-center"><m.icon size={22} /></span>
            <span className="font-extrabold text-[13px] leading-tight">{m.title}</span>
            <span className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug break-words tabular-nums">{m.sub}</span>
            {m.badge && <span className="absolute top-2 right-2 min-w-[20px] h-5 px-1.5 rounded-full bg-rose-500 text-white text-[11px] font-extrabold inline-flex items-center justify-center">{m.badge}</span>}
          </button>
        ))}
      </div>
      </>)}
      {view === 'history' && myLoans.filter(l => l.processingFee).length > 0 && (
        <Card className="p-5 mb-4 border-l-4 !border-l-amber-500">
          <div className="flex items-center gap-3">
            <span className="w-11 h-11 rounded-2xl bg-gradient-to-br from-amber-500 to-orange-600 text-white flex items-center justify-center shrink-0"><HandCoins size={20} /></span>
            <div className="flex-1 min-w-0">
              <p className="font-extrabold">Loan processing fee</p>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">An admin set a processing fee for your application. Pay it here to continue.</p>
            </div>
          </div>
          <div className="space-y-2 mt-4">
            {myLoans.filter(l => l.processingFee).map(l => (
              <div key={l.id} className="flex items-center gap-3 rounded-2xl bg-slate-50 dark:bg-slate-800/60 px-4 py-3">
                <div className="flex-1 min-w-0">
                  <p className="font-bold text-sm">{l.id} · Loan {fmtMoney(l.amount)}</p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">Processing fee: <b className="text-slate-700 dark:text-slate-200">{fmtMoney(l.processingFee ?? 0)}</b></p>
                </div>
                {l.feeStatus === 'paid' ? <Badge tone="green">✓ Paid</Badge>
                  : l.feeStatus === 'submitted' ? <Badge tone="violet">Confirming…</Badge>
                  : <Btn className="shrink-0" onClick={() => { setFeePay(l.id); setFeeMethod(''); setFeeRef('') }}>Pay</Btn>}
              </div>
            ))}
          </div>
        </Card>
      )}
      {view === 'active' && (<>
        {sectionHead('Active Loan', 'Your running loan at a glance. Repayments live in the Repayment section.')}
        {active ? (
          <Card className="p-5 border-l-4 !border-l-violet-500">
            <div className="flex justify-between items-start"><div><p className="font-extrabold">Loan {active.id}</p><p className="text-sm text-slate-500 dark:text-slate-400">Applied {fmtDateTime(active.createdAt)}</p></div><Badge tone="green">Active</Badge></div>
            <div className="h-2.5 rounded-full bg-slate-100 dark:bg-slate-800 mt-4 overflow-hidden"><div className="h-full bg-gradient-to-r from-violet-500 to-cyan-500 rounded-full" style={{ width: Math.min(100, active.paid / active.totalPayable * 100) + '%' }} /></div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-2">{Math.round(active.paid / active.totalPayable * 100)}% repaid</p>
            <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-1.5 text-sm tabular-nums mt-4">
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Loan amount</span><span className="font-bold">{fmtMoney(active.amount)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Duration</span><span className="font-bold">{active.months} months</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Interest rate</span><span className="font-bold">{active.ratePct}% / year</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Monthly EMI</span><span className="font-bold text-violet-600 dark:text-violet-300">{fmtMoney(active.emi)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Total payable</span><span className="font-bold">{fmtMoney(active.totalPayable)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Paid so far</span><span className="font-bold text-emerald-600 dark:text-emerald-400">{fmtMoney(active.paid)}</span></div>
              <div className="flex justify-between border-t border-slate-200 dark:border-slate-700 pt-2"><span className="text-slate-500 dark:text-slate-400">Remaining</span><span className="font-extrabold text-rose-600 dark:text-rose-400">{fmtMoney(outstanding)}</span></div>
              {nextRepay && <div className="flex justify-between items-center border-t border-slate-200 dark:border-slate-700 pt-2"><span className="text-slate-500 dark:text-slate-400">Next Repayment</span><span className="text-right"><span className="font-extrabold text-violet-600 dark:text-violet-300">{fmtDate(nextRepay.due.toISOString())}</span><span className="block text-[11px] text-slate-500 dark:text-slate-400">EMI #{nextRepay.emiNo} · {fmtMoney(active.emi)} · {nextRepay.days < 0 ? 'overdue by ' + Math.abs(nextRepay.days) + ' day' + (Math.abs(nextRepay.days) === 1 ? '' : 's') : nextRepay.days === 0 ? 'due today' : 'in ' + nextRepay.days + ' day' + (nextRepay.days === 1 ? '' : 's')}</span></span></div>}
            </div>
            <Btn className="w-full mt-4" onClick={() => go('repay')}>Go to Repayment</Btn>
          </Card>
        ) : <Card className="pb-6"><Empty title="No active loan" body="When a loan application is approved and disbursed, it will appear here." /><div className="text-center -mt-4"><Btn onClick={() => go('apply')}>Apply for a loan</Btn></div></Card>}
      </>)}
      {view === 'repay' && (<>
        {sectionHead('Repayment', 'Pay your monthly EMI or any extra amount toward your loan.')}
        {active ? (<>
          <Card className="p-5 space-y-4">
            <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-1.5 text-sm tabular-nums">
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Loan</span><span className="font-bold">{active.id}</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Monthly EMI</span><span className="font-bold">{fmtMoney(active.emi)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Outstanding</span><span className="font-extrabold text-rose-600 dark:text-rose-400">{fmtMoney(outstanding)}</span></div>
            </div>
            <PinBoxes label={t('transaction_pin')} value={txPin} onChange={setTxPin} />
            <div className="flex gap-2">
              <div className="flex-1"><Input label="Repay amount" type="number" inputMode="decimal" autoComplete="off" placeholder="e.g. 50" value={repayAmt[active.id] ?? ''} onChange={e => { setRepayAmt(r => ({ ...r, [active.id]: e.target.value })); setTxPin('') }} /></div>
              <Btn className="self-end" busy={pinBusy || repayBusy} disabled={pinBusy || repayBusy} onClick={async () => { if (pinBusy || repayBusy) return; setRepayBusy(true); try { const pinErr = await verifyPinOnce(); if (pinErr) return setErrMsg(pinErr); const payAmt = Math.round(toBDT(Number(repayAmt[active.id]) || 0)); const err = await repayLoan(active, payAmt); if (err) setErrMsg(err); else { setOkModal({ title: 'Repayment successful ✓', rows: [['Loan', active.id], ['You paid', fmtMoney(payAmt)], ['Remaining after this', fmtMoney(Math.max(outstanding - payAmt, 0))], ['Status', outstanding - payAmt <= 0 ? 'Fully repaid 🎉' : 'Active']] }); setRepayAmt(r => ({ ...r, [active.id]: '' })); setTxPin('') } } finally { setRepayBusy(false) } }}>{pinBusy ? 'Verifying…' : repayBusy ? 'Repaying…' : 'Repay'}</Btn>
            </div>
            <button onClick={() => setRepayAmt(r => ({ ...r, [active.id]: String(Math.round(fromBDT(active.emi) * 100) / 100) }))} className="min-h-[44px] text-xs font-bold text-violet-600 dark:text-violet-300 tabular-nums">Use EMI amount ({fmtMoney(active.emi)})</button>
          </Card>
          <h3 className="font-extrabold mt-6 mb-3">Repayment history</h3>
          {repayTxs.length === 0 ? <Card><Empty title="No repayments yet" body="Your EMI payments will appear here." /></Card> : (
            <div className="space-y-2">{repayTxs.map(x => (
              <Card key={x.id} className="p-4 flex items-center gap-3"><div className="flex-1 min-w-0"><p className="font-bold break-words">{x.title}</p><p className="text-xs text-slate-500 dark:text-slate-400 break-all">{x.id} · {fmtDateTime(x.createdAt)}</p></div><span className="font-extrabold text-rose-600 dark:text-rose-400 tabular-nums break-words text-right shrink-0">−{fmtMoney(x.amount)}</span></Card>
            ))}</div>
          )}
        </>) : <Card className="pb-6"><Empty title="Nothing to repay" body="You have no active loan right now." /><div className="text-center -mt-4"><Btn onClick={() => go('apply')}>Apply for a loan</Btn></div></Card>}
      </>)}
      {view === 'close' && (<>
        {sectionHead('Close Loan', 'Settle your full outstanding in one payment and close the loan early.')}
        {closeDone ? (
          <Card className="p-5 text-center">
            <CheckCircle2 size={52} className="mx-auto text-emerald-600 dark:text-emerald-400" />
            <p className="font-extrabold text-lg mt-3">Loan closed</p>
            <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">Your loan is fully repaid and closed. You can now request your No Objection Certificate (NOC).</p>
            <Btn className="w-full mt-4" onClick={() => go('noc')}>Request NOC</Btn>
          </Card>
        ) : active ? (
          <Card className="p-5 space-y-4">
            <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-1.5 text-sm tabular-nums">
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Loan</span><span className="font-bold">{active.id}</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Total payable</span><span className="font-bold">{fmtMoney(active.totalPayable)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Paid so far</span><span className="font-bold text-emerald-600 dark:text-emerald-400">{fmtMoney(active.paid)}</span></div>
              <div className="flex justify-between border-t border-slate-200 dark:border-slate-700 pt-2"><span className="text-slate-500 dark:text-slate-400">Payoff amount today</span><span className="font-extrabold text-rose-600 dark:text-rose-400">{fmtMoney(outstanding)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Early-closure fee</span><span className="font-bold">0.00 USDT</span></div>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">Closing pays the entire remaining balance from your wallet at once. The loan is marked repaid immediately — no more EMIs.</p>
            <PinBoxes label={t('transaction_pin')} value={txPin} onChange={setTxPin} />
            <Btn variant="danger" className="w-full py-3.5" busy={pinBusy} disabled={pinBusy} onClick={async () => { if (pinBusy) return; if (!closeArm) { setCloseArm(true); setTimeout(() => setCloseArm(false), 4000); return } const pinErr = await verifyPinOnce(); if (pinErr) { setErrMsg(pinErr); setCloseArm(false); return } const err = await repayLoan(active, outstanding); if (err) { toast({ kind: 'error', title: err }); setCloseArm(false) } else { setCloseArm(false); setCloseDone(true); setTxPin(''); setOkModal({ title: 'Loan closed 🎉', rows: [['Loan', active.id], ['Paid off', fmtMoney(outstanding)], ['Status', 'Closed'], ['Next step', 'Request your NOC from the Loan hub']] }); toast({ kind: 'success', title: 'Loan closed', body: 'Your loan has been fully repaid.' }) } }}>{closeArm ? '⚠️ Tap again to confirm — pay ' + fmtMoney(outstanding) + ' and close' : 'Close loan — pay ' + fmtMoney(outstanding)}</Btn>
          </Card>
        ) : repaidLoans.length > 0 ? (
          <Card className="p-5 text-center"><CheckCircle2 size={44} className="mx-auto text-emerald-600 dark:text-emerald-400" /><p className="font-extrabold mt-3">Already closed</p><p className="text-sm text-slate-500 dark:text-slate-400 mt-1">Your loan {repaidLoans[0].id} is fully repaid. Head to Request NOC for your certificate.</p></Card>
        ) : <Card className="pb-6"><Empty title="No loan to close" body="You have no active or repaid loan." /><div className="text-center -mt-4"><Btn onClick={() => go('apply')}>Apply for a loan</Btn></div></Card>}
      </>)}
      {view === 'noc' && (<>
        {sectionHead('Request NOC', 'A No Objection Certificate confirms you have no dues with NovaWallet.')}
        {repaidLoans.length === 0 ? (
          <Card className="p-5 space-y-3">
            <p className="text-sm text-slate-500 dark:text-slate-400 leading-relaxed">An NOC is issued only after a loan is <b>fully repaid</b>.{active ? ' You still have ' + fmtMoney(outstanding) + ' outstanding on loan ' + active.id + '.' : ' You have no repaid loan yet.'}</p>
            {active && <Btn className="w-full" onClick={() => go('close')}>Close my loan to become eligible</Btn>}
          </Card>
        ) : (
          <div className="space-y-3">{repaidLoans.map(l => { const tk = db.tickets.find(x => x.userId === user.id && x.subject === 'NOC request — ' + l.id); return (
            <Card key={l.id} className="p-5 space-y-3">
              <div className="flex items-center gap-3"><span className="w-11 h-11 rounded-2xl bg-emerald-100 dark:bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0"><Award size={20} /></span><div><p className="font-extrabold">{l.id}</p><p className="text-xs text-slate-500 dark:text-slate-400">{fmtMoney(l.amount)} · fully repaid ({fmtMoney(l.totalPayable)} paid)</p></div></div>
              {tk ? (
                <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 text-sm">{tk.status === 'resolved' ? <><b className="text-emerald-600 dark:text-emerald-400">✓ NOC issued</b><p className="text-slate-500 dark:text-slate-400 mt-1">Our team sent your certificate in the support chat “{tk.subject}” — open Profile → Help & Support to view it.</p></> : <><b className="text-amber-600 dark:text-amber-400">Requested — {tk.status}</b><p className="text-slate-500 dark:text-slate-400 mt-1">Our team is preparing your certificate. You will be notified when it is ready.</p></>}</div>
              ) : (
                <>
                <PinBoxes label={t('transaction_pin')} value={txPin} onChange={setTxPin} />
                <Btn className="w-full" busy={pinBusy} disabled={pinBusy} onClick={async () => { if (pinBusy) return; const pinErr = await verifyPinOnce(); if (pinErr) return setErrMsg(pinErr); setTxPin(''); setOkModal({ title: 'NOC requested ✓', rows: [['Loan', l.id], ['Status', 'Requested'], ['Delivery', 'Your certificate arrives in the Support chat']] }); addTicket('NOC request — ' + l.id, 'Hello, I have fully repaid my loan ' + l.id + ' (' + fmtMoney(l.amount) + ', total paid ' + fmtMoney(l.totalPayable) + '). Please issue my No Objection Certificate (NOC).'); toast({ kind: 'success', title: 'NOC requested', body: 'Our team will prepare your certificate and reply in Support.' }) }}>{pinBusy ? 'Verifying PIN…' : 'Request NOC for ' + l.id}</Btn>
                </>
              )}
            </Card>)})}
          </div>
        )}
      </>)}
      {view === 'apply' && db.settings.features?.loans === false && (<>
      {sectionHead('Apply Loan', 'A step-by-step application — eligibility, documents, verification, approval.')}
      <FeatureOff label="Loan applications" />
      </>)}
      {view === 'apply' && db.settings.features?.loans !== false && (<>
      {sectionHead('Apply Loan', 'A step-by-step application — eligibility, documents, verification, approval.')}
      <Card className="p-5 lg:max-w-xl lg:mx-auto">
        <h3 className="font-extrabold mb-4">Loan application</h3>
        {submittedApp ? (
          <div className="text-center py-2 anim-fade-up">
            <CheckCircle2 size={56} className="mx-auto text-emerald-600 dark:text-emerald-400" />
            <p className="font-extrabold text-lg mt-3">Application submitted for approval</p>
            <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">Your application is with our team. Loans are never auto-approved — you will be notified when an admin reviews it.</p>
            <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-1.5 text-sm tabular-nums text-left mt-4">
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Amount</span><span className="font-bold">{fmtMoney(submittedSummary?.amtBDT ?? amtBDT)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Duration</span><span className="font-bold">{submittedSummary?.mo ?? mo} months</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Monthly EMI</span><span className="font-bold">{fmtMoney(Math.round(submittedSummary?.emi ?? calc.emi))}</span></div>
              <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Status</span><span className="font-bold text-amber-600 dark:text-amber-400">Pending review</span></div>
            </div>
            <Btn variant="outline" className="w-full mt-4" onClick={() => { setSubmittedApp(false); resetWstep(); setAck(false) }}>Start a new application</Btn>
          </div>
        ) : (
          <>
            <StepBar steps={['Eligibility', 'Documents', 'Verify', 'Acknowledge']} current={wstep} />
            {wstep === 0 && (
              <div className="space-y-4 anim-fade-up">
                <Input label={`Amount in ${currency} (min ${fmtMoney(s.minLoan)} – max ${fmtMoney(s.maxLoan)})`} type="number" inputMode="decimal" autoComplete="off" value={amount} onChange={e => { setAmount(e.target.value); setAck(false); setTxPin('') }} />
                <Select label="Duration" value={months} onChange={(e: any) => { setMonths(e.target.value); setAck(false); setTxPin('') }}>
                  {[3, 6, 12, 18, 24].map(m => <option key={m} value={m}>{m} months</option>)}
                </Select>
                <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-2.5">
                  <p className="font-extrabold text-sm">Eligibility check</p>
                  <CheckLine ok={eligAmountOk}>Amount within the allowed range ({fmtMoney(s.minLoan)} – {fmtMoney(s.maxLoan)}){amtBDT > 0 && !eligAmountOk ? ' — adjust the amount' : ''}</CheckLine>
                  <CheckLine ok={eligLimitOk}>Within your {user.loanLimitOverride ? 'personal' : 'Level ' + user.level} loan limit of {fmtMoney(effLoanLimit)}{amtBDT > effLoanLimit ? ' — lower the amount or upgrade your level' : ''}</CheckLine>
                  <CheckLine ok={user.kyc !== 'unverified'} warn={user.kyc === 'pending'}>KYC: {user.kyc === 'verified' ? 'verified' : user.kyc === 'pending' ? 'submitted — under review' : 'not submitted — submit it from Profile for a faster decision'}</CheckLine>
                  <CheckLine ok={!active} warn={!!active}>{active ? 'You already have an active loan (' + active.id + ') — a new application will still be reviewed by an admin' : 'No active loan right now'}</CheckLine>
                </div>
                <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-1.5 text-sm tabular-nums">
                  <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Interest rate</span><span className="font-bold">{s.loanRatePct}% / year</span></div>
                  <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Service charge</span><span className="font-bold">0.00 USDT</span></div>
                  <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Total interest</span><span className="font-bold">{fmtMoney(Math.round(calc.interest))}</span></div>
                  <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Monthly EMI</span><span className="font-bold text-violet-600 dark:text-violet-300">{fmtMoney(Math.round(calc.emi))}</span></div>
                  <div className="flex justify-between border-t border-slate-200 dark:border-slate-700 pt-2"><span className="text-slate-500 dark:text-slate-400">Total payable</span><span className="font-extrabold">{fmtMoney(Math.round(calc.total))}</span></div>
                </div>
                <WizardNav nextLabel="Continue to documents" nextDisabled={!eligAmountOk || !eligLimitOk} onNext={() => goWstep(1)} />
              </div>
            )}
            {wstep === 1 && (
              <div className="space-y-4 anim-fade-up">
                <div className="rounded-2xl border-2 border-slate-200/70 dark:border-slate-700/60 p-4 space-y-4">
                  <p className="font-extrabold text-sm">Applicant &amp; guarantor information <span className="text-slate-500 dark:text-slate-400 font-semibold">(required at any account level)</span></p>
                  <Input label="Full name" autoComplete="name" value={appName} onChange={e => setAppName(e.target.value)} />
                  <div className="flex flex-col min-[380px]:flex-row gap-2">
                    <div className="w-full min-[380px]:w-[118px] shrink-0">
                      <Select label="Code" value={code} onChange={(e: any) => setCode(e.target.value)}>
                        {['+880', '+91', '+92', '+1', '+44', '+971', '+966', '+60'].map(c => <option key={c} value={c}>{c}</option>)}
                      </Select>
                    </div>
                    <div className="flex-1 min-w-0"><Input label="Phone number" type="tel" inputMode="tel" autoComplete="tel" value={phoneNum} onChange={e => setPhoneNum(e.target.value)} /></div>
                  </div>
                  <Input label="WhatsApp number" type="tel" inputMode="tel" autoComplete="tel" value={whatsapp} onChange={e => setWhatsapp(e.target.value)} />
                  <Select label="ID type" value={idType} onChange={(e: any) => setIdType(e.target.value)}>
                    {['National ID', 'Passport', 'Driving Licence'].map(x => <option key={x} value={x}>{x}</option>)}
                  </Select>
                  <Input label={`${idType} number`} autoCapitalize="off" autoCorrect="off" spellCheck={false} autoComplete="off" value={nid} onChange={e => setNid(e.target.value)} />
                  <div>
                    <span className="block text-xs font-semibold text-slate-500 dark:text-slate-400 mb-1.5 uppercase tracking-wide">{idType} photo</span>
                    <label className="flex items-center gap-3 rounded-2xl border-2 border-dashed border-slate-300 dark:border-slate-600 px-4 py-3 cursor-pointer">
                      {idPhoto ? <img loading="lazy" decoding="async" src={idPhoto} alt="ID document" className="w-12 h-12 rounded-xl object-cover" /> : <span className="w-12 h-12 rounded-xl bg-slate-100 dark:bg-slate-800 flex items-center justify-center text-xl">🪪</span>}
                      <span className="text-sm font-bold text-violet-600 dark:text-violet-300">{idPhoto ? 'ID photo added — tap to change' : 'Tap to upload your ' + idType + ' photo'}</span>
                      <input type="file" accept={RASTER_IMAGE_ACCEPT} className="hidden" onChange={async e => { const f = e.target.files?.[0]; e.target.value = ''; if (!f) return; try { setIdPhoto(await fileToScaledDataUrl(f)) } catch (err: any) { toast({ kind: 'error', title: err?.message || 'Could not read that image' }) } }} />
                    </label>
                  </div>
                  <div>
                    <span className="block text-xs font-semibold text-slate-500 dark:text-slate-400 mb-1.5 uppercase tracking-wide">Your photo</span>
                    <label className="flex items-center gap-3 rounded-2xl border-2 border-dashed border-slate-300 dark:border-slate-600 px-4 py-3 cursor-pointer">
                      {photo ? <img loading="lazy" decoding="async" src={photo} alt="Applicant" className="w-12 h-12 rounded-xl object-cover" /> : <span className="w-12 h-12 rounded-xl bg-slate-100 dark:bg-slate-800 flex items-center justify-center text-xl">📷</span>}
                      <span className="text-sm font-bold text-violet-600 dark:text-violet-300">{photo ? 'Photo added — tap to change' : 'Tap to upload your photo'}</span>
                      <input type="file" accept={RASTER_IMAGE_ACCEPT} className="hidden" onChange={async e => { const f = e.target.files?.[0]; e.target.value = ''; if (!f) return; try { setPhoto(await fileToScaledDataUrl(f)) } catch (err: any) { toast({ kind: 'error', title: err?.message || 'Could not read that image' }) } }} />
                    </label>
                  </div>
                  <Input label="Guarantor — full name" autoComplete="off" value={gName} onChange={e => setGName(e.target.value)} />
                  <Input label="Guarantor — mobile number" type="tel" inputMode="tel" autoComplete="off" value={gPhone} onChange={e => setGPhone(e.target.value)} />
                </div>
                <WizardNav onBack={backWstep} nextLabel="Continue to verification" onNext={() => { if (validateDocs()) goWstep(2) }} />
              </div>
            )}
            {wstep === 2 && (
              <div className="space-y-4 anim-fade-up">
                <div className="rounded-2xl bg-violet-50 dark:bg-violet-500/10 border border-violet-100 dark:border-violet-500/20 p-4">
                  <p className="font-extrabold text-sm">🤖 Document check</p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">These checks run on your device from the details you entered and flag anything that looks off — correct any field right here and they update as you type. An admin reviews your documents before any decision; loans are never auto-approved.</p>
                </div>
                {idPhoto && <img loading="lazy" decoding="async" src={idPhoto} alt="ID document" className="w-full max-h-44 object-cover rounded-2xl border border-slate-200 dark:border-slate-700" />}
                <div className="space-y-2.5">
                  <CheckLine ok={nameMatch} warn={!nameMatch}>Name on document: <b>{appName || '—'}</b>{nameMatch ? ' — matches your account name' : ' — differs from your account name (' + user.name + '); an admin will double-check it'}</CheckLine>
                  <CheckLine ok={nidFormatOk}>{idType} number format: {nidFormatOk ? 'looks valid (' + nidDigits.length + ' digits)' : idType === 'National ID' ? 'NID numbers are 10, 13 or 17 digits — yours has ' + nidDigits.length : 'looks too short — check the number'}</CheckLine>
                  <CheckLine ok={phoneOk}>Phone number: {phoneOk ? 'valid format' : 'looks incomplete'}</CheckLine>
                  <CheckLine ok={!!whatsapp.trim()}>WhatsApp number provided</CheckLine>
                  <CheckLine ok={gPhoneOk}>Guarantor mobile: {gPhoneOk ? 'valid format' : 'looks incomplete'}</CheckLine>
                  <CheckLine ok={!!idPhoto && !!photo}>Document photo and your photo attached</CheckLine>
                </div>
                <div className="rounded-2xl border-2 border-slate-200/70 dark:border-slate-700/60 p-4 space-y-4">
                  <p className="font-extrabold text-sm">Edit your details</p>
                  <Input label="Full name" autoComplete="name" value={appName} onChange={e => setAppName(e.target.value)} />
                  <Input label={`${idType} number`} autoCapitalize="off" autoCorrect="off" spellCheck={false} autoComplete="off" value={nid} onChange={e => setNid(e.target.value)} />
                  <Input label="WhatsApp number" type="tel" inputMode="tel" autoComplete="tel" value={whatsapp} onChange={e => setWhatsapp(e.target.value)} />
                  <Input label="Guarantor — full name" autoComplete="off" value={gName} onChange={e => setGName(e.target.value)} />
                  <Input label="Guarantor — mobile number" type="tel" inputMode="tel" autoComplete="off" value={gPhone} onChange={e => setGPhone(e.target.value)} />
                </div>
                <WizardNav onBack={backWstep} nextLabel="Continue to acknowledgement" onNext={() => { if (validateDocs()) goWstep(3) }} />
              </div>
            )}
            {wstep === 3 && (
              <div className="space-y-4 anim-fade-up">
                <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 space-y-1.5 text-sm tabular-nums">
                  <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Loan amount</span><span className="font-extrabold">{fmtMoney(amtBDT)}</span></div>
                  <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Duration</span><span className="font-bold">{mo} months</span></div>
                  <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Monthly EMI</span><span className="font-bold text-violet-600 dark:text-violet-300">{fmtMoney(Math.round(calc.emi))}</span></div>
                  <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Total payable</span><span className="font-bold">{fmtMoney(Math.round(calc.total))}</span></div>
                  <div className="flex justify-between border-t border-slate-200 dark:border-slate-700 pt-2"><span className="text-slate-500 dark:text-slate-400">Applicant</span><span className="font-bold">{appName}</span></div>
                  <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">{idType}</span><span className="font-bold">{nid}</span></div>
                  <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Phone</span><span className="font-bold">{code} {phoneNum}</span></div>
                  <div className="flex justify-between"><span className="text-slate-500 dark:text-slate-400">Guarantor</span><span className="font-bold">{gName} · {gPhone}</span></div>
                </div>
                <label className="flex items-start gap-3 min-h-[44px] rounded-2xl border-2 border-slate-200/70 dark:border-slate-700/60 p-4 cursor-pointer">
                  <input type="checkbox" checked={ack} onChange={e => setAck(e.target.checked)} className="mt-0.5 w-5 h-5 shrink-0 accent-violet-600" />
                  <span className="text-sm leading-relaxed">I confirm that all information and documents in this application are correct, and I agree to repay the loan in monthly instalments of <b>{fmtMoney(Math.round(calc.emi))}</b> as shown above.</span>
                </label>
                <PinBoxes label={t('transaction_pin')} value={txPin} onChange={setTxPin} />
                <WizardNav onBack={backWstep} nextLabel={pinBusy ? 'Verifying PIN…' : applyBusy ? 'Submitting…' : 'Submit for Approval'} nextBusy={applyBusy || pinBusy} nextDisabled={!ack || txPin.length !== 4 || applyBusy || pinBusy} onNext={submit} />
              </div>
            )}
          </>
        )}
      </Card>
      </>)}
      {view === 'history' && (<>
      {sectionHead('Loan History', 'Every application and loan in one place — including processing-fee payments.')}
      <h3 className="font-extrabold mt-2 mb-3">All applications & loans</h3>
      {myLoans.length === 0 ? <Card className="pb-6"><Empty title="No loans yet" body="Your loan applications and loans will appear here." /><div className="text-center -mt-4"><Btn onClick={() => go('apply')}>Apply for a loan</Btn></div></Card> : (
        <div className="space-y-2">{myLoans.map(l => (
          <Card key={l.id} className="p-4 flex items-center gap-3">
            <div className="flex-1 min-w-0"><p className="font-bold break-words tabular-nums">{l.id} · {fmtMoney(l.amount)}</p><p className="text-xs text-slate-500 dark:text-slate-400 break-words tabular-nums">{l.months} mo · EMI {fmtMoney(l.emi)} · Paid {fmtMoney(l.paid)} / {fmtMoney(l.totalPayable)} · {fmtDateTime(l.createdAt)}</p></div>
            <Badge tone={l.status === 'active' || l.status === 'repaid' ? 'green' : l.status === 'pending' ? 'amber' : 'red'}>{l.status}</Badge>
          </Card>
        ))}</div>
      )}
      </>)}
    </div>
  )
}

export function LevelPage() {
  const { user, db, toast, t, fmtAmount } = useApp()
  const [copiedKey, setCopiedKey] = useState('')
  const navigate = useNavigate()
  if (!user) return null
  const lvl = db.levels.find(l => l.level === user.level)
  const refCount = user.referralCount ?? 0
  const link = `https://novawallet.pp.ua/r/${user.referralCode}`
  const copy = (tx: string, l: string) => {
    navigator.clipboard?.writeText(tx)
    setCopiedKey(l); setTimeout(() => setCopiedKey(''), 1600)
    toast({ kind: 'success', title: l + ' copied' })
  }
  const copyBtn = (text: string, l: string) => (
    <>
      {copiedKey === l && <span className="text-xs font-extrabold text-emerald-600 dark:text-emerald-400 shrink-0">Copied</span>}
      <button onClick={() => copy(text, l)} aria-label={'Copy ' + l.toLowerCase()} className="w-11 h-11 shrink-0 flex items-center justify-center rounded-xl bg-white dark:bg-slate-900 shadow">{copiedKey === l ? <Check size={16} className="text-emerald-600 dark:text-emerald-400" /> : <Copy size={16} />}</button>
    </>
  )
  const statMoney = (bdt: number) => { const u = bdt / db.settings.bdtPerUsd; return Math.abs(u) >= 10000 ? Math.round(u).toLocaleString('en-US') : fmtAmount(bdt) }
  const pct = Math.min(100, Math.round(refCount / 50 * 100))
  const depTotal = user.depositTotalBdt ?? 0
  const depPct = Math.min(100, Math.round(depTotal / 10000 * 100))
  const bonusPct = db.settings.firstDepositBonusPct ?? 100
  return (
    <div>
      <PageHead title="My Level & Referrals" sub="Your account level, unlock progress and referral rewards" />
      <div className={`rounded-[28px] bg-gradient-to-br ${lvl?.gradient ?? 'from-violet-600 to-indigo-700'} text-white p-6 shadow-xl`}>
        <p className="text-xs uppercase tracking-widest font-bold text-white/75">Current level</p>
        <p className="font-extrabold mt-1 leading-tight text-[clamp(1.75rem,8vw,2.25rem)]">{t('level')} {user.level}</p>
        <p className="text-sm text-white/85 mt-1">{lvl?.tagline}</p>
        <div className="grid grid-cols-2 gap-3 mt-4">
          <div className="rounded-2xl bg-white/15 p-3"><p className="text-[11px] text-white/85">Daily limit (USDT)</p><p className="font-extrabold text-lg tabular-nums break-words">{statMoney(lvl?.dailyLimit ?? 0)}</p></div>
          <div className="rounded-2xl bg-white/15 p-3"><p className="text-[11px] text-white/85">Loan limit (USDT)</p><p className="font-extrabold text-lg tabular-nums break-words">{statMoney(lvl?.loanLimit ?? 0)}</p></div>
        </div>
      </div>

      {!user.hasDeposited && bonusPct > 0 && (
        <div className="rounded-[28px] bg-gradient-to-br from-amber-500 via-orange-500 to-rose-500 text-white p-5 mt-4 shadow-xl shadow-orange-500/20">
          <p className="font-extrabold text-lg">🎁 First deposit bonus — {bonusPct}% extra{bonusPct === 100 ? ' (2x!)' : ''}</p>
          <p className="text-sm text-white/90 mt-1">Deposit any amount and we match it with a {bonusPct}% bonus the moment it is approved{bonusPct === 100 ? ' — deposit 50, receive 100 total' : ''}. Every deposit also counts toward Level 2.</p>
          <Btn className="mt-3 !bg-white !text-orange-600" onClick={() => navigate('/add')}>Add Money</Btn>
        </div>
      )}

      {user.level < 2 ? (
        <Card className="p-5 mt-4">
          <p className="font-extrabold flex items-center gap-2"><Award size={18} className="text-violet-600 dark:text-violet-300" /> Unlock Level 2 — pick either way</p>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">Level 2 unlocks automatically the moment either condition is met. Cash Out and Payment need Level 2.</p>
          <div className="flex items-center gap-3 mt-4 rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4">
            {depTotal >= 10000 ? <CheckCircle2 size={22} className="text-emerald-600 dark:text-emerald-400 shrink-0" /> : <Wallet size={22} className="text-slate-500 dark:text-slate-400 shrink-0" />}
            <div className="flex-1">
              <p className="font-bold text-sm">Deposit {fmtUSDT(10000 / db.settings.bdtPerUsd)} in total</p>
              <p className="text-xs text-slate-500 dark:text-slate-400">{fmtUSDT(depTotal / db.settings.bdtPerUsd)} of {fmtUSDT(10000 / db.settings.bdtPerUsd)} deposited{depTotal > 0 && depTotal < 10000 ? ' — ' + fmtUSDT((10000 - depTotal) / db.settings.bdtPerUsd) + ' to go' : ''}</p>
              <div className="h-2 rounded-full bg-slate-200 dark:bg-slate-700 mt-2 overflow-hidden"><div className="h-full rounded-full bg-gradient-to-r from-violet-600 to-cyan-500 transition-all" style={{ width: depPct + '%' }} /></div>
            </div>
            <Btn onClick={() => navigate('/add')}>Add Money</Btn>
          </div>
          <div className="flex items-center gap-3 mt-3 rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4">
            <HandCoins size={22} className="text-slate-500 dark:text-slate-400 shrink-0" />
            <div className="flex-1">
              <p className="font-bold text-sm">Refer 50 friends</p>
              <p className="text-xs text-slate-500 dark:text-slate-400">{refCount}/50 active referrals</p>
              <div className="h-2 rounded-full bg-slate-200 dark:bg-slate-700 mt-2 overflow-hidden"><div className="h-full rounded-full bg-gradient-to-r from-violet-600 to-cyan-500 transition-all" style={{ width: pct + '%' }} /></div>
            </div>
            <Btn variant="outline" onClick={() => navigate('/referral')}>Invite</Btn>
          </div>
        </Card>
      ) : (
        <Card className="p-5 mt-4">
          <p className="font-extrabold flex items-center gap-2"><CheckCircle2 size={18} className="text-emerald-600 dark:text-emerald-400" /> Level 2 unlocked</p>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">Cash Out, Payment and higher limits are active on your account.{user.level < 4 ? ' Levels 3 and 4 are granted by admin review.' : ''}</p>
        </Card>
      )}

      <div className="grid grid-cols-2 gap-3 mt-4">
        <Card className="p-4"><p className="text-[11px] text-slate-500 dark:text-slate-400 uppercase font-bold">Active referrals</p><p className="font-extrabold mt-1 tabular-nums leading-tight text-[clamp(1.25rem,6vw,1.5rem)]">{refCount}</p><p className="text-[11px] text-slate-500 dark:text-slate-400">of {user.referralTotal ?? refCount} total joined</p></Card>
        <Card className="p-4"><p className="text-[11px] text-slate-500 dark:text-slate-400 uppercase font-bold">Referral earnings (USDT)</p><p className="font-extrabold mt-1 tabular-nums break-words leading-tight text-[clamp(1.25rem,6vw,1.5rem)] text-emerald-600 dark:text-emerald-400">{statMoney(user.referralEarningsBdt ?? 0)}</p><p className="text-[11px] text-slate-500 dark:text-slate-400">from referred users' deposits</p></Card>
      </div>

      <Card className="p-5 mt-4 space-y-3">
        <div className="flex items-center gap-2 rounded-2xl bg-slate-50 dark:bg-slate-800/70 px-4 py-3">
          <div className="flex-1 min-w-0"><p className="text-[11px] text-slate-500 dark:text-slate-400 uppercase font-bold">Your referral code</p><p className="font-mono font-extrabold text-lg break-all">{user.referralCode}</p></div>
          {copyBtn(user.referralCode, 'Code')}
        </div>
        <div className="flex items-center gap-2 rounded-2xl bg-slate-50 dark:bg-slate-800/70 px-4 py-3">
          <div className="flex-1 min-w-0"><p className="text-[11px] text-slate-500 dark:text-slate-400 uppercase font-bold">Referral link</p><p className="font-mono text-xs break-all">{link}</p></div>
          {copyBtn(link, 'Link')}
        </div>
        <Btn className="w-full" onClick={() => { if (navigator.share) navigator.share({ title: 'Join NovaWallet', text: 'Join NovaWallet with my code ' + user.referralCode, url: link }); else copy(link, 'Link') }}><Share2 size={16} /> Share invite</Btn>
        <Btn variant="outline" className="w-full" onClick={() => navigate('/referral')}>Open the full Referral page</Btn>
      </Card>
    </div>
  )
}
