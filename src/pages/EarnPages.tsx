import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useApp } from '../lib/store'
import { Btn, Card, Modal } from '../components/ui'
import { PageHead } from './Services'
import { fmtUSDT, fmtDateTime } from '../lib/utils'
import { CHECKIN_REWARDS, DEFAULT_AD_TASKS_PER_DAY, SCRATCH_PER_DAY, SPINS_PER_DAY, WHEEL_PRIZES } from '../lib/earn'
import { apiGet } from '../lib/api'

const todayStr = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dhaka' })
const yesterdayStr = () => { const t = new Date(todayStr() + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() - 1); return t.toISOString().slice(0, 10) }


export function EarnSummary() {
  const { user, earnInfo, t } = useApp()
  if (!user) return null
  const info = earnInfo()
  const pts = info.points ?? 0
  const perUsd = info.pointsPerUsd ?? 1000
  return (
    <Card className="p-4 mb-4 flex items-center gap-3 !bg-gradient-to-r from-violet-600/10 to-cyan-500/10 !border-violet-200/60 dark:!border-violet-500/20">
      <span className="text-2xl">⭐</span>
      <div className="flex-1 min-w-0">
        <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">{t('earn_points_balance')}</p>
        <p className="font-extrabold leading-tight tabular-nums break-words text-[clamp(1rem,5vw,1.125rem)]">{fmtPts(pts)} <span className="text-xs font-bold text-slate-500 dark:text-slate-400">≈ {fmtUSDT(pts / perUsd)}</span></p>
        {info.pool && <p className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 mt-0.5">{info.pool.exhausted ? t('earn_pool_done') : t('earn_pool') + ': ' + fmtPts(info.pool.remainingPts) + ' ' + t('earn_pool_left')}</p>}
      </div>
      <span className={`text-[11px] font-extrabold px-2 py-1 rounded-full shrink-0 ${info.fullRate ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'}`}>{info.fullRate ? t('earn_full_rate') : t('earn_reduced_rate')}</span>
    </Card>
  )
}

export function EarnHistory() {
  const { user, earnInfo, t } = useApp()
  if (!user) return null
  const rows = (earnInfo().recentLedger ?? []).slice(0, 5)
  if (!rows.length) return (
    <>
      <h3 className="font-extrabold mt-6 mb-3">{t('earn_recent')}</h3>
      <Card className="p-6 text-center">
        <p className="text-sm text-slate-500 dark:text-slate-400">{t('earn_no_activity')}</p>
        <Link to="/earn" className="inline-flex items-center min-h-[44px] mt-3 px-5 rounded-2xl bg-gradient-to-r from-violet-600 to-indigo-600 text-white text-sm font-semibold">See all ways to earn</Link>
      </Card>
    </>
  )
  return (
    <>
      <h3 className="font-extrabold mt-6 mb-3">{t('earn_recent')}</h3>
      <div className="space-y-2">{rows.map((x, i) => (
        <Card key={i} className="p-3.5 flex items-center gap-3">
          <div className="flex-1 min-w-0"><p className="font-bold text-sm break-words">{x.reason}</p><p className="text-xs text-slate-500 dark:text-slate-400">{fmtDateTime(x.createdAt)}</p></div>
          <span className={`font-extrabold tabular-nums break-words text-right shrink-0 ${x.deltaPts >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'}`}>{x.deltaPts >= 0 ? '+' : ''}{fmtPts(x.deltaPts)}</span>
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
  return <Link to="/earn" className="inline-flex items-center gap-1 min-h-[44px] min-w-11 pr-2 text-sm font-bold text-violet-600 dark:text-violet-300 mb-3">← {t('earn_back')}</Link>
}

export const fmtPts = (n: number) => Math.round(n).toLocaleString('en-US') + ' pts'
// Legacy BDT reward mirror -> points at the live rate (server decides the
// real amount; this is display only).
export const bdtToPtsDisplay = (bdt: number, rate: number, pointsPerUsd = 1000) => Math.round(bdt * pointsPerUsd / (rate || 121))

/* ---- Ad render verification (anti-adblock) ----
   An ad only counts when it verifiably RENDERS: the ad iframe/script
   must be present with real size (cosmetic filters hide it), the ad
   domain must be reachable (private-DNS blockers kill it), and the
   bait box must survive. Only then do we heartbeat the server session
   and start the watch timer — a blocked ad never progresses, never
   completes, and consumes no daily cap. */
// ROOT CAUSE of "ads never show" (2026-12-22): Adsterra's invoke script
// locates its placement by matching script[src$="/invoke.js"] (and
// document.currentScript). The old src https://bauval.org/22/<key> does
// NOT end in /invoke.js, so the script ran, found no container, and
// silently rendered nothing — on every device, blocked or not. The
// canonical display-banner URL ends in /invoke.js.
const AD_KEY = 'dfa6ed35125429e4aa96f8b0a2ae7b6b'
const AD_INVOKE_URL = 'https://www.highperformanceformat.com/' + AD_KEY + '/invoke.js'
async function adBaitHidden(): Promise<boolean> {
  try {
    const bait = document.createElement('div')
    bait.className = 'adsbygoogle ad-banner ad-slot textads banner_ad pub_300x250'
    bait.style.cssText = 'position:absolute;top:-20px;left:-20px;width:12px;height:12px;pointer-events:none;'
    document.body.appendChild(bait)
    await new Promise(r => setTimeout(r, 150))
    const cs = getComputedStyle(bait)
    const hidden = bait.offsetHeight === 0 || cs.display === 'none' || cs.visibility === 'hidden'
    bait.remove()
    return hidden
  } catch { return false }
}
async function adDomainReachable(snippet: string): Promise<boolean> {
  // Probe the ad network domain itself: DNS-level blockers (AdGuard
  // Private DNS etc.) make this fetch reject even though the page loads.
  const urls = [AD_INVOKE_URL]
  if (snippet) {
    const m = snippet.match(/src\s*=\s*["']((?:https?:)?\/\/[^"']+)["']/i)
    if (m) urls.unshift(m[1].startsWith('//') ? 'https:' + m[1] : m[1])
  }
  // Slow networks (weak 4G) can take many seconds: generous timeout, one
  // retry, and a second ad domain as fallback — any success means the ad
  // network is reachable, so a slow-but-genuine user is never read as
  // "blocked" while a DNS blocker (which kills every ad domain) is.
  for (const url of urls) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const ctrl = new AbortController()
        const t = setTimeout(() => ctrl.abort(), 12000)
        await fetch(url + (url.includes('?') ? '&' : '?') + 'nwprobe=' + Date.now(), { mode: 'no-cors', signal: ctrl.signal, cache: 'no-store' })
        clearTimeout(t)
        return true
      } catch { /* retry / next domain before giving up */ }
    }
  }
  return false
}
function adRenderedIn(container: HTMLElement | null, _snippetMode: boolean, iframeLoaded: boolean): boolean {
  if (!container) return false
  // Any iframe inside the ad container (incl. nested) with real rendered
  // size that is actually visible counts as rendered. Do NOT require an
  // http(s) src attribute: Adsterra's injected banner iframe may carry a
  // protocol-relative src, about:blank (content written in), or a src
  // set only as a property — the old src-regex check left a visibly
  // rendered banner stuck on "Loading ad…" forever (owner bug
  // 2026-12-23). Blocked script/DNS => no iframe is ever injected;
  // cosmetic filters => zero size / display:none. The one exception is
  // our own snippet srcDoc shell, which always loads at full size even
  // when the network inside it is DNS-blocked — that one still needs its
  // load event plus the domain probe (see useAdRender).
  const frames = container.querySelectorAll('iframe')
  for (const f of frames) {
    const rect = f.getBoundingClientRect()
    const w = Math.max(rect.width, f.offsetWidth)
    const h = Math.max(rect.height, f.offsetHeight)
    if (w < 100 || h < 50) continue
    const cs = getComputedStyle(f)
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue
    if (f.hasAttribute('srcdoc')) {
      if (iframeLoaded || f.dataset.nwLoaded) return true
      continue
    }
    return true
  }
  return false
}
type AdPhase = 'loading' | 'rendered' | 'blocked' | 'nofill'
/* Watches an ad container until the ad verifiably renders (or the grace
   period expires => blocked), heartbeating the server session while
   rendered. Returns the phase; timers must only run on 'rendered'. */
function useAdRender(active: boolean, cycle: number, snippet: string, token: string | undefined, heartbeat: (tok: string) => void) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [phase, setPhase] = useState<AdPhase>('loading')
  const hbRef = useRef(heartbeat); hbRef.current = heartbeat
  useEffect(() => {
    if (!active || !token) { setPhase('loading'); return }
    let alive = true
    setPhase('loading')
    let rendered = false
    let probeDone = false, probeOk = true, baitDone = false, baitBad = false
    const started = Date.now()
    void adDomainReachable(snippet).then(ok => { probeDone = true; probeOk = ok })
    void adBaitHidden().then(h => { baitDone = true; baitBad = h })
    const beat = () => { if (alive && rendered) hbRef.current(token) }
    const check = () => {
      if (!alive || rendered) return
      const el = containerRef.current
      const loaded = !!el?.querySelector('iframe')?.dataset.nwLoaded
      const renderedNow = adRenderedIn(el, !!snippet, loaded)
      // A real ad iframe with real size IS the proof — a flaky probe or
      // bait check must never veto it (that was the false-positive bug:
      // slow 4G timed the probe out and genuine users saw "Ad blocked").
      // Snippet mode is weaker (srcDoc always loads), so there we also
      // require the ad domain to be reachable.
      if (renderedNow && (!snippet || !probeDone || probeOk)) {
        rendered = true
        setPhase('rendered')
        beat()
        return
      }
      const elapsed = Date.now() - started
      // Blocked needs MULTIPLE independent signals: domain unreachable
      // AND bait hidden AND still nothing rendered after a grace period.
      if (elapsed > 6000 && probeDone && !probeOk && baitDone && baitBad) {
        clearInterval(poll); setPhase('blocked'); return
      }
      // DNS-only blockers leave the bait alive but kill the ad domain and
      // the iframe: after a long window with no render + failed probe,
      // that is a block. Slow networks get the full window as loading.
      if (elapsed > 20000 && probeDone && !probeOk) {
        clearInterval(poll); setPhase('blocked'); return
      }
      // Absolute cap: nothing rendered for 30s. If the ad domain WAS
      // reachable this is no-fill (network had no ad / slow fill), not
      // a blocker — say so honestly instead of accusing the user.
      if (elapsed > 30000) { clearInterval(poll); setPhase(probeDone && probeOk ? 'nofill' : 'blocked') }
    }
    const poll = setInterval(check, 250)
    check()
    // React the instant Adsterra injects its iframe instead of waiting
    // for the next poll tick — countdown starts immediately on render.
    let mo: MutationObserver | null = null
    try {
      if (containerRef.current && typeof MutationObserver !== 'undefined') {
        mo = new MutationObserver(() => check())
        mo.observe(containerRef.current, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'style', 'class'] })
      }
    } catch { /* poll still covers it */ }
    const beats = setInterval(beat, 2000)
    return () => { alive = false; clearInterval(poll); clearInterval(beats); mo?.disconnect() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, cycle, token])
  const markIframeLoaded = () => { /* dataset flag read by the poll */ }
  return { containerRef, phase, markIframeLoaded }
}

