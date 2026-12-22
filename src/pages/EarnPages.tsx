import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useApp } from '../lib/store'
import { Btn, Card, Modal } from '../components/ui'
import { PageHead } from './Services'
import { byNewest, fmtUSDT, fmtDateTime, fmtUsdtBdt } from '../lib/utils'
import { ADS_PER_DAY, CHECKIN_REWARDS, EARN_TASKS, QUIZ_PER_CORRECT, SCRATCH_PER_DAY, SPINS_PER_DAY, WHEEL_PRIZES, type QuizQ } from '../lib/earn'
import { apiGet } from '../lib/api'

const todayStr = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dhaka' })
const yesterdayStr = () => { const t = new Date(todayStr() + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() - 1); return t.toISOString().slice(0, 10) }

const REWARD_TITLES = ['Daily check-in reward', 'Watched ad reward', 'Spin Wheel reward', 'Scratch card reward', 'Task reward:', 'Daily quiz reward']
const isRewardTx = (x: { category: string; title: string }) => x.category === 'earn' && REWARD_TITLES.some(t => x.title.startsWith(t))
const isToday = (iso: string) => new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Asia/Dhaka' }) === todayStr()

export function EarnSummary() {
  const { db, user } = useApp()
  if (!user) return null
  const rate = db.settings.bdtPerUsd
  const earned = db.txs.filter(x => x.userId === user.id && isRewardTx(x) && isToday(x.createdAt)).reduce((a, x) => a + x.amount, 0)
  return (
    <Card className="p-4 mb-4 flex items-center gap-3 !bg-gradient-to-r from-violet-600/10 to-cyan-500/10 !border-violet-200/60 dark:!border-violet-500/20">
      <span className="text-2xl">💰</span>
      <div className="flex-1 min-w-0">
        <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">Earned today from rewards</p>
        <p className="font-extrabold leading-tight tabular-nums break-words text-[clamp(1rem,5vw,1.125rem)]">{fmtUSDT(earned / rate)}</p>
      </div>
      <span className="text-[11px] font-extrabold px-2 py-1 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 shrink-0">PAID IN USDT</span>
    </Card>
  )
}

export function EarnHistory() {
  const { db, user } = useApp()
  if (!user) return null
  const rate = db.settings.bdtPerUsd
  const rows = byNewest(db.txs.filter(x => x.userId === user.id && isRewardTx(x))).slice(0, 5)
  if (!rows.length) return (
    <>
      <h3 className="font-extrabold mt-6 mb-3">Recent rewards</h3>
      <Card className="p-6 text-center">
        <p className="font-bold">No rewards yet</p>
        <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">Rewards you earn will appear here, paid in USDT.</p>
        <Link to="/earn" className="inline-flex items-center min-h-[44px] mt-3 px-5 rounded-2xl bg-gradient-to-r from-violet-600 to-indigo-600 text-white text-sm font-semibold">See all ways to earn</Link>
      </Card>
    </>
  )
  return (
    <>
      <h3 className="font-extrabold mt-6 mb-3">Recent rewards</h3>
      <div className="space-y-2">{rows.map(x => (
        <Card key={x.id} className="p-3.5 flex items-center gap-3">
          <div className="flex-1 min-w-0"><p className="font-bold text-sm break-words">{x.title}</p><p className="text-xs text-slate-500 dark:text-slate-400">{fmtDateTime(x.createdAt)}</p></div>
          <span className="font-extrabold text-emerald-600 dark:text-emerald-400 tabular-nums break-words text-right shrink-0">+{fmtUSDT(x.amount / rate)}</span>
        </Card>
      ))}</div>
    </>
  )
}

function Pips({ total, used, color = 'bg-violet-500' }: { total: number; used: number; color?: string }) {
  return (
    <div className="flex items-center gap-1.5">
      {Array.from({ length: total }).map((_, i) => <span key={i} className={`h-2 flex-1 rounded-full ${i < used ? color : 'bg-slate-200 dark:bg-slate-700'}`} />)}
    </div>
  )
}

function BackLink() {
  const { t } = useApp()
  return <Link to="/earn" className="inline-flex items-center gap-1 min-h-[44px] text-sm font-bold text-violet-600 dark:text-violet-300 mb-3">← {t('earn_back')}</Link>
}

