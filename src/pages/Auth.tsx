import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { AlertTriangle, ArrowDownToLine, ArrowLeft, ArrowUpFromLine, Bitcoin, CheckCircle2, Gift, Globe, HandCoins, Landmark, Loader2, Lock, Mail, Repeat, Send, ShieldCheck, Sparkles, TrendingUp, XCircle } from 'lucide-react'
import { useApp } from '../lib/store'
import { Btn, Input, PinBoxes } from '../components/ui'
import { Logo } from '../components/Layout'

// Cloudflare Turnstile (bot check on registration). Activation: create a
// Turnstile site for novawallet.pp.ua, put its site key here and the secret
// in the Worker (TURNSTILE_SECRET) — the widget and the server check both
// switch on automatically; while empty, registration is unchanged.
const TURNSTILE_SITE_KEY = ''

export default function Auth({ initialMode = 'landing' }: { initialMode?: 'landing' | 'login' | 'register' }) {
  const { login, pendingBootstrap, completeBootstrap, cancelBootstrap, register, checkUsername, requestEmailOtp, verifyEmailOtp, resetPasswordByGrant, resetPasswordByPin, verifyResetPin, requestRegOtp, confirmRegOtp, toast, t } = useApp()
  const navigate = useNavigate()
  const refCode = new URLSearchParams(window.location.search).get('ref') ?? (() => { try { return localStorage.getItem('nw_ref') ?? '' } catch { return '' } })()
  const [mode] = useState<'landing' | 'login' | 'register'>(refCode ? 'register' : initialMode)
  const [form, setForm] = useState({ name: '', username: '', email: '', phone: '', password: '', pin: '', referralCode: refCode })
  const [loginId, setLoginId] = useState(''); const [loginPw, setLoginPw] = useState('')
  const [step, setStep] = useState<'auth' | 'forgot'>('auth')
  const [fp, setFp] = useState({ email: '', pin: '', password: '' })
  const [fpPinStep, setFpPinStep] = useState<1 | 2>(1)
  const [fpConfirm, setFpConfirm] = useState('')
  const [fpMethod, setFpMethod] = useState<'email' | 'pin'>('email')
  const [fpOtp, setFpOtp] = useState('')
  const [fpSent, setFpSent] = useState(false)
  const [fpGrant, setFpGrant] = useState<string | null>(null)
  const [fpBusy, setFpBusy] = useState(false)
  const [loginBusy, setLoginBusy] = useState(false)
  const [regStep, setRegStep] = useState<'form' | 'otp'>('form')
  const [regOtp, setRegOtp] = useState('')
  const [regBusy, setRegBusy] = useState(false)
  const [fpOtpVerified, setFpOtpVerified] = useState(false)
  const [err, setErr] = useState('')
  const [tsToken, setTsToken] = useState('')
  const tsRef = useRef<HTMLDivElement | null>(null)
  const errRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => { if (err) errRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }) }, [err])
  useEffect(() => {
    if (!TURNSTILE_SITE_KEY || mode !== 'register' || !tsRef.current) return
    const w = window as any
    const render = () => { try { w.turnstile?.render(tsRef.current, { sitekey: TURNSTILE_SITE_KEY, callback: (tok: string) => setTsToken(tok) }) } catch { /* widget optional */ } }
    if (w.turnstile) render()
    else {
      const sc = document.createElement('script'); sc.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js'; sc.async = true; sc.onload = render; document.head.appendChild(sc)
    }
  }, [mode])
  const set = (k: string) => (e: any) => setForm(f => ({ ...f, [k]: e.target.value }))

  const afterLogin = (id: string) => {
    toast({ kind: 'success', title: 'Welcome back!' })
    // Always land on Home after a fresh login — never restore the page that was
    // open before the previous session ended.
    navigate(id.includes('admin') ? '/admin' : '/')
  }
  const doLogin = async (id = loginId, pw = loginPw) => {
    if (loginBusy) return
    setLoginBusy(true)
    try {
      const e = await login(id.trim().toLowerCase(), pw)
      if (e === 'bootstrap_incomplete') { setErr(''); return } // completion flow below takes over
      if (e) { setErr(e); return }
      afterLogin(id)
    } finally { setLoginBusy(false) }
  }
  const doVerifyPin = async () => {
    if (fpBusy) return
    if (!fp.email.trim()) { setErr('Enter your email address.'); return }
    if (fp.pin.length !== 4) { setErr('Enter your 4-digit PIN.'); return }
    setFpBusy(true)
    try {
      const e = await verifyResetPin(fp.email, fp.pin)
      if (e) { setErr(e); return }
      setErr(''); setFpPinStep(2)
    } finally { setFpBusy(false) }
  }
  const doReset = async () => {
    if (fpBusy) return
    if (fp.password.length < 6) { setErr('Password must be at least 6 characters.'); return }
    if (fp.password !== fpConfirm) { setErr('Passwords do not match. Enter the same password twice.'); return }
    setFpBusy(true)
    try {
      const e = await resetPasswordByPin(fp.email, fp.pin, fp.password)
      if (e) { setErr(e); return }
      toast({ kind: 'success', title: 'Password reset', body: 'Log in with your new password.' })
      setLoginId(fp.email); setLoginPw(''); setErr(''); setStep('auth'); setFpPinStep(1); setFpConfirm('')
    } finally { setFpBusy(false) }
  }
  const sendFpCode = async () => {
    if (fpBusy) return
    setFpBusy(true)
    try {
      const waitToast = (secs: number) => {
        const m = Math.floor(secs / 60), ss = String(secs % 60).padStart(2, '0')
        toast({ kind: 'info', title: 'Please wait', body: `A code was already sent to ${fp.email}. It stays valid for ${m}:${ss} more — enter it below, or wait for it to expire to request a new one.` })
      }
      // Server-emailed code only (newest code wins). An unreachable API
      // or unavailable email delivery is an honest error — a code is
      // never generated or shown on this device.
      const r = await requestEmailOtp(fp.email)
      if (r.error) { setErr(r.error); return }
      if (r.waitSeconds > 0) { waitToast(r.waitSeconds); setFpSent(true); setFpOtpVerified(false); setErr(''); return }
      setFpSent(true); setFpOtp(''); setFpOtpVerified(false); setErr('')
    } finally { setFpBusy(false) }
  }
  const verifyFpCode = async () => {
    if (fpBusy) return
    setFpBusy(true)
    try {
      const r = await verifyEmailOtp(fp.email, fpOtp)
      if (r.error) { setErr(r.error); return }
      setFpGrant(r.grant); setErr(''); setFpOtpVerified(true)
    } finally { setFpBusy(false) }
  }
  const doResetOtp = async () => {
    if (fpBusy) return
    if (fp.password.length < 6) { setErr('Password must be at least 6 characters.'); return }
    if (fp.password !== fpConfirm) { setErr('Passwords do not match. Enter the same password twice.'); return }
    setFpBusy(true)
    try {
      const e = await resetPasswordByGrant(fp.email, fpGrant || '', fp.password)
      if (e) { setErr(e); return }
      toast({ kind: 'success', title: 'Password reset', body: 'Log in with your new password.' })
      setLoginId(fp.email); setLoginPw(''); setErr(''); setStep('auth'); setFpOtp(''); setFpSent(false); setFpGrant(null); setFpOtpVerified(false)
    } finally { setFpBusy(false) }
  }
  // Live username availability for the registration form: the customer
  // picks their own username, so show at once whether it is free.
  const [unameState, setUnameState] = useState<'idle' | 'checking' | 'ok' | 'taken' | 'invalid'>('idle')
  useEffect(() => {
    const u = form.username.trim().toLowerCase()
    if (!u) { setUnameState('idle'); return }
    if (!/^[a-z0-9_]{3,24}$/.test(u)) { setUnameState('invalid'); return }
    setUnameState('checking')
    const h = setTimeout(async () => { const r = await checkUsername(u); setUnameState(r ? (r.available ? 'ok' : 'taken') : 'idle') }, 600)
    return () => clearTimeout(h)
  }, [form.username])
  const doRegister = async (verifyGrant?: string) => {
    // verifyGrant comes from the email-OTP step; registration never
    // proceeds without it.
    setErr('')
    if (form.password.length < 6) return setErr('Password must be at least 6 characters.')
    if (!/^\d{4}$/.test(form.pin)) return setErr('Transaction PIN must be exactly 4 digits.')
    const e = await register({ ...form, email: form.email.trim().toLowerCase(), username: form.username.trim().toLowerCase(), referralCode: form.referralCode.trim() || undefined, turnstileToken: tsToken || undefined, verifyGrant })
    if (e === 'bootstrap_incomplete') { setErr(''); return }
    if (e) return setErr(e)
    try { localStorage.removeItem('nw_ref') } catch { /* ignore */ }
    toast({ kind: 'success', title: 'Account created', body: 'Welcome to NovaWallet.' })
    navigate('/')
  }
  // Registration starts with email verification: a 6-digit code proves the
  // address is real before the account exists. If the code cannot be
  // emailed, registration stops with an honest error.
  const startRegister = async () => {
    if (unameState === 'taken') return setErr('That username is already taken \u2014 please choose another.')
    if (unameState === 'invalid') return setErr('Username must be 3\u201324 characters: lowercase letters, numbers or underscore.')
    if (regBusy) return
    if (form.password.length < 6) return setErr('Password must be at least 6 characters.')
    if (!/^\d{4}$/.test(form.pin)) return setErr('Transaction PIN must be exactly 4 digits.')
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim())) return setErr('Enter a valid email address.')
    setRegBusy(true)
    try {
      const r = await requestRegOtp(form.email)
      if (r.error) { setErr(r.error); return }
      if (r.alreadyRegistered) { setErr('An account with this email already exists. Please log in.'); return }
      if (r.waitSeconds > 0) {
        const m = Math.floor(r.waitSeconds / 60), ss = String(r.waitSeconds % 60).padStart(2, '0')
        toast({ kind: 'info', title: 'Please wait', body: `A code was already sent to ${form.email.trim().toLowerCase()}. It stays valid for ${m}:${ss} more — enter it below.` })
      }
      setErr(''); setRegOtp(''); setRegStep('otp')
    } finally { setRegBusy(false) }
  }
  const verifyRegAndRegister = async () => {
    if (regBusy) return
    setRegBusy(true)
    try {
      const r = await confirmRegOtp(form.email, regOtp)
      if (r.error || !r.grant) { setErr(r.error || 'Verification failed.'); return }
      setErr('')
      await doRegister(r.grant)
    } finally { setRegBusy(false) }
  }
  const resendRegCode = async () => {
    if (regBusy) return
    setRegBusy(true)
    try {
      const r = await requestRegOtp(form.email)
      if (r.error) { setErr(r.error); return }
      if (r.waitSeconds > 0) {
        const m = Math.floor(r.waitSeconds / 60), ss = String(r.waitSeconds % 60).padStart(2, '0')
        toast({ kind: 'info', title: 'Please wait', body: `Your current code stays valid for ${m}:${ss} more — enter it below, or wait for it to expire to request a new one.` })
        return
      }
      setRegOtp(''); toast({ kind: 'success', title: 'New code sent', body: 'Check your inbox for the fresh 6-digit code.' })
    } finally { setRegBusy(false) }
  }
  // ---- Bootstrap completion: Firebase sign-in worked but the server
  // profile was never created (interrupted registration). Finish setup
  // with a fresh email OTP grant instead of entering a broken account.
  const [bootForm, setBootForm] = useState({ name: '', username: '', phone: '', pin: '' })
  const [bootOtp, setBootOtp] = useState('')
  const [bootSent, setBootSent] = useState(false)
  const [bootBusy, setBootBusy] = useState(false)
  const [bootGrantMode, setBootGrantMode] = useState<'verify' | 'password'>('verify')
  useEffect(() => {
    if (pendingBootstrap) {
      setBootForm({ name: pendingBootstrap.name, username: pendingBootstrap.username, phone: pendingBootstrap.phone, pin: '' })
      setBootOtp(''); setBootSent(false); setErr('')
    }
  }, [pendingBootstrap?.email, pendingBootstrap?.reason]) // eslint-disable-line react-hooks/exhaustive-deps
  const sendBootCode = async () => {
    if (!pendingBootstrap || bootBusy) return
    setBootBusy(true)
    try {
      const r = await requestRegOtp(pendingBootstrap.email)
      if (r.error) { setErr(r.error); return }
      if (r.emailed) {
        setBootGrantMode('verify'); setBootSent(true); setErr('')
        if (r.waitSeconds > 0) toast({ kind: 'info', title: 'Please wait', body: 'A code was already sent — it stays valid for a little longer. Enter it below.' })
        else toast({ kind: 'success', title: 'Verification code sent', body: 'Check your inbox for a 6-digit code.' })
        return
      }
      // Verify-email flow unavailable for this address — fall back to the
      // password-OTP grant (the server heal accepts a fresh grant).
      const pr = await requestEmailOtp(pendingBootstrap.email)
      if (pr.error) { setErr(pr.error); return }
      if (!pr.emailed) { setErr('Email verification is not available right now. Please contact support to finish setting up your account.'); return }
      setBootGrantMode('password'); setBootSent(true); setErr('')
      toast({ kind: 'success', title: 'Verification code sent', body: 'Check your inbox for a 6-digit code.' })
    } finally { setBootBusy(false) }
  }
  const finishBoot = async () => {
    if (!pendingBootstrap || bootBusy) return
    if (bootForm.name.trim().length < 3) return setErr('Enter your full name.')
    if (!/^[a-z0-9_.]{3,24}$/.test(bootForm.username.trim().toLowerCase())) return setErr('Username must be 3–24 characters: lowercase letters, numbers, dot or underscore.')
    if (pendingBootstrap.needsPin && !/^\d{4}$/.test(bootForm.pin)) return setErr('Set a 4-digit transaction PIN.')
    if (bootOtp.length !== 6) return setErr('Enter the 6-digit code sent to your email.')
    setBootBusy(true)
    try {
      const v = bootGrantMode === 'verify' ? await confirmRegOtp(pendingBootstrap.email, bootOtp) : await verifyEmailOtp(pendingBootstrap.email, bootOtp)
      if (v.error || !v.grant) { setErr(v.error || 'Verification failed. Please check the code and try again.'); return }
      const e = await completeBootstrap({ username: bootForm.username.trim().toLowerCase(), name: bootForm.name.trim(), phone: bootForm.phone.trim(), pin: bootForm.pin || undefined, verifyGrant: v.grant })
      if (e) { setErr(e); setBootOtp(''); setBootSent(false); return }
      setErr('')
      toast({ kind: 'success', title: 'Wallet setup complete', body: 'Welcome to NovaWallet.' })
      navigate('/')
    } finally { setBootBusy(false) }
  }
  const features = [
    { icon: ArrowDownToLine, t: t('act_add'), d: t('feat_add_d') },
    { icon: ArrowUpFromLine, t: t('act_cashout'), d: t('feat_cashout_d') },
    { icon: Send, t: t('act_send'), d: t('feat_send_d') },
    { icon: Bitcoin, t: t('act_buy'), d: t('feat_buy_d') },
    { icon: HandCoins, t: t('act_loan'), d: t('feat_loan_d') },
    { icon: Gift, t: t('act_referral'), d: t('feat_ref_d') },
  ]
  const payWays = [
    { icon: Repeat, label: t('pay_binance') }, { icon: Bitcoin, label: t('pay_usdt_networks') },
    { icon: Landmark, label: t('pay_bank') }, { icon: Globe, label: t('pay_mobile') },
  ]
  const stats: [string, string][] = [[t('stat_users_v'), t('stat_users')], [t('stat_fees_v'), t('stat_fees')], [t('stat_apy_v'), t('stat_apy')], [t('stat_speed_v'), t('stat_speed')]]
  const pillars = [
    { icon: ShieldCheck, t: t('why_sec_t'), d: t('why_sec_d') },
    { icon: TrendingUp, t: t('why_earn_t'), d: t('why_earn_d') },
    { icon: Globe, t: t('why_global_t'), d: t('why_global_d') },
  ]
  const steps: [string, string][] = [[t('how_1_t'), t('how_1_d')], [t('how_2_t'), t('how_2_d')], [t('how_3_t'), t('how_3_d')]]
  if (mode === 'landing' && !pendingBootstrap) return (
    <div className="min-h-dvh bg-slate-50 dark:bg-slate-950 overflow-x-hidden">
      <div className="pointer-events-none absolute inset-x-0 top-0 h-[480px] bg-gradient-to-b from-violet-600/12 via-purple-500/6 to-transparent dark:from-violet-600/20" />
      <header className="relative max-w-6xl mx-auto px-4 h-16 flex items-center justify-between gap-3">
        <Logo />
        <div className="flex items-center gap-2 shrink-0">
          <Btn variant="ghost" className="px-4 whitespace-nowrap hidden sm:inline-flex" onClick={() => navigate('/login')}>{t('login')}</Btn>
          <Btn className="px-5 whitespace-nowrap" onClick={() => navigate('/register')}>{t('get_started')}</Btn>
        </div>
      </header>
      <section className="relative max-w-6xl mx-auto px-4 pt-10 sm:pt-14 pb-14 text-center">
        <div className="anim-fade-up">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-violet-100 dark:bg-violet-500/15 text-violet-700 dark:text-violet-300 px-3.5 py-1.5 text-xs font-bold"><Globe size={13} /> {t('landing_badge')}</span>
          <h1 className="mt-5 text-4xl sm:text-6xl font-extrabold tracking-tight text-slate-900 dark:text-white leading-[1.05]">{t('landing_title_a')}<br /><span className="bg-gradient-to-r from-violet-600 via-purple-500 to-cyan-500 bg-clip-text text-transparent">{t('landing_title_b')}</span></h1>
          <p className="mt-5 text-base sm:text-lg text-slate-500 dark:text-slate-400 max-w-2xl mx-auto leading-relaxed">{t('landing_sub')}</p>
          <div className="mt-8 flex flex-wrap gap-3 justify-center px-1">
            <Btn className="px-7 py-4 text-base" onClick={() => navigate('/register')}><Sparkles size={18} /> {t('create_free_account')}</Btn>
            <Btn variant="outline" className="px-7 py-4 text-base bg-white/70 dark:bg-slate-900/70" onClick={() => navigate('/login')}>{t('login')}</Btn>
          </div>
          <div className="mt-6 flex flex-wrap justify-center gap-2 text-xs font-bold text-slate-600 dark:text-slate-300">
            {[t('chip_currencies'), t('chip_coins'), t('chip_langs'), t('chip_support')].map(c => (
              <span key={c} className="inline-flex items-center gap-1.5 rounded-full bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 px-3 py-1.5"><CheckCircle2 size={13} className="text-emerald-500" /> {c}</span>
            ))}
          </div>
        </div>

        <div className="mt-10 grid grid-cols-2 sm:grid-cols-4 gap-3">
          {stats.map(([v, l]) => (
            <div key={l} className="rounded-3xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 py-5 px-3">
              <p className="text-2xl sm:text-3xl font-extrabold bg-gradient-to-r from-violet-600 to-cyan-500 bg-clip-text text-transparent">{v}</p>
              <p className="text-[11px] sm:text-xs font-semibold text-slate-500 mt-1">{l}</p>
            </div>
          ))}
        </div>

        <div className="mt-10 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-left">
          {features.map(f => (
            <div key={f.t} className="rounded-3xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 p-5 hover:shadow-xl hover:-translate-y-0.5 transition-all">
              <div className="w-11 h-11 rounded-2xl bg-gradient-to-br from-violet-600 to-cyan-500 text-white flex items-center justify-center mb-3 shadow-lg shadow-violet-600/20"><f.icon size={20} /></div>
              <h3 className="font-bold text-slate-900 dark:text-white">{f.t}</h3><p className="text-xs text-slate-500 mt-1 leading-relaxed">{f.d}</p>
            </div>
          ))}
        </div>

        <div className="mt-14 text-left sm:text-center">
          <h2 className="text-2xl sm:text-3xl font-extrabold text-slate-900 dark:text-white">{t('pay_title')}</h2>
          <p className="mt-2 text-sm sm:text-base text-slate-500 dark:text-slate-400 max-w-xl mx-auto leading-relaxed">{t('pay_sub')}</p>
          <div className="mt-6 flex flex-wrap justify-center gap-2.5">
            {payWays.map(pw => (
              <span key={pw.label} className="inline-flex items-center gap-2 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 px-4 py-3 font-bold text-sm text-slate-700 dark:text-slate-200"><pw.icon size={17} className="text-violet-600" /> {pw.label}</span>
            ))}
          </div>
        </div>

        <div className="mt-14 text-left">
          <h2 className="text-2xl sm:text-3xl font-extrabold text-slate-900 dark:text-white text-center">{t('why_title')}</h2>
          <div className="mt-6 grid sm:grid-cols-3 gap-3">
            {pillars.map(p => (
              <div key={p.t} className="rounded-3xl bg-gradient-to-b from-white to-slate-50 dark:from-slate-900 dark:to-slate-900/60 border border-slate-200/70 dark:border-slate-800 p-6">
                <div className="w-12 h-12 rounded-2xl bg-violet-100 dark:bg-violet-500/15 text-violet-600 dark:text-violet-300 flex items-center justify-center mb-4"><p.icon size={22} /></div>
                <h3 className="font-extrabold text-slate-900 dark:text-white">{p.t}</h3>
                <p className="text-sm text-slate-500 mt-1.5 leading-relaxed">{p.d}</p>
              </div>
            ))}
          </div>
        </div>

        <div className="mt-14">
          <h2 className="text-2xl sm:text-3xl font-extrabold text-slate-900 dark:text-white">{t('how_title')}</h2>
          <div className="mt-6 grid sm:grid-cols-3 gap-3 text-left">
            {steps.map(([st, sd], i) => (
              <div key={st} className="relative rounded-3xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 p-6">
                <span className="absolute -top-3 left-5 w-8 h-8 rounded-full bg-gradient-to-br from-violet-600 to-cyan-500 text-white text-sm font-extrabold flex items-center justify-center shadow-lg shadow-violet-600/25">{i + 1}</span>
                <h3 className="font-extrabold text-slate-900 dark:text-white mt-1">{st}</h3>
                <p className="text-sm text-slate-500 mt-1.5 leading-relaxed">{sd}</p>
              </div>
            ))}
          </div>
        </div>


        {/* SEO content: what NovaWallet is + FAQs. The FAQ text matches the
            FAQPage structured data and <noscript> content in index.html —
            keep all three in sync when editing. */}
        <div className="mt-14 text-left">
          <h2 className="text-2xl sm:text-3xl font-extrabold text-slate-900 dark:text-white text-center">What is NovaWallet?</h2>
          <div className="mt-4 max-w-3xl mx-auto space-y-3 text-sm sm:text-base text-slate-500 dark:text-slate-400 leading-relaxed">
            <p><strong className="text-slate-700 dark:text-slate-200">NovaWallet</strong> is a crypto wallet and digital finance app at <strong className="text-slate-700 dark:text-slate-200">novawallet.pp.ua</strong>, built for users worldwide. Hold and send USDT, trade 32+ cryptocurrencies, stake for rewards, apply for loans and earn daily rewards from one account, wherever you are — with balances held in USDT.</p>
            <p>Add money through Binance, crypto networks, bank transfer, or mobile money and local payment methods where available, then send money to other NovaWallet users anywhere in the world, cash out through supported channels, or grow your balance with staking plans earning up to 16% APY depending on the term.</p>
            <p>NovaWallet is available to users worldwide — one account for USDT deposits, transfers, crypto trading, staking, loans and rewards.</p>
          </div>
          <h2 className="mt-12 text-2xl sm:text-3xl font-extrabold text-slate-900 dark:text-white text-center">NovaWallet frequently asked questions</h2>
          <div className="mt-6 max-w-3xl mx-auto space-y-3">
              <details key={"What is NovaWallet?"} className="group rounded-3xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 px-5 py-4">
                <summary className="cursor-pointer list-none font-bold text-slate-900 dark:text-white flex items-center justify-between gap-3">What is NovaWallet?<span className="text-violet-600 transition-transform group-open:rotate-45" aria-hidden="true">+</span></summary>
                <p className="mt-2.5 text-sm text-slate-500 dark:text-slate-400 leading-relaxed">NovaWallet is a worldwide crypto wallet and digital finance app at novawallet.pp.ua. It lets you hold and send USDT, trade 32+ cryptocurrencies, stake for rewards, apply for loans and earn daily rewards from one account, wherever you are.</p>
              </details>
              <details key={"How can I deposit money into NovaWallet?"} className="group rounded-3xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 px-5 py-4">
                <summary className="cursor-pointer list-none font-bold text-slate-900 dark:text-white flex items-center justify-between gap-3">How can I deposit money into NovaWallet?<span className="text-violet-600 transition-transform group-open:rotate-45" aria-hidden="true">+</span></summary>
                <p className="mt-2.5 text-sm text-slate-500 dark:text-slate-400 leading-relaxed">Open Add Money and choose an available channel: Binance, a crypto network, bank transfer, or mobile money and local payment methods where available. Deposits are made in USDT (minimum $10, maximum 10,000 USDT per deposit) and are credited after verification or approval.</p>
              </details>
              <details key={"Do I need KYC to use NovaWallet?"} className="group rounded-3xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 px-5 py-4">
                <summary className="cursor-pointer list-none font-bold text-slate-900 dark:text-white flex items-center justify-between gap-3">Do I need KYC to use NovaWallet?<span className="text-violet-600 transition-transform group-open:rotate-45" aria-hidden="true">+</span></summary>
                <p className="mt-2.5 text-sm text-slate-500 dark:text-slate-400 leading-relaxed">You can create a NovaWallet account and get started without completing KYC. Some features and bonuses require identity verification, and the referral sign-up bonus is paid after the invited user completes KYC.</p>
              </details>
              <details key={"How does NovaWallet staking work?"} className="group rounded-3xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 px-5 py-4">
                <summary className="cursor-pointer list-none font-bold text-slate-900 dark:text-white flex items-center justify-between gap-3">How does NovaWallet staking work?<span className="text-violet-600 transition-transform group-open:rotate-45" aria-hidden="true">+</span></summary>
                <p className="mt-2.5 text-sm text-slate-500 dark:text-slate-400 leading-relaxed">You can stake your balance in flexible or fixed-term plans. Longer plans can earn up to 16% APY, depending on the plan you choose. Rates and plan terms can change, so check the current plan details in the app before staking.</p>
              </details>
              <details key={"Can I get a loan from NovaWallet?"} className="group rounded-3xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 px-5 py-4">
                <summary className="cursor-pointer list-none font-bold text-slate-900 dark:text-white flex items-center justify-between gap-3">Can I get a loan from NovaWallet?<span className="text-violet-600 transition-transform group-open:rotate-45" aria-hidden="true">+</span></summary>
                <p className="mt-2.5 text-sm text-slate-500 dark:text-slate-400 leading-relaxed">Eligible Level 2 and higher accounts can apply for a NovaWallet loan in the app. Your limit depends on your account level and eligibility, applications are reviewed, and the repayment terms are shown before you accept.</p>
              </details>
              <details key={"How does the NovaWallet referral bonus work?"} className="group rounded-3xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 px-5 py-4">
                <summary className="cursor-pointer list-none font-bold text-slate-900 dark:text-white flex items-center justify-between gap-3">How does the NovaWallet referral bonus work?<span className="text-violet-600 transition-transform group-open:rotate-45" aria-hidden="true">+</span></summary>
                <p className="mt-2.5 text-sm text-slate-500 dark:text-slate-400 leading-relaxed">Share your NovaWallet referral link with a friend. When your friend registers and completes KYC, they receive a $5 bonus and you receive a $10 bonus, subject to the referral terms shown in the app.</p>
              </details>
              <details key={"Is NovaWallet available worldwide?"} className="group rounded-3xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 px-5 py-4">
                <summary className="cursor-pointer list-none font-bold text-slate-900 dark:text-white flex items-center justify-between gap-3">Is NovaWallet available worldwide?<span className="text-violet-600 transition-transform group-open:rotate-45" aria-hidden="true">+</span></summary>
                <p className="mt-2.5 text-sm text-slate-500 dark:text-slate-400 leading-relaxed">Yes. NovaWallet is built for users around the world: balances are held in USDT, and deposit and cash-out options such as Binance, crypto networks, bank transfer and mobile money are offered where available. Some features may depend on your country and account level.</p>
              </details>
          </div>
        </div>

        <div className="mt-14 rounded-[2rem] bg-gradient-to-br from-violet-700 via-purple-700 to-indigo-800 text-white p-8 sm:p-10 shadow-2xl shadow-violet-700/25">
          <h2 className="text-2xl sm:text-3xl font-extrabold">{t('cta_title')}</h2>
          <p className="mt-2 text-white/80 max-w-md mx-auto leading-relaxed">{t('cta_sub')}</p>
          <button type="button" onClick={() => navigate('/register')} className="mt-6 inline-flex items-center justify-center gap-2 rounded-2xl bg-white px-8 py-4 text-base font-extrabold text-violet-700 shadow-[0_16px_36px_-10px_rgba(0,0,0,0.45)] ring-1 ring-white/70 hover:bg-violet-50 hover:scale-[1.02] active:scale-[.98] transition">{t('create_free_account')}</button>
        </div>

        <p className="mt-10 text-xs font-semibold text-slate-500 dark:text-slate-400 flex items-center justify-center gap-1.5"><Repeat size={12} /> {t('market_note')}</p>
        <p className="mt-3 text-xs font-semibold text-slate-500 dark:text-slate-400">{t('footer_note')} · support@novawallet.pp.ua</p>
        <nav aria-label="NovaWallet" className="mt-4 flex flex-wrap items-center justify-center gap-x-5 gap-y-2 text-xs font-semibold">
          <Link to="/register" className="text-violet-600 dark:text-violet-400 hover:underline inline-flex items-center min-h-11 px-1">Create a free NovaWallet account</Link>
          <Link to="/login" className="text-violet-600 dark:text-violet-400 hover:underline inline-flex items-center min-h-11 px-1">Log in to NovaWallet</Link>
          <Link to="/terms" className="text-violet-600 dark:text-violet-400 hover:underline inline-flex items-center min-h-11 px-1">NovaWallet Terms of Service</Link>
          <Link to="/privacy" className="text-violet-600 dark:text-violet-400 hover:underline inline-flex items-center min-h-11 px-1">NovaWallet Privacy Policy</Link>
          <Link to="/earn-usdt" className="text-violet-600 dark:text-violet-400 hover:underline inline-flex items-center min-h-11 px-1">Earn USDT</Link>
          <Link to="/usdt-staking" className="text-violet-600 dark:text-violet-400 hover:underline inline-flex items-center min-h-11 px-1">USDT Staking</Link>
          <Link to="/crypto-card" className="text-violet-600 dark:text-violet-400 hover:underline inline-flex items-center min-h-11 px-1">Crypto Card</Link>
          <Link to="/blog" className="text-violet-600 dark:text-violet-400 hover:underline inline-flex items-center min-h-11 px-1">NovaWallet Blog</Link>
        </nav>
      </section>
    </div>
  )
  return (
    <div className="relative min-h-dvh overflow-hidden bg-gradient-to-b from-violet-50 via-slate-50 to-slate-100 dark:from-slate-950 dark:via-[#0b0722] dark:to-slate-950 flex justify-center p-4">
      {/* Ambient glow — same drifting blobs as the lock screen */}
      <div className="pointer-events-none absolute -top-28 -left-24 w-80 h-80 rounded-full bg-violet-500/25 blur-3xl animate-[nw-drift_8s_ease-in-out_infinite_alternate]" />
      <div className="pointer-events-none absolute -bottom-32 -right-20 w-96 h-96 rounded-full bg-cyan-400/20 blur-3xl animate-[nw-drift_10s_ease-in-out_infinite_alternate-reverse]" />
      <div className="pointer-events-none absolute top-1/3 left-1/2 -translate-x-1/2 w-72 h-72 rounded-full bg-fuchsia-500/10 blur-3xl" />
      <div className="relative w-full max-w-md lg:max-w-xl anim-fade-up my-auto">
        <div className="flex flex-col items-center mb-6">
          <div className="rounded-[26px] p-[2px] bg-gradient-to-br from-violet-500 via-fuchsia-500 to-cyan-400 shadow-[0_0_36px_rgba(139,92,246,.45)] mb-3.5">
            <div className="rounded-[24px] bg-white dark:bg-slate-950 px-5 py-3.5"><Logo size={40} /></div>
          </div>
          <h1 className="text-2xl font-extrabold tracking-tight text-slate-900 dark:text-white text-center">{step === 'forgot' ? t('reset_password') : mode === 'login' ? <>{t('welcome_back_to')} <span className="bg-gradient-to-r from-violet-600 via-purple-500 to-cyan-500 bg-clip-text text-transparent">NovaWallet</span></> : <>{t('join_word')} <span className="bg-gradient-to-r from-violet-600 via-purple-500 to-cyan-500 bg-clip-text text-transparent">NovaWallet</span></>}</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1 text-center">{step === 'forgot' ? t('auth_forgot_sub') : mode === 'login' ? t('auth_login_sub') : t('auth_register_sub')}</p>
        </div>
        <div className="rounded-[26px] p-[1.5px] bg-gradient-to-br from-violet-500/50 via-slate-200/60 to-cyan-400/50 dark:from-violet-500/60 dark:via-slate-700/50 dark:to-cyan-400/50 shadow-2xl shadow-violet-600/15">
        <div className="rounded-[25px] bg-white/95 dark:bg-slate-900/95 backdrop-blur p-6">
          {step === 'auth' && !pendingBootstrap && <div className="grid grid-cols-2 gap-1 p-1 rounded-2xl bg-slate-100 dark:bg-slate-800 mb-5">
            {(['login', 'register'] as const).map(m => (
              <button key={m} aria-pressed={mode === m} onClick={() => { navigate(m === 'login' ? '/login' : '/register'); setErr(''); setRegStep('form') }} className={`min-h-11 rounded-xl text-sm font-bold ${mode === m ? 'bg-white dark:bg-slate-900 shadow text-violet-600' : 'text-slate-600 dark:text-slate-300'}`}>{m === 'login' ? t('login') : t('register')}</button>
            ))}
          </div>}
          <div aria-live="polite" className="min-h-[3.25rem] mb-1">
            {err && <div ref={errRef} role="alert" className="mb-3 rounded-2xl bg-rose-100 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 px-4 py-3 text-sm font-semibold flex gap-2"><AlertTriangle size={17} aria-hidden className="shrink-0 mt-0.5" /><span>{err}</span></div>}
          </div>
          {pendingBootstrap ? (
            <div className="space-y-4">
              <div>
                <p className="font-extrabold text-lg">{t('finish_setup')}</p>
                <p className="text-sm text-slate-500 mt-1 leading-relaxed">
                  {pendingBootstrap.reason === 'username_taken'
                    ? 'That username is already taken. Choose a different username below, verify your email, and setup will finish.'
                    : pendingBootstrap.reason === 'registration_closed'
                      ? 'New registrations are currently closed. If you already created this account, verify your email below to finish setup — or contact support.'
                      : 'Your account was created but wallet setup did not finish. Confirm your details and verify your email to complete it.'}
                </p>
                <p className="text-xs font-bold text-slate-500 dark:text-slate-400 mt-2">{pendingBootstrap.email}</p>
              </div>
              <Input label={t('full_name')} placeholder={t('your_name')} autoComplete="name" value={bootForm.name} onChange={e => setBootForm(f => ({ ...f, name: e.target.value }))} />
              <Input label={t('username')} placeholder="username" autoComplete="username" autoCapitalize="none" value={bootForm.username} onChange={e => setBootForm(f => ({ ...f, username: e.target.value }))} />
              <Input label={t('phone')} type="tel" inputMode="tel" autoComplete="tel" placeholder={t('phone_placeholder')} value={bootForm.phone} onChange={e => setBootForm(f => ({ ...f, phone: e.target.value }))} />
              {pendingBootstrap.needsPin && <PinBoxes label={t('pin_4digit')} value={bootForm.pin} onChange={v => setBootForm(f => ({ ...f, pin: v }))} />}
              {!bootSent ? (
                <Btn className="w-full py-3.5 min-h-11" busy={bootBusy} disabled={bootBusy} onClick={sendBootCode}>{t('send_code_6')}</Btn>
              ) : (
                <>
                  <div className="rounded-2xl bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200/70 dark:border-emerald-500/20 px-4 py-3.5 text-center">
                    <p className="text-xs font-bold text-emerald-700 dark:text-emerald-300 flex items-center justify-center gap-1.5 flex-wrap"><Mail size={14} aria-hidden /> {t('code_sent_a')} <b>{pendingBootstrap.email}</b>. {t('code_sent_b')}</p>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-1.5 leading-relaxed">{t('spam_pre')} <b>{t('spam_folder')}</b> {t('spam_post')}</p>
                  </div>
                  <PinBoxes label={t('enter_code_6')} length={6} showDigits value={bootOtp} onChange={setBootOtp} />
                  <Btn className="w-full py-3.5 min-h-11" busy={bootBusy} disabled={bootOtp.length !== 6 || bootBusy} title={bootOtp.length !== 6 ? t('enter_code_6') : undefined} onClick={finishBoot}>{t('verify_finish')}</Btn>
                  <button onClick={sendBootCode} className="w-full min-h-11 text-center text-sm font-bold text-violet-600">{t('didnt_get_it')}</button>
                </>
              )}
              <button onClick={() => { cancelBootstrap(); setErr('') }} className="w-full min-h-11 flex items-center justify-center gap-1.5 text-center text-sm font-bold text-slate-600 dark:text-slate-300"><ArrowLeft size={15} aria-hidden /> {t('cancel_sign_out')}</button>
            </div>
          ) : step === 'forgot' ? (
            <div className="space-y-4">
              <div>
                <p className="font-extrabold text-lg">{t('reset_password')}</p>
                <p className="text-sm text-slate-500 mt-1">Choose how to verify it's you, then pick a new password.</p>
              </div>
              <div className="grid grid-cols-2 gap-1 p-1 rounded-2xl bg-slate-100 dark:bg-slate-800">
                {([['email', t('with_email')], ['pin', t('with_pin')]] as const).map(([m, l]) => (
                  <button key={m} aria-pressed={fpMethod === m} onClick={() => { setFpMethod(m); setErr(''); setFpSent(false); setFpGrant(null); setFpOtpVerified(false); setFpPinStep(1); setFpConfirm('') }} className={`min-h-11 rounded-xl text-sm font-bold transition ${fpMethod === m ? 'bg-white dark:bg-slate-900 shadow text-violet-600' : 'text-slate-600 dark:text-slate-300'}`}>{l}</button>
                ))}
              </div>
              {fpMethod === 'pin' ? fpPinStep === 1 ? (
                <>
                  <p className="text-sm text-slate-500 leading-relaxed">Step 1 of 2 — enter your email and transaction PIN to verify it's you.</p>
                  <Input label={t('email_label')} type="email" inputMode="email" autoComplete="email" placeholder="you@email.com" value={fp.email} onChange={e => setFp(f => ({ ...f, email: e.target.value }))} />
                  <PinBoxes label={t('pin_4digit')} value={fp.pin} onChange={v => setFp(f => ({ ...f, pin: v }))} onEnter={doVerifyPin} />
                  <Btn className="w-full py-3.5 min-h-11" busy={fpBusy} disabled={fpBusy} onClick={doVerifyPin}>{t('verify_word')}</Btn>
                </>
              ) : (
                <>
                  <p className="text-center text-sm font-bold text-emerald-600">✓ Verified — step 2 of 2, choose your new password.</p>
                  <Input label={t('new_password_min')} type="password" autoComplete="new-password" placeholder="••••••••" value={fp.password} onChange={e => setFp(f => ({ ...f, password: e.target.value }))} />
                  <Input label={t('confirm_new_password')} type="password" autoComplete="new-password" placeholder="••••••••" value={fpConfirm} onChange={e => setFpConfirm(e.target.value)} onKeyDown={e => e.key === 'Enter' && doReset()} />
                  <Btn className="w-full py-3.5 min-h-11" busy={fpBusy} disabled={fpBusy} onClick={doReset}>{t('reset_password')}</Btn>
                  <button onClick={() => { setErr(''); setFpPinStep(1) }} className="w-full min-h-11 flex items-center justify-center gap-1.5 text-sm font-bold text-slate-600 dark:text-slate-300"><ArrowLeft size={15} aria-hidden /> {t('back_word')}</button>
                </>
              ) : !fpSent ? (
                <>
                  <Input label={t('email_label')} type="email" inputMode="email" autoComplete="email" placeholder="you@email.com" value={fp.email} onChange={e => setFp(f => ({ ...f, email: e.target.value }))} />
                  <p className="text-sm text-slate-500 leading-relaxed">We'll send a <b>6-digit verification code</b> to this email address. Enter the code to prove it's you.</p>
                  <Btn className="w-full py-3.5 min-h-11" busy={fpBusy} disabled={!fp.email.trim() || fpBusy} title={!fp.email.trim() ? t('email_label') : undefined} onClick={sendFpCode}>{t('send_code')}</Btn>
                </>
              ) : !fpOtpVerified ? (
                <>
                  <div className="rounded-2xl bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200/70 dark:border-emerald-500/20 px-4 py-3.5 text-center">
                    <p className="text-xs font-bold text-emerald-700 dark:text-emerald-300 flex items-center justify-center gap-1.5 flex-wrap"><Mail size={14} aria-hidden /> {t('code_sent_a')} <b>{fp.email}</b>. {t('code_sent_b')}</p>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-1.5 leading-relaxed">{t('spam_pre')} <b>{t('spam_folder')}</b> {t('spam_post')}</p>
                  </div>
                  <PinBoxes label={t('enter_code_6')} length={6} showDigits value={fpOtp} onChange={setFpOtp} />
                  <Btn className="w-full py-3.5 min-h-11" busy={fpBusy} disabled={fpOtp.length !== 6 || fpBusy} title={fpOtp.length !== 6 ? t('enter_code_6') : undefined} onClick={verifyFpCode}>{t('verify_code')}</Btn>
                  <button onClick={sendFpCode} className="w-full min-h-11 text-center text-sm font-bold text-violet-600">{t('didnt_get_it')}</button>
                </>
              ) : (
                <>
                  <p className="text-center text-sm font-bold text-emerald-600">✓ Email verified — choose your new password.</p>
                  <Input label={t('new_password_min')} type="password" autoComplete="new-password" placeholder="••••••••" value={fp.password} onChange={e => setFp(f => ({ ...f, password: e.target.value }))} />
                  <Input label={t('confirm_new_password')} type="password" autoComplete="new-password" placeholder="••••••••" value={fpConfirm} onChange={e => setFpConfirm(e.target.value)} onKeyDown={e => e.key === 'Enter' && doResetOtp()} />
                  <Btn className="w-full py-3.5 min-h-11" busy={fpBusy} disabled={fpBusy} onClick={doResetOtp}>{t('reset_password')}</Btn>
                </>
              )}
              <button onClick={() => { setErr(''); setStep('auth'); setFpSent(false); setFpGrant(null); setFpOtpVerified(false); setFpPinStep(1); setFpConfirm('') }} className="w-full min-h-11 flex items-center justify-center gap-1.5 text-sm font-bold text-slate-600 dark:text-slate-300"><ArrowLeft size={15} aria-hidden /> {t('back_to_login')}</button>
            </div>
          ) : mode === 'login' ? (
            <div className="space-y-4">
              <Input label={t('email_or_username')} inputMode="email" autoComplete="username" autoCapitalize="none" placeholder="you@email.com" value={loginId} onChange={e => setLoginId(e.target.value)} />
              <Input label={t('password')} type="password" autoComplete="current-password" placeholder="••••••••" value={loginPw} onChange={e => setLoginPw(e.target.value)} onKeyDown={e => e.key === 'Enter' && doLogin()} />
              <Btn className="w-full py-3.5 min-h-11" busy={loginBusy} disabled={loginBusy} onClick={() => doLogin()}>{t('login')}</Btn>
              <button onClick={() => { setErr(''); setStep('forgot') }} className="w-full min-h-11 text-center text-sm font-bold text-violet-600">{t('forgot_password')}</button>
            </div>
          ) : regStep === 'otp' ? (
            <div className="space-y-4">
              <div className="rounded-2xl bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200/70 dark:border-emerald-500/20 px-4 py-3.5 text-center">
                <p className="text-xs font-bold text-emerald-700 dark:text-emerald-300 flex items-center justify-center gap-1.5 flex-wrap"><Mail size={14} aria-hidden /> {t('code_sent_a')} <b>{form.email.trim().toLowerCase()}</b>. {t('code_sent_b')}</p>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1.5 leading-relaxed">{t('spam_pre')} <b>{t('spam_folder')}</b> {t('spam_post')}</p>
              </div>
              <PinBoxes label={t('enter_code_6')} length={6} showDigits value={regOtp} onChange={setRegOtp} />
              <Btn className="w-full py-3.5 min-h-11" busy={regBusy} disabled={regOtp.length !== 6 || regBusy} title={regOtp.length !== 6 ? t('enter_code_6') : undefined} onClick={verifyRegAndRegister}>{t('verify_create')}</Btn>
              <button onClick={resendRegCode} className="w-full min-h-11 text-center text-sm font-bold text-violet-600">{t('didnt_get_it')}</button>
              <button onClick={() => { setRegStep('form'); setErr('') }} className="w-full min-h-11 flex items-center justify-center gap-1.5 text-sm font-bold text-slate-600 dark:text-slate-300"><ArrowLeft size={15} aria-hidden /> {t('use_different_email')}</button>
            </div>
          ) : (
            <div className="space-y-4">
              <Input label={t('full_name')} placeholder={t('your_name')} autoComplete="name" value={form.name} onChange={set('name')} />
              <Input label={t('username')} placeholder="username" autoComplete="username" autoCapitalize="none" value={form.username} onChange={set('username')} />
              <div aria-live="polite" className="min-h-[1.25rem] -mt-2">
              {unameState === 'ok' && <p className="flex items-center gap-1.5 text-xs font-semibold text-emerald-500 -mt-1"><CheckCircle2 size={14} /> {t('username_available')}</p>}
              {unameState === 'taken' && <p className="flex items-center gap-1.5 text-xs font-semibold text-rose-500 -mt-1"><XCircle size={14} /> {t('username_taken')}</p>}
              {unameState === 'invalid' && <p className="text-xs font-semibold text-rose-500 -mt-1">{t('username_rule')}</p>}
              {unameState === 'checking' && <p className="flex items-center gap-1.5 text-xs font-semibold text-slate-500 dark:text-slate-400 -mt-1"><Loader2 size={14} className="animate-spin" /> {t('checking_availability')}</p>}
              </div>
              <Input label={t('phone')} type="tel" inputMode="tel" autoComplete="tel" placeholder={t('phone_placeholder')} value={form.phone} onChange={set('phone')} />
              <Input label={t('email_label')} type="email" inputMode="email" autoComplete="email" placeholder="you@email.com" value={form.email} onChange={set('email')} />
              <Input label={t('password_min')} type="password" autoComplete="new-password" placeholder="••••••••" value={form.password} onChange={set('password')} />
              <PinBoxes label={t('pin_4digit')} value={form.pin} onChange={v => setForm(f => ({ ...f, pin: v }))} />
              <div className="rounded-2xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200/70 dark:border-amber-500/20 px-4 py-3">
                <p className="text-xs text-amber-800 dark:text-amber-200 leading-relaxed flex gap-1.5"><AlertTriangle size={15} aria-hidden className="shrink-0 mt-0.5" /><span><b>Remember this PIN forever.</b> Your transaction PIN can <b>never be changed</b> after registration — you will need it for every send, cash out and loan action. Pick one you will always remember, and never share it with anyone.</span></p>
              </div>
              {form.referralCode.trim() && (
                <div className="rounded-2xl bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200/70 dark:border-emerald-500/20 px-4 py-3">
                  <p className="text-xs text-emerald-800 dark:text-emerald-200 leading-relaxed flex gap-1.5"><Gift size={15} aria-hidden className="shrink-0 mt-0.5" /><span><b>Referral code applied!</b> You will get a <b>$5 bonus</b> automatically as soon as your KYC verification is complete.</span></p>
                </div>
              )}
              <Input label={t('referral_code_opt')} autoComplete="off" autoCapitalize="characters" placeholder="NWXXXXXXXX" value={form.referralCode} onChange={set('referralCode')} />
              {TURNSTILE_SITE_KEY && <div ref={tsRef} className="flex justify-center" />}
              <Btn className="w-full py-3.5 min-h-11" busy={regBusy} disabled={regBusy} onClick={startRegister}>{t('create_account')}</Btn>
              <p className="text-[11px] text-center text-slate-500 dark:text-slate-400 leading-relaxed">{t('join_pre')} <Link to="/terms" className="font-bold text-violet-600 dark:text-violet-400 underline underline-offset-2 inline-block py-2 -my-2 px-0.5">{t('join_terms_word')}</Link> {t('join_and')} <Link to="/privacy" className="font-bold text-violet-600 dark:text-violet-400 underline underline-offset-2 inline-block py-2 -my-2 px-0.5">{t('join_privacy_word')}</Link>{t('join_post')}</p>
            </div>
          )}
        </div>
        </div>
        <button onClick={() => navigate('/')} className="mt-2 w-full min-h-11 flex items-center justify-center gap-1.5 text-center text-sm font-semibold text-slate-600 dark:text-slate-300 hover:text-violet-600 transition"><ArrowLeft size={15} aria-hidden /> {t('back_to_home')}</button>
        <p className="mt-1 text-center text-[11px] font-semibold text-slate-500 dark:text-slate-400 flex items-center justify-center gap-1.5"><Lock size={12} aria-hidden /> {t('secured_signin')}</p>
      </div>
    </div>
  )
}