/* Fixed 300x250 ad unit, scaled down (never up) to fit narrow screens
   (<=360px phones, the AdStep modal) instead of clipping. The ad itself
   still lays out at 300x250 — only the visual box shrinks — so render
   detection (iframe size/visibility) and heartbeats are unaffected:
   offsetWidth stays 300 and the scaled rect stays well above the
   100x50 rendered threshold. */
function ScaledAd({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [w, setW] = useState(300)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => { const cw = el.clientWidth; if (cw > 0) setW(prev => (Math.abs(prev - cw) > 0.5 ? cw : prev)) }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const scale = Math.min(1, w / 300)
  return (
    <div ref={ref} className="w-full max-w-[300px] mx-auto overflow-hidden" style={{ height: 250 * scale }}>
      <div className="shrink-0" style={{ width: 300, height: 250, transform: `scale(${scale})`, transformOrigin: 'top left' }}>{children}</div>
    </div>
  )
}

/* Ad step modal: mints a server earn session, shows the ad (admin
   snippet in a sandboxed iframe, or the built-in Adsterra unit), and
   only starts the minimum-watch countdown once the ad verifiably
   renders (anti-adblock). If ads are disabled server-side it completes
   immediately; if the ad is blocked it shows an honest message and
   never hands over the token. */
export function AdStep({ kind, open, onDone, onCancel }: { kind: string; open: boolean; onDone: (token?: string) => void; onCancel: () => void }) {
  const { startEarnSession, earnSessionHeartbeat, t } = useApp()
  const [token, setToken] = useState<string | undefined>(undefined)
  const [snippet, setSnippet] = useState('')
  const [minSeconds, setMinSeconds] = useState(8)
  const [wait, setWait] = useState(0)
  const [err, setErr] = useState('')
  const [cycle, setCycle] = useState(0)
  const [attempt, setAttempt] = useState(0)
  const { containerRef, phase, markIframeLoaded } = useAdRender(
    open && !!token, cycle, snippet, token,
    tok => { void earnSessionHeartbeat(tok) },
  )
  useEffect(() => {
    if (!open) return
    let alive = true
    setToken(undefined); setSnippet(''); setErr(''); setWait(0)
    startEarnSession(kind).then(r => {
      if (!alive) return
      if (r.err) { setErr(r.err); return }
      if (!r.adEnabled) { onDone(undefined); return }
      setToken(r.sessionToken); setSnippet(r.adSnippet ?? '')
      setMinSeconds(r.adMinSeconds ?? 8); setWait(r.adMinSeconds ?? 8); setCycle(c => c + 1)
    })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, kind, attempt])
  // Countdown runs ONLY while the ad is verifiably rendered.
  useEffect(() => {
    if (!open || phase !== 'rendered') return
    setWait(w => (w > 0 ? w : minSeconds))
    const iv = setInterval(() => setWait(w => Math.max(0, w - 1)), 1000)
    return () => clearInterval(iv)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, phase, cycle])
  if (!open) return null
  const blocked = phase === 'blocked' && !!token
  const nofill = phase === 'nofill' && !!token
  return (
    <Modal open={open} onClose={onCancel} title={t('earn_ad_title')}>
      <p className="text-sm text-slate-500 dark:text-slate-400 mb-3">{t('earn_ad_sub')}</p>
      <div ref={containerRef} className="relative rounded-3xl overflow-hidden bg-slate-100 dark:bg-slate-800/60 w-full">
        {phase === 'loading' && <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 pointer-events-none"><span className="skeleton block h-10 w-40 max-w-[80%] rounded-xl" /><p className="text-xs font-bold text-slate-500 dark:text-slate-400">{t('earn_ad_checking')}</p></div>}
        <ScaledAd>
          {!token ? null : snippet
            ? <iframe key={cycle} title="Advertisement" sandbox="allow-scripts allow-popups" srcDoc={snippet} className="block w-[300px] h-[250px] border-0"
                onLoad={e => { (e.currentTarget as HTMLIFrameElement).dataset.nwLoaded = '1'; markIframeLoaded() }} />
            : <AdsterraBanner key={cycle} cycle={cycle} />}
        </ScaledAd>
      </div>
      {nofill ? (
        <>
          <p className="text-sm font-bold text-amber-600 dark:text-amber-400 mt-3">{t('earn_ad_nofill_title')}</p>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">{t('earn_ad_nofill_body')}</p>
          <Btn className="w-full py-3.5 mt-4" onClick={() => setAttempt(a => a + 1)}>{t('earn_ad_try_again')}</Btn>
        </>
      ) : blocked ? (
        <>
          <p className="text-sm font-bold text-rose-500 mt-3">⚠ {t('earn_ad_blocked_title')}</p>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">{t('earn_ad_blocked_body')}</p>
          <Btn className="w-full py-3.5 mt-4" onClick={() => setAttempt(a => a + 1)}>{t('earn_ad_try_again')}</Btn>
        </>
      ) : (
        <Btn className="w-full py-3.5 mt-4 tabular-nums" disabled={!token || phase !== 'rendered' || wait > 0} onClick={() => onDone(token)}>
          {phase !== 'rendered' ? t('earn_ad_checking') + ' ' + Math.max(wait, minSeconds) + 's' : wait > 0 ? '⏳ ' + wait + 's' : t('earn_ad_ready')}
        </Btn>
      )}
      {err && <p className="text-sm font-bold text-rose-500 mt-3">{err}</p>}
      <Btn variant="ghost" className="w-full py-3 mt-1" onClick={onCancel}>{t('cancel')}</Btn>
    </Modal>
  )
}

/* ---------------- Daily Check-in ---------------- */
export function CheckinPage() {
  const { earnInfo, claimCheckin, toast, db } = useApp()
  const info = earnInfo()
  const claimed = info.lastCheckin === todayStr()
  const continuing = info.lastCheckin === yesterdayStr()
  const filled = claimed ? ((info.streak - 1) % 7) + 1 : continuing ? info.streak % 7 : 0
  const nextReward = CHECKIN_REWARDS[filled % 7]
  const [claiming, setClaiming] = useState(false)
  const [adOpen, setAdOpen] = useState(false)
  const claim = async (sessionToken?: string) => {
    if (claiming) return
    setClaiming(true)
    const r = await claimCheckin(sessionToken).finally(() => setClaiming(false))
    if (r.err) return toast({ kind: 'error', title: r.err })
    toast({ kind: 'success', title: 'Check-in reward ✓', body: '+' + fmtPts(r.points ?? 0) + ' · Day ' + r.streak + ' streak' + (r.reducedRate ? ' · Reduced rate — deposit to earn full rate' : '') + ' · Come back tomorrow for the next reward.' })
  }
  return (
    <div>
      <BackLink />
      <PageHead title="Daily Check-in" sub="Check in every day to build your streak — longer streaks pay more." />
      <EarnSummary />
      <Card className="p-4 sm:p-5 lg:max-w-xl lg:mx-auto">
        <div className="flex items-center justify-between gap-3 mb-4">
          <div><p className="text-xs text-slate-500 dark:text-slate-400 font-bold uppercase">Current streak</p><p className="text-2xl font-extrabold">🔥 {info.streak} day{info.streak === 1 ? '' : 's'}</p></div>
          <div className="text-right min-w-0"><p className="text-xs text-slate-500 dark:text-slate-400 font-bold uppercase">{claimed ? "Tomorrow's reward" : "Today's reward"}</p><p className="font-extrabold text-emerald-600 dark:text-emerald-400 tabular-nums break-words leading-tight text-[clamp(1.1rem,6vw,1.5rem)]">{fmtPts(bdtToPtsDisplay(nextReward, db.settings.bdtPerUsd, info.pointsPerUsd))}</p></div>
        </div>
        <div className="grid grid-cols-7 gap-1 sm:gap-1.5 mb-5">
          {CHECKIN_REWARDS.map((r, i) => (
            <div key={i} className={`rounded-xl px-0.5 py-2 sm:py-2.5 text-center border-2 min-w-0 ${i < filled ? 'bg-emerald-500 border-emerald-500 text-white' : i === filled && !claimed ? 'border-violet-500 bg-violet-50 dark:bg-violet-500/10' : 'border-slate-200 dark:border-slate-700'}`}>
              <p className="text-sm leading-tight">{i < filled ? '✓' : '🎁'}</p>
              <p className="text-[10px] sm:text-[11px] font-extrabold mt-0.5 tabular-nums whitespace-nowrap leading-tight">{bdtToPtsDisplay(r, db.settings.bdtPerUsd, info.pointsPerUsd)}</p>
              <p className="text-[10px] opacity-80 font-bold whitespace-nowrap">Day {i + 1}</p>
            </div>
          ))}
        </div>
        <Btn className="w-full py-3.5" busy={claiming} disabled={claimed || claiming} onClick={() => setAdOpen(true)}>{claimed ? '✓ Claimed today — see you tomorrow' : claiming ? 'Claiming…' : 'Claim ' + fmtPts(bdtToPtsDisplay(nextReward, db.settings.bdtPerUsd, info.pointsPerUsd))}</Btn>
        <p className="text-xs text-slate-500 dark:text-slate-400 text-center mt-3">Points convert to USDT from the Earn page. Missing a day restarts the streak.</p>
        <AdStep kind="checkin" open={adOpen} onCancel={() => setAdOpen(false)} onDone={tok => { setAdOpen(false); void claim(tok) }} />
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
      key: AD_KEY,
      format: 'iframe',
      height: 250,
      width: 300,
      params: {},
    }
    const s = document.createElement('script')
    s.src = AD_INVOKE_URL
    s.async = true
    s.setAttribute('data-cfasync', 'false')
    el.appendChild(s)
    return () => { el.innerHTML = '' }
  }, [cycle])
  return <div ref={ref} className="w-[300px] h-[250px] shrink-0" />
}
export function AdsPage() {
  const { earnInfo, watchAdReward, startEarnSession, earnSessionHeartbeat, toast, user, t, refreshServer } = useApp()
  const info = earnInfo()
  const adsPerDay = info.adTasks?.perDay ?? DEFAULT_AD_TASKS_PER_DAY
  const left = Math.max(0, adsPerDay - info.ads)
  // A watched-but-unclaimed ad locks the next watch until it is claimed —
  // the lock survives leaving and re-entering the page.
  const pendingKey = 'nw.adPending.' + (user?.id ?? '')
  const [phase, setPhase] = useState<'idle' | 'watching' | 'done'>('idle')
  useEffect(() => { try { localStorage.removeItem(pendingKey) } catch { /* ignore */ } }, [pendingKey])
  const [adCycle, setAdCycle] = useState(0)
  const [claiming, setClaiming] = useState(false)
  const claimLock = useRef(false)
  const [progress, setProgress] = useState(0)
  const [checking, setChecking] = useState(false)
  const [blockWarn, setBlockWarn] = useState(false)
  const [snippet, setSnippet] = useState('')
  const [token, setToken] = useState<string | undefined>(undefined)
  const [watchSeconds, setWatchSeconds] = useState(10)
  const sessionRef = useRef<string | undefined>(undefined)
  // Anti-adblock: progress only advances while the ad verifiably renders.
  const { containerRef, phase: adPhase, markIframeLoaded } = useAdRender(
    phase === 'watching', adCycle, snippet, token,
    tok => { void earnSessionHeartbeat(tok) },
  )
  useEffect(() => {
    if (left <= 0 && phase === 'done') { try { localStorage.removeItem(pendingKey) } catch { /* ignore */ } setPhase('idle'); setProgress(0) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [left])
  // Blocked mid-watch: stop everything, no progress, no cap consumed.
  useEffect(() => {
    if (phase === 'watching' && adPhase === 'blocked') {
      setPhase('idle'); setProgress(0); setToken(undefined); sessionRef.current = undefined
      setBlockWarn(true)
    }
    if (phase === 'watching' && adPhase === 'nofill') {
      setPhase('idle'); setProgress(0); setToken(undefined); sessionRef.current = undefined
      toast({ kind: 'info', title: t('earn_ad_nofill_title'), body: t('earn_ad_nofill_body') })
    }
  }, [phase, adPhase])
  // Progress timer runs ONLY on verified render.
  useEffect(() => {
    if (phase !== 'watching' || adPhase !== 'rendered') return
    const totalTicks = Math.max(10, watchSeconds) * 10
    const iv = setInterval(() => {
      setProgress(p => {
        const next = p + 100 / totalTicks
        if (next >= 100) {
          clearInterval(iv)
          try { localStorage.setItem(pendingKey, '1') } catch { /* ignore */ }
          setPhase('done')
          return 100
        }
        return next
      })
    }, 100)
    return () => clearInterval(iv)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, adPhase, adCycle])
  const startWatch = async () => {
    // Mint the server earn session first — the claim needs its token and
    // the server enforces render heartbeat + minimum watch time.
    const sess = await startEarnSession('ad')
    if (sess.err) { toast({ kind: 'error', title: sess.err }); return }
    if (!sess.adEnabled) {
      // Ads disabled by admin: claim directly, no ad to block.
      const r = await watchAdReward(undefined)
      if (r.err) return toast({ kind: 'error', title: r.err })
      return toast({ kind: 'success', title: 'Ad reward ✓', body: '+' + fmtPts(r.points ?? 0) + ' · ' + (r.left ?? 0) + ' ads left today' })
    }
    if (!sess.sessionToken) { toast({ kind: 'error', title: 'Could not start the ad session — please try again.' }); return }
    sessionRef.current = sess.sessionToken
    setToken(sess.sessionToken)
    setSnippet(sess.adSnippet ?? '')
    setWatchSeconds(Math.max(10, sess.adMinSeconds ?? 8))
    setAdCycle(c => c + 1) // a fresh ad for every watch
    setPhase('watching'); setProgress(0)
  }
  const watch = async () => {
    if (checking || phase !== 'idle') return
    setChecking(true)
    try { await startWatch() } catch { toast({ kind: 'error', title: 'Could not start the ad — please check your connection and try again.' }) }
    finally { setChecking(false) }
  }
  const claim = async () => {
    if (claimLock.current) return // one watch = one claim; ignore extra taps
    claimLock.current = true; setClaiming(true)
    const r = await watchAdReward(sessionRef.current)
    claimLock.current = false; setClaiming(false)
    if (r.err) {
      // Clear the pending phase on ANY claim error — a watched ad whose
      // claim failed (already claimed / cap reached / network) must not
      // leave the page stuck on "Claim reward" forever.
      try { localStorage.removeItem(pendingKey) } catch { /* ignore */ }
      setPhase('idle'); setProgress(0); setToken(undefined); sessionRef.current = undefined
      return toast({ kind: 'error', title: r.err })
    }
    try { localStorage.removeItem(pendingKey) } catch { /* ignore */ }
    toast({ kind: 'success', title: 'Ad reward ✓', body: '+' + fmtPts(r.points ?? 0) + ' · ' + (r.left ?? 0) + ' ads left today' })
    setPhase('idle'); setProgress(0); setToken(undefined); sessionRef.current = undefined
    refreshServer() // points balance straight from the database
  }
  const secondsLeft = Math.max(0, Math.floor((100 - progress) / 100 * Math.max(10, watchSeconds)))
  return (
    <div>
      <BackLink />
      <PageHead title="View Ads" sub={`Watch a short ad and earn ${fmtPts(info.adTasks?.rewardPts ?? 50)} each time. ${left} of ${adsPerDay} left today.`} />
      <EarnSummary />
      <Card className="p-5 lg:max-w-xl lg:mx-auto">
        <p className="text-[11px] font-bold uppercase tracking-widest text-slate-500 dark:text-slate-400 text-center">Advertisement</p>
        <div ref={containerRef} className="relative mt-3 rounded-3xl overflow-hidden bg-slate-100 dark:bg-slate-800/60 w-full">
          {phase === 'idle'
            ? <div className="flex flex-col items-center justify-center gap-2 py-10 text-center px-6 min-h-[250px]"><span className="text-4xl">📺</span><p className="text-sm font-bold text-slate-500 dark:text-slate-400">Tap “Watch ad” and a fresh ad will start here.</p></div>
            : <ScaledAd>{snippet
              ? <iframe key={adCycle} title="Advertisement" sandbox="allow-scripts allow-popups" srcDoc={snippet} className="block w-[300px] h-[250px] border-0"
                  onLoad={e => { (e.currentTarget as HTMLIFrameElement).dataset.nwLoaded = '1'; markIframeLoaded() }} />
              : <AdsterraBanner key={adCycle} cycle={adCycle} />}</ScaledAd>}
          {phase === 'watching' && <div className="absolute inset-x-0 bottom-0 h-1.5 bg-black/25"><div className="h-full bg-violet-500 transition-all" style={{ width: progress + '%' }} /></div>}
        </div>
        {phase === 'watching' && adPhase === 'loading' && <p className="text-center text-xs font-bold text-slate-500 dark:text-slate-400 mt-2">{t('earn_ad_checking')}</p>}
        {phase === 'watching' && adPhase === 'rendered' && <p className="text-center text-xs font-bold text-slate-500 dark:text-slate-400 mt-2">Your ad is playing — keep this page open…</p>}
        <div className="mt-4"><Pips total={adsPerDay} used={Math.min(info.ads, adsPerDay)} /><p className="text-[11px] font-bold text-slate-500 dark:text-slate-400 mt-1.5">{info.ads} of {adsPerDay} ads watched today</p></div>
        {phase === 'watching' && (
          <Btn className="w-full py-3.5 mt-4 tabular-nums" disabled>
            {adPhase === 'rendered' ? '⏳ ' + secondsLeft + 's' : t('earn_ad_checking') + ' ' + Math.max(10, watchSeconds) + 's'}
          </Btn>
        )}
        {phase === 'idle' && <Btn className="w-full py-3.5 mt-4" busy={checking} disabled={left <= 0 || checking} onClick={watch}>{left <= 0 ? 'No ads left today' : checking ? 'Checking…' : '▶ Watch ad (' + Math.max(10, watchSeconds) + 's)'}</Btn>}
        {phase === 'done' && <Btn className="w-full py-3.5 mt-4" busy={claiming} disabled={claiming} onClick={claim}>{claiming ? 'Claiming…' : 'Claim reward'}</Btn>}
        {phase === 'done' && <p className="text-xs font-bold text-amber-600 dark:text-amber-400 text-center mt-2">Claim this reward to unlock the next ad.</p>}
        <p className="text-xs text-slate-500 dark:text-slate-400 text-center mt-3">Points convert to USDT from the Earn page once you reach the minimum.</p>
      </Card>
      <EarnHistory />
      <Modal open={blockWarn} onClose={() => setBlockWarn(false)} title={'⚠ ' + t('earn_ad_blocked_title')}>
        <p className="text-sm text-slate-500 dark:text-slate-400">{t('earn_ad_blocked_body')}</p>
        <div className="flex gap-2 mt-5">
          <Btn className="flex-1 py-3" onClick={() => { setBlockWarn(false); void watch() }}>{t('earn_ad_try_again')}</Btn>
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
  const info = earnInfo()
  const left = SPINS_PER_DAY - info.spins
  const [rot, setRot] = useState(0)
  const [spinning, setSpinning] = useState(false)
  const [claiming, setClaiming] = useState(false)
  const [lastPrize, setLastPrize] = useState<number | null>(null)
  const [adOpen, setAdOpen] = useState(false)
  const gradient = 'conic-gradient(from 0deg, ' + WHEEL_PRIZES.map((_, i) => `${SEG_COLORS[i]} ${i * 45}deg ${(i + 1) * 45}deg`).join(', ') + ')'
  const spin = async (sessionToken?: string) => {
    if (claiming || spinning) return
    setClaiming(true)
    const r = await spinReward(sessionToken).finally(() => setClaiming(false))
    if (r.err) return toast({ kind: 'error', title: r.err })
    const seg = 45
    const targetMod = (360 - ((r.index ?? 0) * seg + seg / 2) + 360) % 360
    const delta = (targetMod - (rot % 360) + 360) % 360
    setRot(rot + 360 * 5 + delta)
    setSpinning(true); setLastPrize(null)
    setTimeout(() => {
      setSpinning(false); setLastPrize(r.prize ?? 0)
      if ((r.prize ?? 0) > 0) toast({ kind: 'success', title: '🎉 You won ' + fmtPts(r.points ?? r.prize ?? 0), body: (r.left ?? 0) + ' spins left today.' })
      else toast({ kind: 'info', title: 'No prize this time', body: (r.left ?? 0) + ' spins left today — try again!' })
    }, 4300)
  }
  return (
    <div>
      <BackLink />
      <PageHead title="Spin Wheel" sub={`Spin the wheel and win up to ${fmtPts(bdtToPtsDisplay(50, db.settings.bdtPerUsd, info.pointsPerUsd))}. ${left} of ${SPINS_PER_DAY} free spins left today.`} />
      <EarnSummary />
      <Card className="p-4 sm:p-5 flex flex-col items-center lg:max-w-xl lg:mx-auto overflow-hidden">
        <div className="relative w-64 max-w-full aspect-square sm:w-72">
          <div className="absolute left-1/2 -translate-x-1/2 -top-1 z-10 text-2xl">▼</div>
          <div className="w-full h-full rounded-full border-8 border-white dark:border-slate-700 shadow-xl relative overflow-hidden" style={{ background: gradient, transform: `rotate(${rot}deg)`, transition: spinning ? 'transform 4.2s cubic-bezier(0.12, 0.8, 0.08, 1)' : 'none' }}>
            {WHEEL_PRIZES.map((p, i) => (
              <div key={i} className="absolute inset-0 flex justify-center" style={{ transform: `rotate(${i * 45 + 22.5}deg)` }}>
                <span className="mt-4 text-white font-extrabold text-sm drop-shadow tabular-nums">{p === 0 ? '✕' : bdtToPtsDisplay(p, db.settings.bdtPerUsd, info.pointsPerUsd)}</span>
              </div>
            ))}
          </div>
          <div className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-14 h-14 rounded-full bg-white dark:bg-slate-800 shadow flex items-center justify-center text-xl">🎡</div>
        </div>
        {lastPrize !== null && <p className="font-extrabold mt-4">{lastPrize > 0 ? '🎉 You won ' + fmtPts(lastPrize) : 'No prize — better luck next spin!'}</p>}
        <div className="w-full mt-4"><Pips total={SPINS_PER_DAY} used={info.spins} /><p className="text-[11px] font-bold text-slate-500 dark:text-slate-400 mt-1.5 text-center">Wheel prizes (pts): {[...new Set(WHEEL_PRIZES)].sort((a, b) => a - b).map(x => bdtToPtsDisplay(x, db.settings.bdtPerUsd, info.pointsPerUsd)).join(' · ')}</p></div>
        <Btn className="w-full py-3.5 mt-4" busy={claiming} disabled={spinning || claiming || left <= 0} onClick={() => setAdOpen(true)}>{spinning ? 'Spinning…' : claiming ? 'Please wait…' : left <= 0 ? 'No spins left today' : 'Spin now (free)'}</Btn>
      </Card>
      <AdStep kind="spin" open={adOpen} onCancel={() => setAdOpen(false)} onDone={tok => { setAdOpen(false); void spin(tok) }} />
      <EarnHistory />
    </div>
  )
}

/* ---------------- Complete Tasks ----------------
   Verified (once) + Daily (fact-checked, resets daily) + Ad tasks.
   No honor-system social tasks — every claim is server-verified. */
export function TasksPage() {
  const { earnInfo, completeDailyTask, completePromoTask, watchAdReward, toast, t, refreshServer } = useApp()
  useEffect(() => { refreshServer() }, []) // eslint-disable-line react-hooks/exhaustive-deps
  const navigate = useNavigate()
  const info = earnInfo()
  const [claimingId, setClaimingId] = useState<string | null>(null)
  const [adOpen, setAdOpen] = useState(false)
  const [pendingClaim, setPendingClaim] = useState<{ kind: 'daily' | 'promo'; id: string; title: string } | null>(null)
  const promo = info.promoTasks ?? []
  const daily = info.dailyTasks ?? []
  const adPerDay = info.adTasks?.perDay ?? DEFAULT_AD_TASKS_PER_DAY
  const adLeft = info.adTasks?.left ?? Math.max(0, adPerDay - info.ads)
  const adReward = info.adTasks?.rewardPts ?? 50
  const verifiedDone = promo.filter(x => x.claimed).length
  const dailyDone = daily.filter(x => x.claimed).length
  const claimDaily = async (id: string, title: string, sessionToken?: string) => {
    if (claimingId) return
    setClaimingId('daily:' + id)
    const r = await completeDailyTask(id, sessionToken).finally(() => setClaimingId(null))
    if (r.err) return toast({ kind: 'error', title: r.err })
    toast({ kind: 'success', title: 'Daily task ✓', body: title + ' · +' + fmtPts(r.points ?? 0) })
  }
  const claimPromo = async (id: string, title: string, sessionToken?: string) => {
    if (claimingId) return
    setClaimingId('promo:' + id)
    const r = await completePromoTask(id, sessionToken).finally(() => setClaimingId(null))
    if (r.err) return toast({ kind: 'error', title: r.err })
    toast({ kind: 'success', title: 'Verified task ✓', body: title + ' · +' + fmtPts(r.points ?? 0) })
  }
  const claimAd = async (token?: string) => {
    setAdOpen(false)
    if (claimingId) return
    setClaimingId('ad')
    const r = await watchAdReward(token).finally(() => setClaimingId(null))
    if (r.err) return toast({ kind: 'error', title: r.err })
    toast({ kind: 'success', title: 'Ad task ✓', body: '+' + fmtPts(r.points ?? 0) + ' · ' + (r.left ?? 0) + ' ' + t('earn_left_today') })
  }
  const sectionHead = (title: string, sub: string) => (
    <><h3 className="font-extrabold mt-6 mb-1">{title}</h3><p className="text-xs text-slate-500 dark:text-slate-400 mb-3">{sub}</p></>
  )
  return (
    <div>
      <BackLink />
      <PageHead title={t('earn_tasks_title')} sub={t('earn_verified_sub')} />
      <EarnSummary />
      {sectionHead(t('earn_verified_title') + ' · ' + verifiedDone + '/' + promo.length, t('earn_verified_sub'))}
      <div className="space-y-2.5 lg:grid lg:grid-cols-2 lg:gap-2.5 lg:space-y-0">
        {promo.map(task => (
          <Card key={task.id} className="p-4 flex items-center gap-3 flex-wrap">
            <span className="text-2xl w-11 h-11 rounded-2xl bg-amber-50 dark:bg-amber-500/10 flex items-center justify-center shrink-0">🏆</span>
            <div className="flex-1 min-w-[9rem]">
              <p className="font-bold text-sm">{task.title}</p>
              <p className="text-xs text-slate-500 dark:text-slate-400">{task.desc}</p>
              <p className="text-xs font-extrabold text-emerald-600 dark:text-emerald-400 mt-0.5 tabular-nums">Reward {fmtPts(task.pts)}</p>
            </div>
            {task.claimed ? <span className="font-extrabold text-emerald-600 dark:text-emerald-400 text-sm shrink-0 ml-auto">✓ {t('earn_claimed')}</span>
              : task.eligible && task.id !== 'install_app' ? <Btn className="shrink-0 ml-auto whitespace-nowrap" busy={claimingId === 'promo:' + task.id} disabled={!!claimingId} onClick={() => setPendingClaim({ kind: 'promo', id: task.id, title: task.title })}>{t('earn_claim')} {fmtPts(task.pts)}</Btn>
              : task.id === 'install_app' ? <Btn className="shrink-0 ml-auto whitespace-nowrap" onClick={() => navigate('/install')}>{t('earn_go')}</Btn>
              : <span className="font-bold text-slate-400 text-sm shrink-0 ml-auto">🔒 {t('earn_locked')}</span>}
          </Card>
        ))}
      </div>
      {sectionHead(t('earn_daily_tasks_title') + ' · ' + dailyDone + '/' + daily.length, t('earn_daily_tasks_sub'))}
      <div className="space-y-2.5 lg:grid lg:grid-cols-2 lg:gap-2.5 lg:space-y-0">
        {daily.map(task => (
          <Card key={task.id} className="p-4 flex items-center gap-3 flex-wrap">
            <span className="text-2xl w-11 h-11 rounded-2xl bg-violet-50 dark:bg-violet-500/10 flex items-center justify-center shrink-0">📅</span>
            <div className="flex-1 min-w-[9rem]">
              <p className="font-bold text-sm">{task.title}</p>
              <p className="text-xs text-slate-500 dark:text-slate-400">{task.desc}</p>
              <p className="text-xs font-bold text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">{Math.min(task.progress, task.target).toLocaleString('en-US', { maximumFractionDigits: 2 })} / {task.target} {task.unit}</p>
              <p className="text-xs font-extrabold text-emerald-600 dark:text-emerald-400 mt-0.5 tabular-nums">Reward {fmtPts(task.pts)}</p>
            </div>
            {task.claimed ? <span className="font-extrabold text-emerald-600 dark:text-emerald-400 text-sm shrink-0 ml-auto">✓ {t('earn_claimed')}</span>
              : task.eligible ? <Btn className="shrink-0 ml-auto whitespace-nowrap" busy={claimingId === 'daily:' + task.id} disabled={!!claimingId} onClick={() => setPendingClaim({ kind: 'daily', id: task.id, title: task.title })}>{t('earn_claim')} {fmtPts(task.pts)}</Btn>
              : <Btn className="shrink-0 ml-auto whitespace-nowrap" variant="outline" onClick={() => navigate(task.to)}>{t('earn_go')}</Btn>}
          </Card>
        ))}
      </div>
      {sectionHead(t('earn_ad_tasks_title') + ' · ' + info.ads + '/' + adPerDay, t('earn_ad_tasks_sub'))}
      <Card className="p-4">
        <div className="flex items-center gap-3 flex-wrap">
          <span className="text-2xl w-11 h-11 rounded-2xl bg-cyan-50 dark:bg-cyan-500/10 flex items-center justify-center shrink-0">📺</span>
          <div className="flex-1 min-w-0">
            <p className="font-bold text-sm">{t('earn_watch_ad')}</p>
            <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">{adLeft} {t('earn_left_today')}</p>
            <p className="text-xs font-extrabold text-emerald-600 dark:text-emerald-400 mt-0.5 tabular-nums">Reward {fmtPts(adReward)}</p>
          </div>
          <Btn className="shrink-0 ml-auto whitespace-nowrap" busy={claimingId === 'ad'} disabled={!!claimingId || adLeft <= 0} onClick={() => setAdOpen(true)}>{adLeft <= 0 ? '✓ ' + t('earn_claimed') : t('earn_watch_ad')}</Btn>
        </div>
        <div className="mt-3"><Pips total={adPerDay} used={Math.min(info.ads, adPerDay)} /></div>
      </Card>
      <AdStep kind="ad" open={adOpen} onDone={token => void claimAd(token)} onCancel={() => setAdOpen(false)} />
      {pendingClaim && <AdStep kind={pendingClaim.kind} open onCancel={() => setPendingClaim(null)}
        onDone={tok => { const pc = pendingClaim; setPendingClaim(null); if (pc.kind === 'daily') void claimDaily(pc.id, pc.title, tok); else void claimPromo(pc.id, pc.title, tok) }} />}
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
  const { earnInfo, scratchDraw, toast, t } = useApp()
  const info = earnInfo()
  const left = SCRATCH_PER_DAY - info.scratches
  const [claiming, setClaiming] = useState(false)
  const [adOpen, setAdOpen] = useState(false)
  const [prize, setPrize] = useState<number | null>(null)
  const [prizeLeft, setPrizeLeft] = useState(0)
  const [revealed, setRevealed] = useState(false)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const scratching = useRef(false)
  const reveal = () => {
    if (prize === null || revealed) return
    setRevealed(true)
    if (prize > 0) toast({ kind: 'success', title: '🎉 ' + t('earn_won') + ' ' + fmtPts(prize), body: t('scratch_added') + ' · ' + prizeLeft + ' ' + t('scratch_left') })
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
  const draw = async (sessionToken?: string) => {
    if (claiming) return // one tap = one server roll; no re-roll while claiming
    setClaiming(true)
    const r = await scratchDraw(sessionToken).finally(() => setClaiming(false))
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
          <p className="font-extrabold text-xl mt-2 tabular-nums break-words px-3 text-center">{prize === null ? t('scratch_win') : prize > 0 ? fmtPts(prize) : t('scratch_no_prize')}</p>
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
        <Btn className="w-full py-3.5 mt-4" busy={claiming} disabled={claiming || left <= 0 || covered} onClick={() => setAdOpen(true)}>{claiming ? t('scratching') : left <= 0 ? t('scratch_none_left') : covered ? 'Scratch your card to reveal' : prize === null ? t('scratch_now') : t('scratch_another')}</Btn>
      </Card>
      <AdStep kind="scratch" open={adOpen} onCancel={() => setAdOpen(false)} onDone={tok => { setAdOpen(false); void draw(tok) }} />
      <EarnHistory />
    </div>
  )
}

/* ---------------- Daily Quiz v2 ----------------
   One question per screen with a progress bar; answering moves to the
   next question. 3 wrong answers = disqualified (no points). Points
   are awarded once at the end by the server. The whole session lives
   in D1 (refresh-safe/resumable); answers never ship to the client.
   Ad step comes before starting, like Scratch Card. */
interface QuizState {
  quizId?: string; status: string; idx: number; total: number
  correct: number; wrong: number; maxWrong: number; perCorrectBdt: number
  points: number | null; question: { q: string; options: string[] } | null
}
export function QuizPage() {
  const { earnInfo, startQuiz, answerQuiz, claimQuiz, toast, db, t } = useApp()
  const info = earnInfo()
  const [quiz, setQuiz] = useState<QuizState | null>(null)
  const [loadErr, setLoadErr] = useState(false)
  const [adOpen, setAdOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ picked: number; correctAnswer: number; wasCorrect: boolean } | null>(null)
  const [picked, setPicked] = useState<number | null>(null)
  const load = () => {
    setLoadErr(false)
    apiGet('/v1/earn/quiz').then(r => {
      if (!r?.quiz) { setLoadErr(true); return }
      setQuiz(r.quiz as QuizState)
    }).catch(() => setLoadErr(true))
  }
  useEffect(() => { load() }, []) // eslint-disable-line react-hooks/exhaustive-deps
  const perCorrectPts = quiz ? bdtToPtsDisplay(quiz.perCorrectBdt, db.settings.bdtPerUsd, info.pointsPerUsd) : 0
  const start = async (sessionToken?: string) => {
    if (busy) return
    setBusy(true)
    const r = await startQuiz(sessionToken).finally(() => setBusy(false))
    if (r.err) return toast({ kind: 'error', title: r.err })
    if (r.quiz) setQuiz(r.quiz as QuizState)
  }
  const answer = async (oi: number) => {
    if (busy || feedback || picked !== null || !quiz?.quizId || quiz.status !== 'active') return
    // Instant tap feedback: highlight the pick NOW, before the server
    // verdict — on slow networks the old flow showed nothing until the
    // response landed, so taps felt dead (owner report 2026-12-23).
    setPicked(oi)
    setBusy(true)
    const r = await answerQuiz(quiz.quizId, oi).finally(() => setBusy(false))
    if (r.err) { setPicked(null); return toast({ kind: 'error', title: r.err }) }
    if (r.wasCorrect !== undefined && r.correctAnswer !== undefined) {
      setFeedback({ picked: oi, correctAnswer: r.correctAnswer, wasCorrect: !!r.wasCorrect })
      // Brief ✓/✗ feedback, then the next question (or the result).
      setTimeout(() => {
        setFeedback(null)
        setPicked(null)
        if (r.quiz) setQuiz(r.quiz as QuizState)
        if (r.quiz?.status === 'done' && (r.points ?? 0) > 0) {
          toast({ kind: 'success', title: t('quiz_reward'), body: r.quiz.correct + '/' + r.quiz.total + ' ' + t('quiz_correct') + ' · +' + fmtPts(r.points ?? 0) })
        } else if (r.quiz?.status === 'disqualified') {
          toast({ kind: 'error', title: t('quiz_disqualified_title'), body: t('quiz_disqualified_body') })
        } else if (r.awardError) {
          toast({ kind: 'error', title: r.awardError })
        }
      }, 450)
    } else { setPicked(null); if (r.quiz) setQuiz(r.quiz as QuizState) }
  }
  const claim = async () => {
    if (busy || !quiz?.quizId) return
    setBusy(true)
    const r = await claimQuiz(quiz.quizId).finally(() => setBusy(false))
    if (r.err) return toast({ kind: 'error', title: r.err })
    if (r.quiz) setQuiz(r.quiz as QuizState)
    if ((r.points ?? 0) > 0) toast({ kind: 'success', title: t('quiz_reward'), body: '+' + fmtPts(r.points ?? 0) + ' · ' + t('quiz_earned') })
  }
  const lives = quiz ? Math.max(0, quiz.maxWrong - quiz.wrong) : 0
  return (
    <div className="flex flex-col min-h-[calc(100dvh-12.25rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] md:min-h-[calc(100dvh-13rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] lg:min-h-0">
      <BackLink />
      <PageHead title={t('quiz_title')} sub={quiz ? `${t('quiz_sub_a')} ${quiz.total} ${t('quiz_sub_b')} ${fmtPts(perCorrectPts)} ${t('quiz_sub_c')}` : t('quiz_loading')} />
      <EarnSummary />
      {loadErr ? (
        <Card className="p-5 text-center">
          <span className="text-4xl">⚠️</span>
          <p className="font-extrabold text-lg mt-2">{t('quiz_load_error')}</p>
          <Btn className="mt-4 px-6 py-3" onClick={load}>{t('quiz_retry')}</Btn>
        </Card>
      ) : !quiz ? (
        <Card className="p-5 text-center"><p className="font-bold text-slate-500 dark:text-slate-400">{t('quiz_loading')}</p></Card>
      ) : quiz.status === 'ready' ? (
        <Card className="p-5 text-center lg:max-w-xl lg:mx-auto w-full flex-1 flex flex-col items-center justify-center">
          <span className="text-5xl">🧠</span>
          <p className="font-extrabold text-lg mt-3">{quiz.total} {t('quiz_sub_b')} {fmtPts(perCorrectPts)}</p>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-2 leading-relaxed">{t('quiz_rules').replace('{n}', String(quiz.maxWrong))}</p>
          <Btn className="w-full py-3.5 mt-5" busy={busy} disabled={busy} onClick={() => setAdOpen(true)}>{t('quiz_start')}</Btn>
        </Card>
      ) : quiz.status === 'active' && quiz.question ? (
        <div className="lg:max-w-xl lg:mx-auto w-full flex-1 flex flex-col">
          <Card className="p-4 mb-3">
            <div className="flex items-center justify-between text-xs font-bold text-slate-500 dark:text-slate-400 mb-2">
              <span className="tabular-nums">{t('quiz_question_of').replace('{n}', String(quiz.idx + 1)).replace('{total}', String(quiz.total))}</span>
              <span aria-label={lives + ' lives left'} className="text-sm tracking-wider">
                {Array.from({ length: quiz.maxWrong }).map((_, i) => <span key={i} className={i < lives ? '' : 'opacity-25 grayscale'}>❤️</span>)}
                <span className="tabular-nums ml-1.5 text-xs">{quiz.correct} ✓ · {quiz.wrong} ✗</span>
              </span>
            </div>
            <div className="h-2.5 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden" role="progressbar" aria-valuemin={0} aria-valuemax={quiz.total} aria-valuenow={quiz.idx} aria-label="Quiz progress">
              <div className="h-full rounded-full bg-gradient-to-r from-violet-600 to-cyan-500 transition-all duration-500" style={{ width: (quiz.total ? quiz.idx / quiz.total * 100 : 0) + '%' }} />
            </div>
          </Card>
          <Card className="p-5 flex-1 flex flex-col">
            <p className="font-extrabold text-base leading-relaxed">{quiz.question.q}</p>
            <div className="grid gap-2.5 mt-4 flex-1 content-evenly">
              {quiz.question.options.map((opt, oi) => {
                const isPicked = feedback?.picked === oi || picked === oi
                const isCorrect = feedback?.correctAnswer === oi
                return (
                  <button key={oi} disabled={busy || !!feedback || picked !== null} onClick={() => void answer(oi)} aria-pressed={isPicked}
                    className={`text-left min-h-[52px] rounded-2xl border-2 px-4 py-3 text-sm font-bold transition active:scale-[.99] ${
                      feedback && isCorrect ? 'border-emerald-500 bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      : feedback && isPicked ? 'border-rose-500 bg-rose-50 dark:bg-rose-500/15 text-rose-600 dark:text-rose-300'
                      : picked === oi ? 'border-violet-500 bg-violet-50 dark:bg-violet-500/15 text-violet-700 dark:text-violet-300'
                      : 'border-slate-200/80 dark:border-slate-700/70 bg-slate-50/60 dark:bg-slate-800/50'}`}>
                    {opt}{feedback && isCorrect ? ' ✓' : feedback && isPicked ? ' ✗' : picked === oi ? ' …' : ''}
                  </button>
                )
              })}
            </div>
            {feedback && (
              <p className={`text-center font-extrabold text-sm mt-4 ${feedback.wasCorrect ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'}`}>
                {feedback.wasCorrect ? '✓ ' + t('quiz_correct_answer') : '✗ ' + t('quiz_wrong_answer')}
              </p>
            )}
          </Card>
        </div>
      ) : quiz.status === 'disqualified' ? (
        <Card className="p-5 text-center lg:max-w-xl lg:mx-auto w-full flex-1 flex flex-col items-center justify-center">
          <span className="text-4xl">🚫</span>
          <p className="font-extrabold text-xl mt-2">{t('quiz_disqualified_title')}</p>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">{quiz.correct}/{quiz.total} {t('quiz_correct')} · {quiz.wrong} ✗</p>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">{t('quiz_disqualified_body')}</p>
        </Card>
      ) : quiz.status === 'awaiting_claim' ? (
        <Card className="p-5 text-center lg:max-w-xl lg:mx-auto w-full flex-1 flex flex-col items-center justify-center">
          <span className="text-4xl">🎉</span>
          <p className="font-extrabold text-xl mt-2">{quiz.correct}/{quiz.total} {t('quiz_correct')}</p>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">{t('quiz_points_pending')}</p>
          <Btn className="w-full py-3.5 mt-4" busy={busy} disabled={busy} onClick={claim}>{t('quiz_claim_points')}</Btn>
        </Card>
      ) : quiz.status === 'expired' ? (
        <Card className="p-5 text-center lg:max-w-xl lg:mx-auto w-full flex-1 flex flex-col items-center justify-center">
          <span className="text-4xl">⏰</span>
          <p className="font-extrabold text-xl mt-2">{t('quiz_expired_title')}</p>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">{t('quiz_expired_body')}</p>
        </Card>
      ) : (
        <Card className="p-5 text-center lg:max-w-xl lg:mx-auto w-full flex-1 flex flex-col items-center justify-center">
          <span className="text-4xl">{(quiz.points ?? 0) > 0 ? '🎉' : '📚'}</span>
          <p className="font-extrabold text-xl mt-2">{quiz.correct}/{quiz.total} {t('quiz_correct')}</p>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">{(quiz.points ?? 0) > 0 ? '+' + fmtPts(quiz.points ?? 0) + ' — ' + t('quiz_earned') + '.' : t('quiz_no_reward')}</p>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">{t('quiz_played_body')}</p>
        </Card>
      )}
      <AdStep kind="quiz" open={adOpen} onCancel={() => setAdOpen(false)} onDone={tok => { setAdOpen(false); void start(tok) }} />
      <EarnHistory />
    </div>
  )
}