/* ---------------- Daily Check-in ---------------- */
export function CheckinPage() {
  const { earnInfo, claimCheckin, toast, db } = useApp()
  const usd = (bdt: number) => fmtUsdtBdt(bdt, db.settings.bdtPerUsd)
  const info = earnInfo()
  const claimed = info.lastCheckin === todayStr()
  const continuing = info.lastCheckin === yesterdayStr()
  const filled = claimed ? ((info.streak - 1) % 7) + 1 : continuing ? info.streak % 7 : 0
  const nextReward = CHECKIN_REWARDS[filled % 7]
  const [claiming, setClaiming] = useState(false)
  const claim = async () => {
    if (claiming) return
    setClaiming(true)
    const r = await claimCheckin().finally(() => setClaiming(false))
    if (r.err) return toast({ kind: 'error', title: r.err })
    toast({ kind: 'success', title: 'Check-in reward ✓', body: '+' + usd(r.amount ?? 0) + ' · Day ' + r.streak + ' streak · Added to your balance — come back tomorrow for the next reward.' })
  }
  return (
    <div>
      <BackLink />
      <PageHead title="Daily Check-in" sub="Check in every day to build your streak — longer streaks pay more." />
      <EarnSummary />
      <Card className="p-5 lg:max-w-xl lg:mx-auto">
        <div className="flex items-center justify-between gap-3 mb-4">
          <div><p className="text-xs text-slate-500 dark:text-slate-400 font-bold uppercase">Current streak</p><p className="text-2xl font-extrabold">🔥 {info.streak} day{info.streak === 1 ? '' : 's'}</p></div>
          <div className="text-right min-w-0"><p className="text-xs text-slate-500 dark:text-slate-400 font-bold uppercase">{claimed ? "Tomorrow's reward" : "Today's reward"}</p><p className="font-extrabold text-emerald-600 dark:text-emerald-400 tabular-nums break-words leading-tight text-[clamp(1.1rem,6vw,1.5rem)]">{usd(nextReward)}</p></div>
        </div>
        <div className="grid grid-cols-7 gap-1.5 mb-5">
          {CHECKIN_REWARDS.map((r, i) => (
            <div key={i} className={`rounded-xl py-2.5 text-center border-2 ${i < filled ? 'bg-emerald-500 border-emerald-500 text-white' : i === filled && !claimed ? 'border-violet-500 bg-violet-50 dark:bg-violet-500/10' : 'border-slate-200 dark:border-slate-700'}`}>
              <p className="text-sm">{i < filled ? '✓' : '🎁'}</p>
              <p className="text-[11px] font-extrabold mt-0.5 tabular-nums break-words leading-tight">{usd(r)}</p>
              <p className="text-[10px] opacity-80 font-bold">Day {i + 1}</p>
            </div>
          ))}
        </div>
        <Btn className="w-full py-3.5" busy={claiming} disabled={claimed || claiming} onClick={claim}>{claimed ? '✓ Claimed today — see you tomorrow' : claiming ? 'Claiming…' : 'Claim ' + usd(nextReward)}</Btn>
        <p className="text-xs text-slate-500 dark:text-slate-400 text-center mt-3">Rewards go straight to your available balance. Missing a day restarts the streak.</p>
      </Card>
      <EarnHistory />
    </div>
  )
}

/* ---------------- View Ads (Adsterra Banner 300x250, in-card) ---------------- */
function AdsterraBanner({ cycle }: { cycle: number }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    // Re-run the invoke on EVERY cycle: Adsterra serves a fresh banner (and
    // counts a new impression) each time its script executes. Loading it
    // only once made ten watches show — and count as — a single ad.
    el.innerHTML = ''
    ;(window as unknown as { atOptions?: unknown }).atOptions = {
      key: 'dfa6ed35125429e4aa96f8b0a2ae7b6b',
      format: 'iframe',
      height: 250,
      width: 300,
      params: {},
    }
    const s = document.createElement('script')
    s.src = 'https://bauval.org/22/dfa6ed35125429e4aa96f8b0a2ae7b6b'
    s.async = true
    s.setAttribute('data-cfasync', 'false')
    el.appendChild(s)
  }, [cycle])
  return <div ref={ref} className="w-[300px] max-w-full min-h-[250px]" />
}
const AD_INVOKE_URL = 'https://bauval.org/22/dfa6ed35125429e4aa96f8b0a2ae7b6b'
async function adBlockerActive(): Promise<boolean> {
  // 1) Cosmetic-filter bait — AdGuard / uBlock element hiding kills the bait box
  try {
    const bait = document.createElement('div')
    bait.className = 'adsbygoogle ad-banner ad-slot textads banner_ad pub_300x250'
    bait.style.cssText = 'position:absolute;top:-20px;left:-20px;width:12px;height:12px;pointer-events:none;'
    document.body.appendChild(bait)
    await new Promise(r => setTimeout(r, 150))
    const cs = getComputedStyle(bait)
    const hidden = bait.offsetHeight === 0 || cs.display === 'none' || cs.visibility === 'hidden'
    bait.remove()
    if (hidden) return true
  } catch { /* ignore */ }
  // 2) Network test — DNS-level blockers (e.g. AdGuard Private DNS) kill the ad domain itself
  try {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), 4000)
    await fetch(AD_INVOKE_URL + '?nwprobe=' + Date.now(), { mode: 'no-cors', signal: ctrl.signal, cache: 'no-store' })
    clearTimeout(t)
    return false
  } catch { return true }
}
export function AdsPage() {
  const { earnInfo, watchAdReward, toast, db, user, t } = useApp()
  const usd = (bdt: number) => fmtUsdtBdt(bdt, db.settings.bdtPerUsd)
  const info = earnInfo()
  const left = ADS_PER_DAY - info.ads
  // A watched-but-unclaimed ad locks the next watch until it is claimed —
  // the lock survives leaving and re-entering the page.
  const pendingKey = 'nw.adPending.' + (user?.id ?? '')
  const [phase, setPhase] = useState<'idle' | 'watching' | 'done'>(() => { try { return localStorage.getItem(pendingKey) ? 'done' : 'idle' } catch { return 'idle' } })
  const [adCycle, setAdCycle] = useState(0)
  const [claiming, setClaiming] = useState(false)
  const claimLock = useRef(false)
  const [progress, setProgress] = useState(0)
  const [checking, setChecking] = useState(false)
  useEffect(() => {
    if (left <= 0 && phase === 'done') { try { localStorage.removeItem(pendingKey) } catch { /* ignore */ } setPhase('idle'); setProgress(0) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [left])
  const [blockWarn, setBlockWarn] = useState(false)
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)
  useEffect(() => () => { if (timer.current) clearInterval(timer.current) }, [])
  const startWatch = () => {
    setAdCycle(c => c + 1) // a fresh ad for every watch
    setPhase('watching'); setProgress(0)
    timer.current = setInterval(() => {
      setProgress(p => {
        if (p >= 100) {
          if (timer.current) clearInterval(timer.current)
          try { localStorage.setItem(pendingKey, '1') } catch { /* ignore */ }
          setPhase('done'); return 100
        }
        return p + 1
      })
    }, 100)
  }
  const watch = async () => {
    if (checking || phase !== 'idle') return
    setChecking(true)
    const blocked = await adBlockerActive()
    setChecking(false)
    if (blocked) { setBlockWarn(true); return }
    startWatch()
  }
  const claim = async () => {
    if (claimLock.current) return // one watch = one claim; ignore extra taps
    claimLock.current = true; setClaiming(true)
    const r = await watchAdReward()
    claimLock.current = false; setClaiming(false)
    if (r.err) {
      // Clear the pending phase on ANY claim error — a watched ad whose
      // claim failed (already claimed / cap reached / network) must not
      // leave the page stuck on "Claim reward" forever.
      try { localStorage.removeItem(pendingKey) } catch { /* ignore */ }
      setPhase('idle'); setProgress(0)
      return toast({ kind: 'error', title: r.err })
    }
    try { localStorage.removeItem(pendingKey) } catch { /* ignore */ }
    toast({ kind: 'success', title: 'Ad reward ✓', body: '+' + usd(r.amount ?? 0) + ' · ' + (r.left ?? 0) + ' ads left today · Added to your balance' })
    setPhase('idle'); setProgress(0)
  }
  return (
    <div>
      <BackLink />
      <PageHead title="View Ads" sub={`Watch a short ad and earn ${usd(2)}–${usd(8)} each time. ${left} of ${ADS_PER_DAY} left today.`} />
      <EarnSummary />
      <Card className="p-5 lg:max-w-xl lg:mx-auto">
        <p className="text-[11px] font-bold uppercase tracking-widest text-slate-500 dark:text-slate-400 text-center">Advertisement</p>
        <div className="relative mt-3 rounded-3xl overflow-hidden bg-slate-100 dark:bg-slate-800/60 min-h-[250px] flex items-center justify-center">
          <AdsterraBanner cycle={adCycle} />
          {phase === 'watching' && <div className="absolute inset-x-0 bottom-0 h-1.5 bg-black/25"><div className="h-full bg-violet-500 transition-all" style={{ width: progress + '%' }} /></div>}
        </div>
        {phase === 'watching' && <p className="text-center text-xs font-bold text-slate-500 dark:text-slate-400 mt-2">Your ad is playing — keep this page open…</p>}
        <div className="mt-4"><Pips total={ADS_PER_DAY} used={info.ads} /><p className="text-[11px] font-bold text-slate-500 dark:text-slate-400 mt-1.5">{info.ads} of {ADS_PER_DAY} ads watched today</p></div>
        {phase === 'watching' && <p className="text-center text-sm font-bold text-slate-500 dark:text-slate-400 mt-4">Watching ad… {Math.ceil((100 - progress) / 10)}s</p>}
        {phase === 'idle' && <Btn className="w-full py-3.5 mt-4" busy={checking} disabled={left <= 0 || checking} onClick={watch}>{left <= 0 ? 'No ads left today' : checking ? 'Checking…' : '▶ Watch ad (10s)'}</Btn>}
        {phase === 'done' && <Btn className="w-full py-3.5 mt-4" busy={claiming} disabled={claiming} onClick={claim}>{claiming ? 'Claiming…' : 'Claim reward'}</Btn>}
        {phase === 'done' && <p className="text-xs font-bold text-amber-600 dark:text-amber-400 text-center mt-2">Claim this reward to unlock the next ad.</p>}
        <p className="text-xs text-slate-500 dark:text-slate-400 text-center mt-3">The reward is credited to your available balance as soon as you claim it.</p>
      </Card>
      <EarnHistory />
      <Modal open={blockWarn} onClose={() => setBlockWarn(false)} title="⚠ Ad Blocker Detected">
        <p className="text-sm text-slate-500 dark:text-slate-400">It looks like <b>AdGuard</b> or another ad blocker is turned on. While it is active, ads can't load — so ad rewards can't be earned here.</p>
        <p className="text-sm text-slate-500 dark:text-slate-400 mt-2">Please turn off your ad blocker for <b>novawallet.pp.ua</b>. If you use AdGuard Private DNS, set your phone's Private DNS to <b>Automatic</b>. Then tap Try Again.</p>
        <div className="flex gap-2 mt-5">
          <Btn className="flex-1 py-3" onClick={() => { setBlockWarn(false); void watch() }}>Try Again</Btn>
          <Btn variant="ghost" className="flex-1 py-3" onClick={() => setBlockWarn(false)}>{t('cancel')}</Btn>
        </div>
      </Modal>
    </div>
  )
}

/* ---------------- Spin Wheel ---------------- */
const SEG_COLORS = ['#7c3aed', '#06b6d4', '#f59e0b', '#ec4899', '#10b981', '#64748b', '#8b5cf6', '#f43f5e']
export function SpinPage() {
  const { earnInfo, spinReward, toast, db } = useApp()
  const usd = (bdt: number) => fmtUsdtBdt(bdt, db.settings.bdtPerUsd)
  const info = earnInfo()
  const left = SPINS_PER_DAY - info.spins
  const [rot, setRot] = useState(0)
  const [spinning, setSpinning] = useState(false)
  const [claiming, setClaiming] = useState(false)
  const [lastPrize, setLastPrize] = useState<number | null>(null)
  const gradient = 'conic-gradient(from 0deg, ' + WHEEL_PRIZES.map((_, i) => `${SEG_COLORS[i]} ${i * 45}deg ${(i + 1) * 45}deg`).join(', ') + ')'
  const spin = async () => {
    if (claiming || spinning) return
    setClaiming(true)
    const r = await spinReward().finally(() => setClaiming(false))
    if (r.err) return toast({ kind: 'error', title: r.err })
    const seg = 45
    const targetMod = (360 - ((r.index ?? 0) * seg + seg / 2) + 360) % 360
    const delta = (targetMod - (rot % 360) + 360) % 360
    setRot(rot + 360 * 5 + delta)
    setSpinning(true); setLastPrize(null)
    setTimeout(() => {
      setSpinning(false); setLastPrize(r.prize ?? 0)
      if ((r.prize ?? 0) > 0) toast({ kind: 'success', title: '🎉 You won ' + usd(r.prize ?? 0), body: 'Added to your balance. ' + (r.left ?? 0) + ' spins left today.' })
      else toast({ kind: 'info', title: 'No prize this time', body: (r.left ?? 0) + ' spins left today — try again!' })
    }, 4300)
  }
  return (
    <div>
      <BackLink />
      <PageHead title="Spin Wheel" sub={`Spin the wheel and win up to ${usd(50)}. ${left} of ${SPINS_PER_DAY} free spins left today.`} />
      <EarnSummary />
      <Card className="p-5 flex flex-col items-center lg:max-w-xl lg:mx-auto">
        <div className="relative w-64 h-64 sm:w-72 sm:h-72">
          <div className="absolute left-1/2 -translate-x-1/2 -top-1 z-10 text-2xl">▼</div>
          <div className="w-full h-full rounded-full border-8 border-white dark:border-slate-700 shadow-xl relative overflow-hidden" style={{ background: gradient, transform: `rotate(${rot}deg)`, transition: spinning ? 'transform 4.2s cubic-bezier(0.12, 0.8, 0.08, 1)' : 'none' }}>
            {WHEEL_PRIZES.map((p, i) => (
              <div key={i} className="absolute inset-0 flex justify-center" style={{ transform: `rotate(${i * 45 + 22.5}deg)` }}>
                <span className="mt-4 text-white font-extrabold text-sm drop-shadow tabular-nums">{p === 0 ? '✕' : (p / db.settings.bdtPerUsd).toFixed(2)}</span>
              </div>
            ))}
          </div>
          <div className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-14 h-14 rounded-full bg-white dark:bg-slate-800 shadow flex items-center justify-center text-xl">🎡</div>
        </div>
        {lastPrize !== null && <p className="font-extrabold mt-4">{lastPrize > 0 ? '🎉 You won ' + usd(lastPrize) : 'No prize — better luck next spin!'}</p>}
        <div className="w-full mt-4"><Pips total={SPINS_PER_DAY} used={info.spins} /><p className="text-[11px] font-bold text-slate-500 dark:text-slate-400 mt-1.5 text-center">Wheel prizes: {[...new Set(WHEEL_PRIZES)].sort((a, b) => a - b).map(x => (x / db.settings.bdtPerUsd).toFixed(2)).join(' · ')} USDT</p></div>
        <Btn className="w-full py-3.5 mt-4" busy={claiming} disabled={spinning || claiming || left <= 0} onClick={spin}>{spinning ? 'Spinning…' : claiming ? 'Please wait…' : left <= 0 ? 'No spins left today' : 'Spin now (free)'}</Btn>
      </Card>
      <EarnHistory />
    </div>
  )
}

/* ---------------- Complete Tasks ---------------- */
export function TasksPage() {
  const { earnInfo, completeEarnTask, toast, db, user } = useApp()
  const navigate = useNavigate()
  const usd = (bdt: number) => fmtUsdtBdt(bdt, db.settings.bdtPerUsd)
  const info = earnInfo()
  const [phase, setPhase] = useState<Record<string, number>>({})
  const timers = useRef<Record<string, ReturnType<typeof setInterval>>>({})
  useEffect(() => () => { Object.values(timers.current).forEach(clearInterval) }, [])
  const start = (id: string) => {
    setPhase(p => ({ ...p, [id]: 5 }))
    timers.current[id] = setInterval(() => {
      setPhase(p => {
        const v = (p[id] ?? 0) - 1
        if (v <= 0) { clearInterval(timers.current[id]); return { ...p, [id]: 0 } }
        return { ...p, [id]: v }
      })
    }, 1000)
  }
  const [claimingId, setClaimingId] = useState<string | null>(null)
  const claim = async (id: string) => {
    if (claimingId) return
    setClaimingId(id)
    const r = await completeEarnTask(id).finally(() => setClaimingId(null))
    if (r.err) return toast({ kind: 'error', title: r.err })
    toast({ kind: 'success', title: 'Task reward ✓', body: (EARN_TASKS.find(x => x.id === id)?.title ?? id) + ' · +' + usd(r.amount ?? 0) + ' · Added to your balance' })
  }
  return (
    <div>
      <BackLink />
      <PageHead title="Complete Tasks" sub="Finish simple tasks and earn USDT for each one. Tasks can be completed once." />
      <EarnSummary />
      <Card className="p-4 mb-4">
        <div className="flex justify-between text-xs font-bold text-slate-500 dark:text-slate-400 mb-2"><span>{info.tasksDone.length} of {EARN_TASKS.length} tasks completed</span><span>Total value {usd(EARN_TASKS.reduce((a, x) => a + x.reward, 0))}</span></div>
        <Pips total={EARN_TASKS.length} used={info.tasksDone.length} color="bg-emerald-500" />
      </Card>
      <div className="space-y-2.5 lg:grid lg:grid-cols-2 lg:gap-2.5 lg:space-y-0">
        {EARN_TASKS.map(task => {
          const gateReady = task.id === 'first_deposit' ? !!user?.hasDeposited : task.id === 'install_app' ? !!user?.appBonusAt : null
          const goLink = task.id === 'first_deposit' ? '/add' : task.id === 'install_app' ? '/install' : null
          const done = info.tasksDone.includes(task.id)
          const counting = phase[task.id] !== undefined && phase[task.id] > 0
          const ready = phase[task.id] === 0
          return (
            <Card key={task.id} className="p-4 flex items-center gap-3">
              <span className="text-2xl w-11 h-11 rounded-2xl bg-violet-50 dark:bg-violet-500/10 flex items-center justify-center shrink-0">{task.icon}</span>
              <div className="flex-1 min-w-0">
                <p className="font-bold text-sm">{task.title}</p>
                <p className="text-xs text-slate-500 dark:text-slate-400">{task.desc}</p>
                <p className="text-xs font-extrabold text-emerald-600 dark:text-emerald-400 mt-0.5 tabular-nums">Reward {usd(task.reward)}</p>
              </div>
              {done ? <span className="font-extrabold text-emerald-600 dark:text-emerald-400 text-sm shrink-0">✓ Done</span>
                : counting ? <Btn className="shrink-0" disabled>Verifying… {phase[task.id]}s</Btn>
                : gateReady === false && goLink ? <Btn className="shrink-0" onClick={() => navigate(goLink)}>Start</Btn>
                : gateReady === true || ready ? <Btn className="shrink-0" busy={claimingId === task.id} disabled={claimingId === task.id} onClick={() => claim(task.id)}>{claimingId === task.id ? 'Claiming…' : 'Claim ' + usd(task.reward)}</Btn>
                : <Btn className="shrink-0" onClick={() => start(task.id)}>Start</Btn>}
            </Card>
          )
        })}
      </div>
      <EarnHistory />
    </div>
  )
}


/* ---------------- Scratch Card ----------------
   The prize is decided by the server (scratchDraw) the moment the card is
   drawn; scratching the canvas cover only REVEALS that already-decided
   prize — it never changes the outcome. A tap-to-reveal button does the
   same for anyone who can't scratch. The result toast fires on reveal,
   not on draw, so it never spoils the card. */
export function ScratchPage() {
  const { earnInfo, scratchDraw, toast, db, t } = useApp()
  const usd = (bdt: number) => fmtUsdtBdt(bdt, db.settings.bdtPerUsd)
  const info = earnInfo()
  const left = SCRATCH_PER_DAY - info.scratches
  const [claiming, setClaiming] = useState(false)
  const [prize, setPrize] = useState<number | null>(null)
  const [prizeLeft, setPrizeLeft] = useState(0)
  const [revealed, setRevealed] = useState(false)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const scratching = useRef(false)
  const reveal = () => {
    if (prize === null || revealed) return
    setRevealed(true)
    if (prize > 0) toast({ kind: 'success', title: '🎉 ' + t('earn_won') + ' ' + usd(prize), body: t('scratch_added') + ' · ' + prizeLeft + ' ' + t('scratch_left') })
    else toast({ kind: 'info', title: t('earn_no_prize'), body: prizeLeft + ' ' + t('scratch_left') })
  }
  // Paint the scratch-off cover whenever a fresh (unrevealed) card arrives.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || prize === null || revealed) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const w = canvas.clientWidth, h = canvas.clientHeight
    if (!w || !h) return
    canvas.width = w * dpr; canvas.height = h * dpr
    const ctx = canvas.getContext('2d'); if (!ctx) return
    ctx.scale(dpr, dpr)
    const grad = ctx.createLinearGradient(0, 0, w, h)
    grad.addColorStop(0, '#94a3b8'); grad.addColorStop(0.5, '#cbd5e1'); grad.addColorStop(1, '#64748b')
    ctx.fillStyle = grad; ctx.fillRect(0, 0, w, h)
    ctx.fillStyle = 'rgba(255,255,255,0.35)'
    for (let x = 8; x < w; x += 22) for (let y = 8; y < h; y += 22) { ctx.beginPath(); ctx.arc(x, y, 2.5, 0, Math.PI * 2); ctx.fill() }
    ctx.fillStyle = '#334155'; ctx.textAlign = 'center'
    ctx.font = '800 17px system-ui, sans-serif'
    ctx.fillText('🎟️ Scratch here', w / 2, h / 2 - 4)
    ctx.font = '600 12px system-ui, sans-serif'
    ctx.fillText('Drag your finger or mouse to reveal', w / 2, h / 2 + 18)
  }, [prize, revealed])
  const eraseAt = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current; if (!canvas) return
    const rect = canvas.getBoundingClientRect()
    const ctx = canvas.getContext('2d'); if (!ctx) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    ctx.save(); ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.globalCompositeOperation = 'destination-out'
    ctx.beginPath(); ctx.arc(clientX - rect.left, clientY - rect.top, 26, 0, Math.PI * 2); ctx.fill()
    ctx.restore()
  }
  const clearedEnough = () => {
    const canvas = canvasRef.current; if (!canvas) return false
    const ctx = canvas.getContext('2d'); if (!ctx) return false
    try {
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let clear = 0, total = 0
      for (let i = 3; i < data.length; i += 4 * 37) { total++; if (data[i] === 0) clear++ }
      return total > 0 && clear / total > 0.45
    } catch { return false }
  }
  const draw = async () => {
    if (claiming) return // one tap = one server roll; no re-roll while claiming
    setClaiming(true)
    const r = await scratchDraw().finally(() => setClaiming(false))
    if (r.err) return toast({ kind: 'error', title: r.err })
    setPrize(r.prize ?? 0); setPrizeLeft(r.left ?? 0); setRevealed(false)
  }
  const covered = prize !== null && !revealed
  return (
    <div>
      <BackLink />
      <PageHead title={t('scratch_title')} sub={`${t('scratch_sub')} ${left} ${t('scratch_left')}.`} />
      <EarnSummary />
      <Card className="p-5 flex flex-col items-center lg:max-w-xl lg:mx-auto">
        <div className={`relative w-full max-w-xs aspect-[8/5] rounded-3xl overflow-hidden flex flex-col items-center justify-center text-white shadow-xl bg-gradient-to-br ${prize === null ? 'from-slate-400 to-slate-600' : prize > 0 ? 'from-emerald-500 to-teal-600' : 'from-rose-500 to-pink-600'}`}>
          <span className="text-4xl">{prize === null ? '🎟️' : prize > 0 ? '🎉' : '😢'}</span>
          <p className="font-extrabold text-xl mt-2 tabular-nums break-words px-3 text-center">{prize === null ? t('scratch_win') : prize > 0 ? usd(prize) : t('scratch_no_prize')}</p>
          <p className="text-xs text-white/85 mt-1 px-3 text-center">{prize === null ? t('scratch_decided') : t('scratch_added')}</p>
          {covered && (
            <canvas ref={canvasRef} aria-label="Scratch-off cover — drag to reveal your prize"
              className="absolute inset-0 w-full h-full touch-none cursor-pointer"
              onPointerDown={e => { scratching.current = true; (e.target as HTMLElement).setPointerCapture?.(e.pointerId); eraseAt(e.clientX, e.clientY) }}
              onPointerMove={e => { if (scratching.current) eraseAt(e.clientX, e.clientY) }}
              onPointerUp={() => { scratching.current = false; if (clearedEnough()) reveal() }}
              onPointerCancel={() => { scratching.current = false }} />
          )}
        </div>
        <p className="text-xs text-slate-500 dark:text-slate-400 text-center mt-3 leading-relaxed">Your prize is decided by the server the moment you draw a card — scratching only reveals it, it never changes the outcome.</p>
        {covered && <Btn variant="outline" className="mt-3" onClick={reveal}>Tap to reveal instead</Btn>}
        <div className="w-full mt-4"><Pips total={SCRATCH_PER_DAY} used={info.scratches} /></div>
        <Btn className="w-full py-3.5 mt-4" busy={claiming} disabled={claiming || left <= 0 || covered} onClick={draw}>{claiming ? t('scratching') : left <= 0 ? t('scratch_none_left') : covered ? 'Scratch your card to reveal' : prize === null ? t('scratch_now') : t('scratch_another')}</Btn>
      </Card>
      <EarnHistory />
    </div>
  )
}

/* ---------------- Daily Quiz ----------------
   Questions are fetched from GET /v1/earn/quiz (no answers client-side);
   answers are sent as an array and the SERVER scores them. */
export function QuizPage() {
  const { earnInfo, submitQuiz, toast, db, t } = useApp()
  const usd = (bdt: number) => fmtUsdtBdt(bdt, db.settings.bdtPerUsd)
  const info = earnInfo()
  const playedToday = info.quizDay === todayStr()
  // Questions come from the server WITHOUT answers; the server scores the
  // submitted answer indexes. Nothing answer-like ships in the bundle.
  const [questions, setQuestions] = useState<QuizQ[] | null>(null)
  const [loadErr, setLoadErr] = useState(false)
  const [answers, setAnswers] = useState<(number | null)[]>([])
  const [claiming, setClaiming] = useState(false)
  const [result, setResult] = useState<{ amount: number; correct: number } | null>(null)
  const load = () => {
    setLoadErr(false); setQuestions(null)
    apiGet('/v1/earn/quiz').then(r => {
      const raw = r?.questions ?? r?.quiz?.questions ?? r?.items ?? (Array.isArray(r) ? r : null)
      if (!Array.isArray(raw) || !raw.length) { setLoadErr(true); return }
      const qs: QuizQ[] = raw.map((x: any) => ({ q: String(x.q ?? x.question ?? ''), options: (x.options ?? x.choices ?? []).map(String) })).filter(x => x.q && x.options.length >= 2)
      if (!qs.length) { setLoadErr(true); return }
      setQuestions(qs); setAnswers(qs.map(() => null))
    }).catch(() => setLoadErr(true))
  }
  useEffect(() => { if (!playedToday) load() }, []) // eslint-disable-line react-hooks/exhaustive-deps
  const allAnswered = !!questions && answers.length === questions.length && answers.every(a => a !== null)
  const submit = async () => {
    if (claiming || !allAnswered || !questions) return
    setClaiming(true)
    const r = await submitQuiz(answers as number[]).finally(() => setClaiming(false))
    if (r.err) return toast({ kind: 'error', title: r.err })
    setResult({ amount: r.amount ?? 0, correct: r.correct ?? 0 })
    if ((r.amount ?? 0) > 0) toast({ kind: 'success', title: t('quiz_reward'), body: (r.correct ?? 0) + '/' + questions.length + ' ' + t('quiz_correct') + ' · +' + usd(r.amount ?? 0) + ' · ' + t('quiz_earned') })
    else toast({ kind: 'info', title: t('quiz_done'), body: (r.correct ?? 0) + '/' + questions.length + ' ' + t('quiz_correct') })
  }
  return (
    <div>
      <BackLink />
      <PageHead title={t('quiz_title')} sub={`${t('quiz_sub_a')} ${questions?.length ?? ''} ${t('quiz_sub_b')} ${usd(QUIZ_PER_CORRECT)} ${t('quiz_sub_c')}`} />
      <EarnSummary />
      {result && questions ? (
        <Card className="p-5 text-center">
          <span className="text-4xl">{result.amount > 0 ? '🎉' : '📚'}</span>
          <p className="font-extrabold text-xl mt-2">{result.correct}/{questions.length} {t('quiz_correct')}</p>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">{result.amount > 0 ? '+' + usd(result.amount) + ' — ' + t('quiz_earned') + '.' : t('quiz_no_reward')}</p>
        </Card>
      ) : playedToday ? (
        <Card className="p-5 text-center">
          <span className="text-4xl">✓</span>
          <p className="font-extrabold text-lg mt-2">{t('quiz_played_title')}</p>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">{t('quiz_played_body')}</p>
        </Card>
      ) : loadErr ? (
        <Card className="p-5 text-center">
          <span className="text-4xl">⚠️</span>
          <p className="font-extrabold text-lg mt-2">{t('quiz_load_error')}</p>
          <Btn className="mt-4 px-6 py-3" onClick={load}>{t('quiz_retry')}</Btn>
        </Card>
      ) : !questions ? (
        <Card className="p-5 text-center"><p className="font-bold text-slate-500 dark:text-slate-400">{t('quiz_loading')}</p></Card>
      ) : (
        <div className="space-y-3 lg:max-w-3xl lg:mx-auto">
          <Card className="p-4">
            <div className="flex items-center justify-between text-xs font-bold text-slate-500 dark:text-slate-400 mb-2">
              <span>Answered</span>
              <span className="tabular-nums">{answers.filter(a => a !== null).length}/{questions.length}</span>
            </div>
            <div className="h-2 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden" role="progressbar" aria-valuemin={0} aria-valuemax={questions.length} aria-valuenow={answers.filter(a => a !== null).length} aria-label="Quiz progress">
              <div className="h-full rounded-full bg-gradient-to-r from-violet-600 to-cyan-500 transition-all" style={{ width: (questions.length ? answers.filter(a => a !== null).length / questions.length * 100 : 0) + '%' }} />
            </div>
          </Card>
          <div className="grid gap-3 lg:grid-cols-2">
          {questions.map((item, qi) => (
            <Card key={qi} className="p-4">
              <p className="text-[11px] font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400 tabular-nums">Question {qi + 1} of {questions.length}</p>
              <p className="font-extrabold text-sm mt-1">{item.q}</p>
              <div className="grid gap-2 mt-3">
                {item.options.map((opt, oi) => (
                  <button key={oi} disabled={claiming} aria-pressed={answers[qi] === oi} onClick={() => setAnswers(a => a.map((v, i) => i === qi ? oi : v))}
                    className={`text-left min-h-[44px] rounded-2xl border-2 px-4 py-3 text-sm font-bold transition ${answers[qi] === oi ? 'border-violet-500 bg-violet-50 dark:bg-violet-500/10 text-violet-700 dark:text-violet-300' : 'border-slate-200/80 dark:border-slate-700/70 bg-slate-50/60 dark:bg-slate-800/50'}`}>{opt}</button>
                ))}
              </div>
            </Card>
          ))}
          </div>
          <Btn className="w-full py-3.5" busy={claiming} disabled={claiming || !allAnswered} onClick={submit}>{claiming ? t('quiz_submitting') : allAnswered ? t('quiz_submit') : t('quiz_answer_all') + ' (' + answers.filter(a => a !== null).length + '/' + questions.length + ')'}</Btn>
        </div>
      )}
      <EarnHistory />
    </div>
  )
}
