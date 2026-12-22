import { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { ArrowUp, Award, Coins, Bell, Camera, Car, CheckCircle2, ChevronRight, Clock, CreditCard, Crown, Download, FileText, Fingerprint, Globe, Hash, HelpCircle, Hourglass, KeyRound, Landmark, Lock, LogOut, Mail, MessageCircle, Pencil, ScanFace, Send, ShieldCheck, Smartphone, Trash2, Upload, UserRound, Wallet, Loader2 } from 'lucide-react'
import { useApp } from '../lib/store'
import { promptInstall } from '../lib/install'
import { apiPost } from '../lib/api'
import { useMarket } from '../lib/market'
import { Avatar, Badge, Btn, Card, Input, Modal, ModalActions, ModalDesc, ModalRow, PinBoxes, Select, useConfirm } from '../components/ui'
import { CRYPTO_NETWORK_LABELS } from '../lib/localPayments'
import { fileToScaledDataUrl, fmtUSDT, RASTER_IMAGE_ACCEPT, usdtDecimals } from '../lib/utils'
import { LANGUAGES, fmtDateLocale, humanLabel, isNonLatinLang, middleEllipsis } from '../lib/i18n'
/** Stat-tile amount: no USDT suffix, fewer decimals when large, never truncated. */
const fmtStat = (usdt: number) => usdt.toLocaleString('en-US', { minimumFractionDigits: Math.abs(usdt) >= 10000 ? 0 : usdtDecimals(usdt), maximumFractionDigits: Math.abs(usdt) >= 10000 ? 0 : usdtDecimals(usdt) })
import { SuccessModal } from './Services'

// Support contact channels. WhatsApp/Telegram are not connected yet
// (owner's rule, 2026-12-21): tapping them shows a Currently Unavailable
// toast pointing to email instead of opening placeholder handles.
const SUPPORT_CHANNELS: { label: string; href: string | null; icon: typeof Mail; cls: string }[] = [
  { label: 'WhatsApp', href: null, icon: MessageCircle, cls: 'bg-emerald-500' },
  { label: 'Telegram', href: null, icon: Send, cls: 'bg-sky-500' },
  { label: 'Email', href: 'mailto:support@novawallet.pp.ua', icon: Mail, cls: 'bg-violet-600' },
]
export default function Profile() {
  const { user, db, walletOf, updateProfile, changePassword, requestEmailOtp, verifyEmailOtp, resetPasswordByGrant, resetPasswordByPin, addUserPayMethod, updateUserPayMethod, removeUserPayMethod, signOut, submitKyc, revokeSession, toast, emailPrefs, setTxEmails, startEmailChange, verifyCurrentEmail, requestNewEmailOtp, confirmEmailChange, requestUpgrade, devicePinSet, fingerprintSet, setDevicePin, clearDevicePin, setupFingerprint, clearFingerprint, t, lang, setLanguage, fmtMoney } = useApp()
  const wEarlyP = db.wallets.find(x => x.userId === user?.id)
  const { coins } = useMarket(wEarlyP && Object.entries(wEarlyP.holdings).some(([s, a]) => s !== 'USDT' && a > 0) ? 10_000 : 60_000)
  const navigate = useNavigate()
  const location = useLocation()
  const confirm = useConfirm()
  const [modal, setModal] = useState<string | null>(null); const [okModal, setOkModal] = useState<{ title: string; rows: [string, string][] } | null>(null)

  useEffect(() => {
    if ((location.state as any)?.openLevels) { setModal('levels'); navigate(location.pathname, { replace: true, state: null }) }
    else if ((location.state as any)?.openSupport) { navigate('/support', { replace: true }) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // "Installed" only when this window IS the installed app (standalone
  // display mode). The appinstalled event firing in a browser tab does
  // not make this tab the installed app.
  const appInstalled = window.matchMedia?.('(display-mode: standalone)').matches || (navigator as any).standalone === true
  const doInstall = async () => {
    if (appInstalled) return toast({ kind: 'success', title: 'NovaWallet is already installed on this device.' })
    const r = await promptInstall()
    if (r === 'unavailable') toast({ kind: 'info', title: t('install_unavailable') })
  }
  const [edit, setEdit] = useState({ name: user?.name ?? '', phone: user?.phone ?? '' })
  const [editPhoto, setEditPhoto] = useState<string | undefined>(user?.photo)
  const [pw, setPw] = useState({ old: '', next: '', confirm: '' })
  const [fp, setFp] = useState({ email: user?.email ?? '', pin: '', next: '', confirm: '' })
  const [fpMethod, setFpMethod] = useState<'email' | 'pin'>('email')
  const [fpOtp, setFpOtp] = useState('')
  const [fpOtpVerified, setFpOtpVerified] = useState(false)
  const [fpGrant, setFpGrant] = useState<string | null>(null)
  const [fpBusy, setFpBusy] = useState(false)
  const [fpSent, setFpSent] = useState(false)
  const fpWaitToast = (secs: number) => { const m = Math.floor(secs / 60), ss = String(secs % 60).padStart(2, '0'); toast({ kind: 'info', title: 'Please wait', body: `A code was already sent to ${fp.email}. It stays valid for ${m}:${ss} more — enter it below, or wait for it to expire to request a new one.` }) }
  const sendFpCodeP = async () => {
    if (fpBusy) return
    setFpBusy(true)
    try {
      // Server-emailed code only (newest code wins). An unreachable API
      // or unavailable email delivery is an honest error — a code is
      // never generated or shown on this device.
      const r = await requestEmailOtp(fp.email)
      if (r.error) { toast({ kind: 'error', title: r.error }); return }
      if (r.waitSeconds > 0) fpWaitToast(r.waitSeconds)
      else toast({ kind: 'success', title: 'Verification code sent', body: 'Check your inbox for a 6-digit code.' })
      setFpSent(true); setFpOtp(''); setFpOtpVerified(false)
    } finally { setFpBusy(false) }
  }
  const verifyFpCodeP = async () => {
    if (fpBusy) return
    setFpBusy(true)
    try {
      const r = await verifyEmailOtp(fp.email, fpOtp)
      if (r.error) { toast({ kind: 'error', title: r.error }); return }
      setFpGrant(r.grant); setFpOtpVerified(true); toast({ kind: 'success', title: 'Email verified ✓', body: 'Now choose your new password.' })
    } finally { setFpBusy(false) }
  }
  const doResetOtpP = async () => {
    if (fpBusy) return
    setFpBusy(true)
    try {
      const e = await resetPasswordByGrant(fp.email, fpGrant || '', fp.next)
      if (e) { toast({ kind: 'error', title: e }); return }
    } finally { setFpBusy(false) }
    setModal(null); setFp({ email: user?.email ?? fp.email, pin: '', next: '', confirm: '' }); setFpOtp(''); setFpOtpVerified(false); setFpSent(false); setFpGrant(null)
    toast({ kind: 'success', title: 'Password reset complete', body: 'Use your new password the next time you log in or unlock.' })
  }
  const doResetPinP = async () => {
    if (fpBusy) return
    setFpBusy(true)
    try {
      const e = await resetPasswordByPin(fp.email, fp.pin, fp.next)
      if (e) { toast({ kind: 'error', title: e }); return }
    } finally { setFpBusy(false) }
    setModal(null); setFp({ email: user?.email ?? fp.email, pin: '', next: '', confirm: '' })
    toast({ kind: 'success', title: 'Password reset complete', body: 'Use your new password the next time you log in or unlock.' })
  }
  const [pmForm, setPmForm] = useState<{ show: boolean; id: string | null; type: 'bank' | 'crypto'; label: string; detail: string; network: string }>({ show: false, id: null, type: 'bank', label: '', detail: '', network: CRYPTO_NETWORK_LABELS[3] })
  const pmFormReset = { show: false, id: null, type: 'bank' as const, label: '', detail: '', network: CRYPTO_NETWORK_LABELS[3] }
  const openPmEdit = (m: { id: string; type: 'bank' | 'crypto'; label: string; detail: string }) => {
    if (m.type === 'crypto') {
      const sep = m.detail.indexOf(' · ')
      const net = sep > 0 ? m.detail.slice(0, sep) : ''
      if (CRYPTO_NETWORK_LABELS.includes(net)) { setPmForm({ show: true, id: m.id, type: 'crypto', label: m.label, detail: m.detail.slice(sep + 3), network: net }); return }
    }
    setPmForm({ show: true, id: m.id, type: m.type, label: m.label, detail: m.detail, network: CRYPTO_NETWORK_LABELS[3] })
  }
  const [pinEdit, setPinEdit] = useState(false); const [pinVal, setPinVal] = useState(''); const [pinValConfirm, setPinValConfirm] = useState('')
  // Market/promo have no server preference yet — persist them on this
  // device so the toggles survive a reload instead of silently resetting.
  // Transaction alerts use the real server pref (emailPrefs/setTxEmails),
  // the same one as the Transaction emails toggle in the Email modal.
  const [notifPrefs, setNotifPrefs] = useState<{ market: boolean; promo: boolean }>(() => {
    try { const raw = localStorage.getItem('nova.notifPrefs'); if (raw) { const p = JSON.parse(raw); return { market: p.market !== false, promo: !!p.promo } } } catch { /* storage unavailable */ }
    return { market: true, promo: false }
  })
  const setNotifPref = (k: 'market' | 'promo', v: boolean) => setNotifPrefs(p => {
    const next = { ...p, [k]: v }
    try { localStorage.setItem('nova.notifPrefs', JSON.stringify(next)) } catch { /* storage unavailable */ }
    return next
  })
  const [pushOn, setPushOn] = useState(false); const [pushBusy, setPushBusy] = useState(false)
  useEffect(() => { try { navigator.serviceWorker?.ready.then(reg => reg.pushManager.getSubscription()).then(sub => setPushOn(!!sub)).catch(() => {}) } catch { /* push unsupported */ } }, [])
  const togglePush = async (on: boolean) => {
    setPushBusy(true)
    try {
      const reg = await navigator.serviceWorker.ready
      if (on) {
        const key = db.settings.vapidPublic
        if (!key) { toast({ kind: 'error', title: 'Push is not configured yet' }); return }
        const perm = await Notification.requestPermission()
        if (perm !== 'granted') { toast({ kind: 'error', title: 'Notification permission was not granted' }); return }
        const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)) as BufferSource })
        const r = await apiPost('/v1/push/subscribe', sub.toJSON())
        if (r?.ok === false) throw new Error('subscribe failed')
        setPushOn(true); toast({ kind: 'success', title: 'Push notifications on', body: 'This device will now get alerts even when the app is closed.' })
      } else {
        const sub = await reg.pushManager.getSubscription()
        if (sub) { await apiPost('/v1/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {}); await sub.unsubscribe() }
        setPushOn(false); toast({ kind: 'success', title: 'Push notifications off' })
      }
    } catch { toast({ kind: 'error', title: 'Could not change push notifications on this device' }) }
    finally { setPushBusy(false) }
  }
  const [kycStep, setKycStep] = useState(1)
  const [kycDocType, setKycDocType] = useState('nid')
  const [kycDocNumber, setKycDocNumber] = useState('')
  const [kycDocPhoto, setKycDocPhoto] = useState('')
  const [kycFacePhoto, setKycFacePhoto] = useState('')
  const [camOn, setCamOn] = useState(false)
  const [camErr, setCamErr] = useState(false)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const stopCam = () => { streamRef.current?.getTracks().forEach(tr => tr.stop()); streamRef.current = null; setCamOn(false) }
  const startCam = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' } })
      streamRef.current = stream; setCamOn(true); setCamErr(false)
      setTimeout(() => { if (videoRef.current) videoRef.current.srcObject = stream }, 60)
    } catch { setCamErr(true) }
  }
  const captureFace = () => {
    const v = videoRef.current; if (!v) return
    const canvas = document.createElement('canvas')
    const scale = Math.min(1, 360 / v.videoWidth)
    canvas.width = Math.round(v.videoWidth * scale); canvas.height = Math.round(v.videoHeight * scale)
    const ctx = canvas.getContext('2d')!; ctx.translate(canvas.width, 0); ctx.scale(-1, 1); ctx.drawImage(v, 0, 0, canvas.width, canvas.height)
    setKycFacePhoto(canvas.toDataURL('image/jpeg', 0.75)); stopCam()
  }
  useEffect(() => {
    // Re-seed the edit form from the CURRENT user every time the modal
    // opens — it was seeded once at mount, so a photo added later (or a
    // name changed elsewhere) was stale, and a name-only save sent
    // photo:null and wiped the avatar.
    if (modal === 'edit') { setEdit({ name: user?.name ?? '', phone: user?.phone ?? '' }); setEditPhoto(user?.photo) }
    if (modal === 'kyc') { setKycStep(1); setKycDocType(user?.kycDocType ?? 'nid'); setKycDocNumber(user?.kycDocNumber ?? ''); setKycDocPhoto(user?.kycDocPhoto ?? ''); setKycFacePhoto(user?.kycFacePhoto ?? ''); setCamErr(false) }
    if (modal !== 'kyc') stopCam()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modal])
  const [profileBusy, setProfileBusy] = useState(false); const [pwBusy, setPwBusy] = useState(false); const [kycBusy, setKycBusy] = useState(false); const [upgradeBusy, setUpgradeBusy] = useState(false); const [secBusy, setSecBusy] = useState('')
  if (!user) return null
  const w = walletOf(user.id)
  // Same math as the Home balance card: USDT counts as Available (pegged $1),
  // In crypto = the other coins at live prices. (Previously Profile showed
  // available + locked only, so its figure never matched Home.)
  const priceOfP = (sym: string) => coins.find(c => c.symbol === sym)?.priceUsd ?? 0
  const usdtBdtP = (w.holdings.USDT ?? 0) * db.settings.bdtPerUsd
  const cryptoBdtP = Object.entries(w.holdings).filter(([sym]) => sym !== 'USDT').reduce((sum, [sym, amt]) => sum + amt * priceOfP(sym) * db.settings.bdtPerUsd, 0)
  const totalBdtP = w.available + w.locked + usdtBdtP + cryptoBdtP
  const rows: [string, string, any][] = [
    ['p_edit', 'edit', <UserRound size={18} />], ['p_password', 'pw', <KeyRound size={18} />],
    ['p_login_options', 'login', <Fingerprint size={18} />], ['p_kyc', 'kyc', <ShieldCheck size={18} />], ['p_methods', 'methods', <CreditCard size={18} />],
    ['p_notif', 'notif', <Bell size={18} />], ['p_language', 'lang', <Globe size={18} />],
    ['p_sessions', 'sessions', <Smartphone size={18} />], ['p_email', 'email', <Mail size={18} />], ['p_terms', 'terms', <FileText size={18} />],
  ]
  const [ecStep, setEcStep] = useState<'current' | 'new' | 'newcode'>('current'); const [ecSent, setEcSent] = useState(false); const [ecEmail, setEcEmail] = useState(''); const [ecCode, setEcCode] = useState(''); const [ecBusy, setEcBusy] = useState(false)
  const ecWaitToast = (addr: string, secs: number) => { const m = Math.floor(secs / 60), ss = String(secs % 60).padStart(2, '0'); toast({ kind: 'info', title: 'Please wait', body: `A code was already sent to ${addr}. It stays valid for ${m}:${ss} more — enter it below.` }) }
  const sendEcCurrent = async () => {
    if (ecBusy) return
    setEcBusy(true)
    try {
      const r = await startEmailChange()
      if (r.error) { toast({ kind: 'error', title: r.error }); return }
      if (r.waitSeconds > 0) ecWaitToast(user.email, r.waitSeconds)
      else toast({ kind: 'success', title: 'Code sent', body: 'Enter the 6-digit code sent to your current email.' })
      setEcCode(''); setEcSent(true)
    } finally { setEcBusy(false) }
  }
  const verifyEcCurrent = async () => {
    if (ecBusy) return
    setEcBusy(true)
    try {
      const e = await verifyCurrentEmail(ecCode)
      if (e) { toast({ kind: 'error', title: e }); return }
      setEcStep('new'); setEcCode(''); setEcSent(false)
      toast({ kind: 'success', title: 'Current email verified ✓', body: 'Now enter your new email address.' })
    } finally { setEcBusy(false) }
  }
  const sendEcNew = async () => {
    if (ecBusy) return
    setEcBusy(true)
    try {
      const r = await requestNewEmailOtp(ecEmail)
      if (r.error === 'stage_expired') { toast({ kind: 'error', title: 'Verification expired — please verify your current email again.' }); setEcStep('current'); setEcSent(false); return }
      if (r.error) { toast({ kind: 'error', title: r.error }); return }
      if (r.waitSeconds > 0) ecWaitToast(ecEmail.trim().toLowerCase(), r.waitSeconds)
      else toast({ kind: 'success', title: 'Code sent', body: 'Enter the 6-digit code sent to your new email address.' })
      setEcCode(''); setEcStep('newcode')
    } finally { setEcBusy(false) }
  }
  const confirmEc = async () => {
    if (ecBusy) return
    setEcBusy(true)
    try {
      const e = await confirmEmailChange(ecCode)
      if (e) { toast({ kind: 'error', title: e }); return }
      toast({ kind: 'success', title: 'Email changed', body: 'Your account email is now ' + ecEmail.trim().toLowerCase() + '.' })
      setModal(null); setEcStep('current'); setEcSent(false); setEcEmail(''); setEcCode('')
    } finally { setEcBusy(false) }
  }
  return (
    <div className="anim-fade-up">
      <Card className="p-6 text-center mb-4">
        <div className="flex justify-center"><Avatar name={user.name} size={84} photo={user.photo} /></div>
        <h1 className="text-xl font-extrabold mt-3">{user.name}</h1>
        <p className="text-sm text-slate-500">@{user.username} · {user.email}</p>
        <p className="text-sm text-slate-500">{user.phone} · ID {user.id}</p>
        <div className="flex gap-2 justify-center items-center flex-wrap mt-3">
          <Badge tone={user.kyc === 'verified' ? 'green' : user.kyc === 'pending' ? 'amber' : 'slate'}>{user.kyc === 'verified' ? <><CheckCircle2 size={12} aria-hidden /> {t('verified')}</> : user.kyc === 'pending' ? <><Hourglass size={12} aria-hidden /> {t('pending_word')}</> : t('non_kyc')}</Badge>
          <Badge tone={user.status === 'active' ? 'green' : 'red'}>{humanLabel(t, 'st', user.status)}</Badge>
          <Badge tone="violet"><span className="tabular-nums whitespace-nowrap">{fmtMoney(totalBdtP)}</span> {t('wallet')}</Badge>
        </div>
        <div className="grid grid-cols-3 gap-2 sm:gap-2.5 mt-4 text-left">
          {[[t('available'), w.available + usdtBdtP], [t('locked'), w.locked], [t('in_crypto'), cryptoBdtP]].map(([l, v]) => (
            <div key={l as string} className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 px-2.5 sm:px-3 py-2.5 min-w-0">
              <p className="text-[10px] sm:text-[11px] leading-tight break-words font-semibold text-slate-500 dark:text-slate-400">{l}</p>
              <p className="font-extrabold tabular-nums whitespace-nowrap text-[clamp(12px,3.8vw,14px)]" title={fmtUSDT((v as number) / db.settings.bdtPerUsd)}>{fmtStat((v as number) / db.settings.bdtPerUsd)}</p>
            </div>
          ))}
        </div>
      </Card>

      {/* Account levels */}
      <Card className="p-5 mb-4">
        <div className="flex items-center gap-3 flex-wrap">
          <div className={`w-12 h-12 rounded-2xl bg-gradient-to-br ${db.levels.find(l => l.level === user.level)?.gradient ?? 'from-violet-600 to-indigo-700'} text-white flex flex-col items-center justify-center leading-none`}>
            <span className={`text-[9px] font-bold ${isNonLatinLang(lang) ? '' : 'uppercase'}`}>{t('level')}</span><span className="text-xl font-extrabold">{user.level}</span>
          </div>
          <div className="flex-1 min-w-[140px]">
            <p className="font-extrabold">{t('level')} {user.level}</p>
            <p className="text-xs text-slate-500">{db.levels.find(l => l.level === user.level)?.tagline} · {t('daily_limit')} <span className="tabular-nums">{fmtUSDT((db.levels.find(l => l.level === user.level)?.dailyLimit ?? 0) / db.settings.bdtPerUsd)}</span> · {t('loan_up_to')} <span className="tabular-nums">{fmtUSDT((db.levels.find(l => l.level === user.level)?.loanLimit ?? 0) / db.settings.bdtPerUsd)}</span></p>
          </div>
          {user.level < 4
            ? <Btn className="min-h-11 shrink-0" onClick={() => setModal('levels')}>{t('upgrade')} <ArrowUp size={15} aria-hidden /></Btn>
            : <Badge tone="violet"><Crown size={12} aria-hidden /> {t('max_level')}</Badge>}
        </div>
        {db.levelRequests.filter(r => r.userId === user.id && r.status === 'pending').map(r => (
          <p key={r.id} className="mt-3 text-sm font-semibold text-amber-700 dark:text-amber-400 flex items-center gap-1.5"><Hourglass size={15} aria-hidden /> {t('upgrade')}: {t('level')} {r.toLevel} — {t('pending_admin_review')}</p>
        ))}
      </Card>

      <Card className="p-2 lg:grid lg:grid-cols-2 lg:gap-x-2">
        {rows.map(([key, id, icon]) => (
          <button key={id} onClick={() => setModal(id)} className="w-full flex items-center gap-3 p-3.5 font-semibold text-[15px] hover:bg-slate-50 dark:hover:bg-slate-800/60 rounded-2xl text-left">
            <span className="text-violet-600 shrink-0">{icon}</span> <span className="flex-1 min-w-0">{t(key)}</span>
            {id === 'login' && <Badge tone={(devicePinSet || fingerprintSet) ? 'green' : 'slate'}>{(devicePinSet || fingerprintSet) ? t('on') : t('off')}</Badge>}
            {id === 'kyc' && <Badge tone={user.kyc === 'verified' ? 'green' : user.kyc === 'pending' ? 'amber' : 'slate'}>{user.kyc === 'verified' ? t('verified') : user.kyc === 'pending' ? t('pending_word') : t('non_kyc')}</Badge>}
            {id === 'lang' && <span className="text-sm font-semibold text-slate-500 dark:text-slate-400">{LANGUAGES.find(l => l.code === lang)?.native ?? 'English'}</span>}
            <ChevronRight size={17} className="ml-auto text-slate-500 dark:text-slate-400 shrink-0" />
          </button>
        ))}
      </Card>

      <Card className="p-2 mt-4">
        <button onClick={() => navigate('/level')} className="w-full flex items-center gap-3 p-3.5 font-semibold text-[15px] hover:bg-slate-50 dark:hover:bg-slate-800/60 rounded-2xl text-left">
          <span className="text-violet-600"><Award size={18} /></span> {t('my_level_referrals')}
          <span className="ml-auto text-sm font-bold text-violet-600 whitespace-nowrap">{t('level')} {user.level}{user.referralCount != null ? ` · ${user.referralCount} ${t('referrals_word')}` : ''}</span>
        </button>
      </Card>

      <Card className="p-2 mt-4">
        <button onClick={() => navigate('/install')} className="w-full flex items-center gap-3 p-3.5 font-semibold text-[15px] hover:bg-slate-50 dark:hover:bg-slate-800/60 rounded-2xl text-left">
          <span className="text-violet-600"><Download size={18} /></span> {t('act_install')}
          <span className="ml-auto text-sm font-bold text-violet-600">{appInstalled ? t('installed_word') : user?.appBonusAt ? t('act_install') : '$2 bonus'}</span>
        </button>
      </Card>

      <Card className="p-5 mt-4">
        <div className="flex items-center gap-3">
          <span className="w-11 h-11 rounded-2xl bg-gradient-to-br from-violet-600 to-cyan-500 text-white flex items-center justify-center shrink-0"><HelpCircle size={20} /></span>
          <div className="flex-1 min-w-0">
            <p className="font-extrabold">{t('p_support')}</p>
            <p className="text-xs text-slate-500 mt-0.5">{t('help_card_desc')}</p>
            <p className="text-xs font-bold text-violet-600 mt-1">support@novawallet.pp.ua</p>
          </div>
        </div>
        <Btn className="w-full mt-4 py-3.5" onClick={() => navigate('/support')}>{t('help_create_ticket')}</Btn>
        <div className="grid grid-cols-3 gap-2 mt-3">
          {SUPPORT_CHANNELS.map(c => c.href ? (
            <a key={c.label} href={c.href} target="_blank" rel="noreferrer" className="flex flex-col items-center gap-1.5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 py-3 min-h-11 font-bold text-xs text-slate-600 dark:text-slate-300">
              <span className={`w-9 h-9 rounded-full ${c.cls} text-white flex items-center justify-center`}><c.icon size={17} /></span>{c.label}
            </a>
          ) : (
            <button key={c.label} onClick={() => toast({ kind: 'error', title: t('currently_unavailable'), body: c.label + ' ' + t('support_unavailable_a') + ' support@novawallet.pp.ua' })} className="relative flex flex-col items-center gap-1.5 rounded-2xl bg-slate-50 dark:bg-slate-800/60 py-3 min-h-11 font-bold text-xs text-slate-600 dark:text-slate-300">
              <span className={`w-9 h-9 rounded-full ${c.cls} text-white flex items-center justify-center opacity-60 grayscale`}><c.icon size={17} /></span>{c.label}
              <span className="absolute top-1.5 right-1.5 rounded-full bg-amber-400 text-amber-950 px-1.5 py-px text-[9px] font-extrabold shadow">{t('soon')}</span>
            </button>
          ))}
        </div>
        {db.tickets.filter(x => x.userId === user.id && x.status !== 'resolved').length > 0 && <p className="text-center text-xs font-semibold text-amber-700 dark:text-amber-400 mt-2.5 flex items-center justify-center gap-1.5"><Clock size={13} aria-hidden /> {db.tickets.filter(x => x.userId === user.id && x.status !== 'resolved').length} {t('open_tickets')}</p>}
      </Card>

      {user.role === 'admin' && <Btn className="w-full mt-4" onClick={() => navigate('/admin')}>{t('open_admin')}</Btn>}
      <button onClick={() => confirm.confirm({ title: t('sign_out_title'), body: t('sign_out_body'), confirmLabel: t('sign_out'), danger: true, variant: 'danger', onConfirm: () => { signOut() } })}
        className="w-full mt-4 rounded-3xl bg-rose-50 dark:bg-rose-500/10 text-rose-600 font-bold py-4 flex items-center justify-center gap-2"><LogOut size={18} /> {t('sign_out')}</button>
      {confirm.el}

      <SuccessModal open={!!okModal} onClose={() => setOkModal(null)} title={okModal?.title ?? ''} rows={okModal?.rows ?? []} />
      <Modal open={modal === 'levels'} onClose={() => setModal(null)} title={t('account_levels')}>
        <ModalDesc>{t('levels_desc')}</ModalDesc>
        <div className="space-y-2.5">
          {db.levels.map(l => {
            const isCurrent = l.level === user.level
            const isNext = l.level === user.level + 1
            const pending = db.levelRequests.some(r => r.userId === user.id && r.status === 'pending')
            const myDep = db.deposits.filter(d => d.userId === user.id && d.status === 'approved').reduce((s2, d) => s2 + d.amount, 0)
            const depShort = isNext && (l.depositRequired ?? 0) > myDep
            return (
              <div key={l.level} className={`rounded-2xl border-2 px-4 py-3.5 ${isCurrent ? 'border-violet-500 bg-violet-50 dark:bg-violet-500/10' : 'border-slate-200/80 dark:border-slate-700/70 bg-slate-50/60 dark:bg-slate-800/50'}`}>
                <div className="flex items-center gap-3">
                  <span className={`w-10 h-10 rounded-xl bg-gradient-to-br ${l.gradient} text-white flex items-center justify-center font-extrabold`}>{l.level}</span>
                  <div className="flex-1"><p className="font-extrabold">{t('level')} {l.level} {isCurrent && <Badge tone="violet">{t('current')}</Badge>}</p><p className="text-xs text-slate-500">{l.tagline}</p></div>
                </div>
                <div className="grid grid-cols-2 gap-1.5 text-xs mt-3 text-slate-600 dark:text-slate-300">
                  <span>{t('daily_limit')}: <b className="tabular-nums">{fmtUSDT(l.dailyLimit / db.settings.bdtPerUsd)}</b></span><span>{t('monthly_word')}: <b className="tabular-nums">{fmtUSDT(l.monthlyLimit / db.settings.bdtPerUsd)}</b></span>
                  <span>{t('loan_limit')}: <b className="tabular-nums">{fmtUSDT(l.loanLimit / db.settings.bdtPerUsd)}</b></span><span>{t('fee_discount')}: <b>{l.feeDiscountPct}%</b></span>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-2">{t('requirement_word')}: {l.requirement}</p>
                {isNext && (l.depositRequired ?? 0) > 0 && (
                  <div className="mt-3 rounded-2xl bg-slate-100/80 dark:bg-slate-800/70 p-3.5">
                    <div className="flex justify-between gap-2 text-xs font-bold"><span className="flex items-center gap-1.5"><Wallet size={14} aria-hidden className="text-violet-600" /> {t('deposit_requirement')}</span><span className="tabular-nums whitespace-nowrap">{fmtUSDT(myDep / db.settings.bdtPerUsd)} / {fmtUSDT(l.depositRequired / db.settings.bdtPerUsd)}</span></div>
                    <div className="h-2 rounded-full bg-slate-200 dark:bg-slate-700 mt-2 overflow-hidden"><div className="h-full rounded-full bg-gradient-to-r from-violet-600 to-cyan-500 transition-all" style={{ width: Math.min(100, Math.round(myDep / l.depositRequired * 100)) + '%' }} /></div>
                    <p className="text-[11px] text-slate-500 mt-1.5">{depShort ? `${t('deposit_more_a')} ${fmtUSDT((l.depositRequired - myDep) / db.settings.bdtPerUsd)} ${t('deposit_more_b')}` : t('requirement_met')}</p>
                  </div>
                )}
                {isNext && l.level === 2 && (
                  <div className="mt-3 rounded-2xl bg-violet-50 dark:bg-violet-500/10 p-3.5">
                    <p className="text-xs font-semibold text-violet-700 dark:text-violet-300 flex gap-1.5"><Lock size={14} aria-hidden className="shrink-0 mt-0.5" /><span>{t('level2_auto_note')}</span></p>
                    <Btn variant="outline" className="w-full mt-2.5 min-h-11" onClick={() => { setModal(null); navigate('/level') }}>{t('track_progress')}</Btn>
                  </div>
                )}
                {isNext && l.level !== 2 && <Btn className="w-full mt-3 min-h-11" busy={upgradeBusy} disabled={pending || depShort || upgradeBusy} title={pending ? t('request_pending') : depShort ? t('deposit_required_first') : undefined} onClick={async () => { if (upgradeBusy) return; setUpgradeBusy(true); try { const e = await requestUpgrade(l.level); if (e) toast({ kind: 'error', title: e }); else { setModal(null); setOkModal({ title: 'Upgrade requested', rows: [['Target', t('level') + ' ' + l.level], ['Status', t('pending_word')], ['Note', t('pending_admin_review')]] }) } } finally { setUpgradeBusy(false) } }}>{pending ? t('request_pending') : depShort ? t('deposit_required_first') : t('request_upgrade_to') + ' ' + l.level}</Btn>}
              </div>
            )
          })}
        </div>
      </Modal>
      <Modal open={modal === 'edit'} onClose={() => setModal(null)} title={t('p_edit')}>
        <ModalDesc>{t('edit_profile_desc')}</ModalDesc>
        <div className="space-y-4">
          <div className="flex flex-col items-center gap-2.5">
            <Avatar name={edit.name || user.name} size={84} photo={editPhoto} />
            <div className="flex gap-2">
              <label className="px-3.5 min-h-11 rounded-xl border-2 border-slate-200 dark:border-slate-700 text-xs font-bold cursor-pointer inline-flex items-center gap-1.5"><Upload size={13} /> {editPhoto ? t('change_photo') : t('add_photo')}<input type="file" accept={RASTER_IMAGE_ACCEPT} className="hidden" onChange={async e => { const f = e.target.files?.[0]; e.target.value = ''; if (!f) return; try { setEditPhoto(await fileToScaledDataUrl(f, 256)) } catch (err: any) { toast({ kind: 'error', title: err?.message || 'Could not read that image' }) } }} /></label>
              {editPhoto && <button onClick={() => setEditPhoto(undefined)} className="px-3.5 min-h-11 rounded-xl text-xs font-bold text-rose-600 dark:text-rose-400">{t('remove_word')}</button>}
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 text-center">{t('photo_note')}</p>
          </div>
          <Input label={t('full_name')} autoComplete="name" value={edit.name} onChange={e => setEdit(s => ({ ...s, name: e.target.value }))} />
          <Input label={t('phone')} type="tel" inputMode="tel" autoComplete="tel" value={edit.phone} onChange={e => setEdit(s => ({ ...s, phone: e.target.value }))} />
          <Input label={t('email_label')} type="email" autoComplete="email" value={user.email} disabled title={t('email_label')} />
        </div>
        <ModalActions><Btn className="w-full py-3.5 min-h-11" busy={profileBusy} disabled={profileBusy} onClick={async () => { if (profileBusy) return; setProfileBusy(true); try { const e = await updateProfile({ ...edit, photo: editPhoto ?? null }); if (e) return toast({ kind: 'error', title: t('profile_save_failed'), body: e }); setModal(null); toast({ kind: 'success', title: t('profile_updated') }) } finally { setProfileBusy(false) } }}>{t('save_changes')}</Btn></ModalActions>
      </Modal>
      <Modal open={modal === 'pw'} onClose={() => setModal(null)} title={t('p_password')}>
        <div className="flex flex-col items-center text-center mb-5">
          <span className="w-14 h-14 rounded-3xl bg-gradient-to-br from-violet-600 to-cyan-500 text-white flex items-center justify-center shadow-lg shadow-violet-600/25 mb-3"><KeyRound size={24} /></span>
          <ModalDesc>Choose a strong new password. You'll use it with your email to log in — and it always works as your unlock fallback.</ModalDesc>
        </div>
        <div className="space-y-4">
          <Input label={t('current_password')} type="password" autoComplete="current-password" value={pw.old} onChange={e => setPw(s => ({ ...s, old: e.target.value }))} />
          <div>
            <Input label={t('new_password_min')} type="password" autoComplete="new-password" value={pw.next} onChange={e => setPw(s => ({ ...s, next: e.target.value }))} />
            {pw.next && <div className="mt-2.5"><div className="h-2 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden"><div className={`h-full rounded-full transition-all ${pw.next.length >= 10 ? 'bg-emerald-500 w-full' : pw.next.length >= 6 ? 'bg-amber-500 w-2/3' : 'bg-rose-500 w-1/3'}`} /></div><p className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 mt-1.5">{pw.next.length >= 10 ? t('pw_strong') : pw.next.length >= 6 ? t('pw_okay') : t('pw_short')}</p></div>}
          </div>
          <div>
            <Input label={t('confirm_new_password')} type="password" autoComplete="new-password" value={pw.confirm} onChange={e => setPw(s => ({ ...s, confirm: e.target.value }))} />
            {pw.confirm && (pw.confirm === pw.next
              ? <p className="text-[11px] font-bold text-emerald-600 dark:text-emerald-400 mt-1.5 flex items-center gap-1"><CheckCircle2 size={13} aria-hidden /> {t('pw_match')}</p>
              : <p className="text-[11px] font-bold text-rose-600 dark:text-rose-400 mt-1.5">{t('pw_no_match')}</p>)}
          </div>
          <Btn className="w-full py-3.5 min-h-11" busy={pwBusy} disabled={!pw.old || pw.next.length < 6 || pw.confirm !== pw.next || pwBusy} title={!pw.old ? t('current_password') : pw.next.length < 6 ? t('pw_short') : pw.confirm !== pw.next ? t('pw_no_match') : undefined} onClick={async () => { if (pwBusy) return; setPwBusy(true); try { const e = await changePassword(pw.old, pw.next); if (e) toast({ kind: 'error', title: e }); else { setModal(null); setPw({ old: '', next: '', confirm: '' }); toast({ kind: 'success', title: 'Password changed' }) } } finally { setPwBusy(false) } }}>{t('p_password')}</Btn>
          <button onClick={() => setModal('forgot')} className="w-full min-h-11 text-center text-sm font-bold text-violet-600">{t('forgot_current_pw')}</button>
        </div>
      </Modal>
      <Modal open={modal === 'forgot'} onClose={() => setModal(null)} title={t('forgot_password')}>
        <div className="flex flex-col items-center text-center mb-4">
          <span className="w-14 h-14 rounded-3xl bg-gradient-to-br from-violet-600 to-cyan-500 text-white flex items-center justify-center shadow-lg shadow-violet-600/25 mb-3"><HelpCircle size={24} /></span>
          <ModalDesc>Choose how you'd like to verify it's you — then set a new password. It works right away, for login and for unlocking.</ModalDesc>
        </div>
        <div className="grid grid-cols-2 gap-1 p-1 rounded-2xl bg-slate-100 dark:bg-slate-800 mb-5">
          {([['email', t('with_email')], ['pin', t('with_pin')]] as const).map(([m, l]) => (
            <button key={m} aria-pressed={fpMethod === m} onClick={() => setFpMethod(m)} className={`min-h-11 rounded-xl text-sm font-bold transition ${fpMethod === m ? 'bg-white dark:bg-slate-900 shadow text-violet-600' : 'text-slate-600 dark:text-slate-300'}`}>{l}</button>
          ))}
        </div>
        {fpMethod === 'pin' ? (
          <div className="space-y-5">
            <Input label={t('email_label')} type="email" inputMode="email" autoComplete="email" placeholder="you@email.com" value={fp.email} onChange={e => setFp(s => ({ ...s, email: e.target.value }))} />
            <PinBoxes label="Transaction PIN — verify it's you" value={fp.pin} onChange={v => setFp(s => ({ ...s, pin: v }))} />
            <div>
              <Input label={t('new_password_min')} type="password" autoComplete="new-password" placeholder="••••••••" value={fp.next} onChange={e => setFp(s => ({ ...s, next: e.target.value }))} />
              {fp.next && <div className="mt-2.5"><div className="h-2 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden"><div className={`h-full rounded-full transition-all ${fp.next.length >= 10 ? 'bg-emerald-500 w-full' : fp.next.length >= 6 ? 'bg-amber-500 w-2/3' : 'bg-rose-500 w-1/3'}`} /></div><p className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 mt-1.5">{fp.next.length >= 10 ? t('pw_strong') : fp.next.length >= 6 ? t('pw_okay') : t('pw_short')}</p></div>}
            </div>
            <Input label={t('confirm_new_password')} type="password" autoComplete="new-password" placeholder="••••••••" value={fp.confirm} onChange={e => setFp(s => ({ ...s, confirm: e.target.value }))} />
            {fp.confirm && fp.next && fp.confirm !== fp.next && <p className="text-center text-sm font-bold text-rose-500">The passwords don't match yet.</p>}
            {fp.confirm && fp.confirm === fp.next && fp.next.length >= 6 && <p className="text-center text-sm font-bold text-emerald-600">✓ Passwords match — you're ready to reset.</p>}
            <div className="rounded-2xl bg-violet-50 dark:bg-violet-500/10 px-4 py-3 flex gap-2.5">
              <ShieldCheck size={17} className="text-violet-600 shrink-0 mt-0.5" />
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">For your safety, 5 wrong PIN attempts lock password reset for 5 minutes, and you'll get a security notification as soon as the password changes.</p>
            </div>
            <Btn className="w-full py-3.5 min-h-11" busy={fpBusy} disabled={!fp.email.trim() || fp.pin.length !== 4 || fp.next.length < 6 || fp.confirm !== fp.next || fpBusy} onClick={doResetPinP}>{fpBusy ? <Loader2 size={17} className="animate-spin" /> : 'Reset password'}</Btn>
          </div>
        ) : (
          <div className="space-y-5">
            <Input label={t('email_label')} type="email" inputMode="email" autoComplete="email" placeholder="you@email.com" value={fp.email} onChange={e => { setFp(s => ({ ...s, email: e.target.value })); setFpOtpVerified(false); setFpOtp(''); setFpSent(false); setFpGrant(null) }} />
            {!fpSent ? (
              <>
                <p className="text-sm text-slate-500 leading-relaxed">We'll send a <b>6-digit verification code</b> to this email address. Enter the code on the next step to prove it's you.</p>
                <Btn className="w-full py-3.5 min-h-11" busy={fpBusy} disabled={!fp.email.trim() || fpBusy} onClick={sendFpCodeP}>{fpBusy ? <Loader2 size={17} className="animate-spin" /> : <><Mail size={17} /> Send 6-digit code</>}</Btn>
              </>
            ) : (
              <>
                <div className="rounded-2xl bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200/70 dark:border-emerald-500/20 px-4 py-3.5 text-center">
                  <p className="text-xs font-bold text-emerald-700 dark:text-emerald-300">{t('code_sent_a')} <b>{fp.email}</b>. {t('code_sent_b')}</p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1.5 leading-relaxed">{t('spam_pre')} <b>{t('spam_folder')}</b> {t('spam_post')}</p>
                </div>
                {!fpOtpVerified ? (
                  <>
                    <PinBoxes label={t('enter_code_6')} length={6} showDigits value={fpOtp} onChange={setFpOtp} />
                    <Btn className="w-full py-3.5 min-h-11" busy={fpBusy} disabled={fpOtp.length !== 6 || fpBusy} onClick={verifyFpCodeP}>{fpBusy ? <Loader2 size={17} className="animate-spin" /> : 'Verify code'}</Btn>
                    <button onClick={sendFpCodeP} className="w-full min-h-11 text-center text-sm font-bold text-violet-600">{t('didnt_get_it')}</button>
                  </>
                ) : (
                  <>
                    <p className="text-center text-sm font-bold text-emerald-600">✓ Email verified — choose your new password.</p>
                    <div>
                      <Input label={t('new_password_min')} type="password" autoComplete="new-password" placeholder="••••••••" value={fp.next} onChange={e => setFp(s => ({ ...s, next: e.target.value }))} />
                      {fp.next && <div className="mt-2.5"><div className="h-2 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden"><div className={`h-full rounded-full transition-all ${fp.next.length >= 10 ? 'bg-emerald-500 w-full' : fp.next.length >= 6 ? 'bg-amber-500 w-2/3' : 'bg-rose-500 w-1/3'}`} /></div><p className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 mt-1.5">{fp.next.length >= 10 ? t('pw_strong') : fp.next.length >= 6 ? t('pw_okay') : t('pw_short')}</p></div>}
                    </div>
                    <Input label={t('confirm_new_password')} type="password" autoComplete="new-password" placeholder="••••••••" value={fp.confirm} onChange={e => setFp(s => ({ ...s, confirm: e.target.value }))} />
                    {fp.confirm && fp.next && fp.confirm !== fp.next && <p className="text-center text-sm font-bold text-rose-500">The passwords don't match yet.</p>}
                    <Btn className="w-full py-3.5 min-h-11" busy={fpBusy} disabled={fp.next.length < 6 || fp.confirm !== fp.next || fpBusy} onClick={doResetOtpP}>{fpBusy ? <Loader2 size={17} className="animate-spin" /> : 'Reset password'}</Btn>
                  </>
                )}
              </>
            )}
          </div>
        )}
      </Modal>
      <Modal open={modal === 'kyc'} onClose={() => setModal(null)} title={t('p_kyc')}>
        {user.kyc === 'verified' ? (
          <>
            <ModalDesc>{user.kycDocType === 'manual' ? 'Your identity was verified by the NovaWallet team — no documents were needed.' : t('kyc_verified_note')}</ModalDesc>
            <ModalRow><span className="text-sm font-semibold">{t('status')}</span><span className="float-right"><Badge tone="green">{t('verified')}</Badge></span>
              {user.kycDocNumber && <p className="text-xs text-slate-500 mt-1.5">{user.kycDocType === 'passport' ? t('kyc_passport') : user.kycDocType === 'driving' ? t('kyc_driving') : t('kyc_nid')} · {user.kycDocNumber}</p>}</ModalRow>
            <ModalActions><Btn variant="ghost" className="w-full py-3.5" onClick={() => setModal(null)}>{t('done')}</Btn></ModalActions>
          </>
        ) : user.kyc === 'pending' ? (
          <>
            <ModalDesc>{t('kyc_pending_note')}</ModalDesc>
            <ModalRow><span className="text-sm font-semibold">{t('status')}</span><span className="float-right"><Badge tone="amber">{t('pending_word')}</Badge></span>
              {user.kycDocNumber && <p className="text-xs text-slate-500 mt-1.5">{user.kycDocType === 'passport' ? t('kyc_passport') : user.kycDocType === 'driving' ? t('kyc_driving') : t('kyc_nid')} · {user.kycDocNumber}{user.kycSubmittedAt ? ' · ' + fmtDateLocale(user.kycSubmittedAt, lang, true) : ''}</p>}
              {(user.kycDocPhoto || user.kycFacePhoto) && <span className="flex gap-2 mt-2">{user.kycDocPhoto && <img loading="lazy" decoding="async" src={user.kycDocPhoto} alt="document" className="h-16 w-24 object-cover rounded-xl" />}{user.kycFacePhoto && <img loading="lazy" decoding="async" src={user.kycFacePhoto} alt="face" className="h-16 w-16 object-cover rounded-xl" />}</span>}</ModalRow>
            <ModalActions><Btn variant="ghost" className="w-full py-3.5" onClick={() => setModal(null)}>{t('done')}</Btn></ModalActions>
          </>
        ) : (
          <>
            <div className="flex items-center gap-2 mb-4">
              {[1, 2, 3].map(n => <span key={n} className={`flex-1 h-1.5 rounded-full ${kycStep >= n ? 'bg-violet-600' : 'bg-slate-200 dark:bg-slate-700'}`} />)}
            </div>
            <p className="text-xs font-bold text-slate-500 dark:text-slate-400 mb-3">{t('kyc_step')} {kycStep} / 3 · {kycStep === 1 ? t('kyc_doc_type') : kycStep === 2 ? t('kyc_face_scan') : t('kyc_submit_approval')}</p>
            {kycStep === 1 && (
              <div className="space-y-4">
                <div className="grid grid-cols-3 gap-2">
                  {([['nid', t('kyc_nid'), CreditCard], ['passport', t('kyc_passport'), Globe], ['driving', t('kyc_driving'), Car]] as const).map(([code, label, Icon]) => (
                    <button key={code} aria-pressed={kycDocType === code} onClick={() => setKycDocType(code)} className={`rounded-2xl border-2 px-2 py-3.5 flex flex-col items-center gap-1.5 text-center ${kycDocType === code ? 'border-violet-500 bg-violet-50 dark:bg-violet-500/10' : 'border-slate-200/80 dark:border-slate-700/70 bg-slate-50/60 dark:bg-slate-800/50'}`}>
                      <Icon size={20} className="text-violet-600" /><span className="text-[11px] font-bold leading-tight">{label}</span>
                    </button>
                  ))}
                </div>
                <Input label={t('kyc_doc_number')} placeholder="e.g. 1234567890" value={kycDocNumber} onChange={e => setKycDocNumber(e.target.value)} />
                <div>
                  <p className="text-sm font-semibold mb-1.5">{t('kyc_doc_photo')}</p>
                  {kycDocPhoto ? (
                    <div className="relative"><img loading="lazy" decoding="async" src={kycDocPhoto} alt="document" className="w-full h-40 object-cover rounded-2xl" />
                      <button onClick={() => setKycDocPhoto('')} className="absolute bottom-2 right-2 px-4 min-h-11 rounded-full bg-slate-900/80 text-white text-xs font-bold">{t('kyc_retake')}</button></div>
                  ) : (
                    <label className="flex items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-slate-300 dark:border-slate-600 py-6 cursor-pointer font-bold text-sm text-violet-600">
                      <Upload size={18} /> {t('kyc_upload_photo')}
                      <input type="file" accept={RASTER_IMAGE_ACCEPT} className="hidden" onChange={async e => { const f = e.target.files?.[0]; e.target.value = ''; if (!f) return; try { setKycDocPhoto(await fileToScaledDataUrl(f)) } catch (err: any) { toast({ kind: 'error', title: err?.message || 'Could not read that image' }) } }} />
                    </label>
                  )}
                </div>
                <Btn className="w-full py-3.5 min-h-11" disabled={kycDocNumber.trim().length < 5 || !kycDocPhoto} title={kycDocNumber.trim().length < 5 ? t('kyc_doc_number') : !kycDocPhoto ? t('kyc_doc_photo') : undefined} onClick={() => setKycStep(2)}>{t('kyc_next')}</Btn>
              </div>
            )}
            {kycStep === 2 && (
              <div className="space-y-4">
                <ModalDesc>{t('kyc_face_desc')}</ModalDesc>
                {kycFacePhoto ? (
                  <div className="relative"><img loading="lazy" decoding="async" src={kycFacePhoto} alt="face" className="w-full h-56 object-cover rounded-2xl" />
                    <button onClick={() => setKycFacePhoto('')} className="absolute bottom-2 right-2 px-4 min-h-11 rounded-full bg-slate-900/80 text-white text-xs font-bold">{t('kyc_retake')}</button></div>
                ) : camOn ? (
                  <div className="space-y-3">
                    <video ref={videoRef} autoPlay playsInline muted className="w-full h-56 object-cover rounded-2xl bg-slate-900 -scale-x-100" />
                    <Btn className="w-full py-3.5" onClick={captureFace}><Camera size={17} /> {t('kyc_capture')}</Btn>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <button onClick={startCam} className="w-full rounded-2xl bg-gradient-to-br from-violet-600 to-cyan-500 text-white py-6 font-extrabold flex items-center justify-center gap-2"><ScanFace size={22} /> {t('kyc_open_camera')}</button>
                    {camErr && <p className="text-xs font-semibold text-amber-600">{t('camera_fallback')}</p>}
                    <label className="flex items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-slate-300 dark:border-slate-600 py-4 cursor-pointer font-bold text-sm text-violet-600">
                      <Upload size={17} /> {t('kyc_upload_photo')}
                      <input type="file" accept={RASTER_IMAGE_ACCEPT} capture="user" className="hidden" onChange={async e => { const f = e.target.files?.[0]; e.target.value = ''; if (!f) return; try { setKycFacePhoto(await fileToScaledDataUrl(f, 480)) } catch (err: any) { toast({ kind: 'error', title: err?.message || 'Could not read that image' }) } }} />
                    </label>
                  </div>
                )}
                <div className="flex gap-2">
                  <Btn variant="ghost" className="flex-1 py-3.5" onClick={() => { stopCam(); setKycStep(1) }}>{t('kyc_back')}</Btn>
                  <Btn className="flex-1 py-3.5 min-h-11" disabled={!kycFacePhoto} title={!kycFacePhoto ? t('kyc_face_scan') : undefined} onClick={() => setKycStep(3)}>{t('kyc_next')}</Btn>
                </div>
              </div>
            )}
            {kycStep === 3 && (
              <div className="space-y-4">
                <ModalRow>
                  <span className="flex justify-between text-sm"><span className="text-slate-500">{t('kyc_doc_type')}</span><b>{kycDocType === 'passport' ? t('kyc_passport') : kycDocType === 'driving' ? t('kyc_driving') : t('kyc_nid')}</b></span>
                  <span className="flex justify-between text-sm mt-1.5"><span className="text-slate-500">{t('kyc_doc_number')}</span><b className="font-mono">{kycDocNumber}</b></span>
                  <span className="flex gap-2 mt-3"><img loading="lazy" decoding="async" src={kycDocPhoto} alt="document" className="h-16 w-24 object-cover rounded-xl" /><img loading="lazy" decoding="async" src={kycFacePhoto} alt="face" className="h-16 w-16 object-cover rounded-xl" /></span>
                </ModalRow>
                <div className="flex gap-2">
                  <Btn variant="ghost" className="flex-1 py-3.5" onClick={() => setKycStep(2)}>{t('kyc_back')}</Btn>
                  <Btn className="flex-1 py-3.5 min-h-11" busy={kycBusy} disabled={kycBusy} onClick={async () => { if (kycBusy) return; setKycBusy(true); try { const err = await submitKyc({ docType: kycDocType, docNumber: kycDocNumber.trim(), docPhoto: kycDocPhoto, facePhoto: kycFacePhoto }); if (err) { toast({ kind: 'error', title: 'KYC submission failed', body: err }); return } setModal(null); setOkModal({ title: 'KYC submitted', rows: [['Document', kycDocType], ['Status', t('pending_word')], ['Note', 'You will be notified when an admin approves it.']] }) } finally { setKycBusy(false) } }}>{t('kyc_submit_approval')}</Btn>
                </div>
              </div>
            )}
          </>
        )}
      </Modal>
      <Modal open={modal === 'methods'} onClose={() => setModal(null)} title={t('p_methods')}>
        <ModalDesc>Link your own bank account or crypto wallet — it is saved to your account and syncs across all your devices.</ModalDesc>
        {(user.payMethods ?? []).length === 0 && !pmForm.show && <p className="text-sm text-slate-500 dark:text-slate-400">No methods linked yet — add your bank account or crypto wallet.</p>}
        <div className="space-y-2.5">
          {(user.payMethods ?? []).map(m => (
            <ModalRow key={m.id}><span className="flex justify-between items-center gap-3">
              <span className="min-w-0"><span className="flex items-center gap-1.5 font-bold text-sm">{m.type === 'crypto' ? <Coins size={15} aria-hidden className="text-violet-600 shrink-0" /> : <Landmark size={15} aria-hidden className="text-violet-600 shrink-0" />}{m.label}</span><span className="block font-mono text-xs text-slate-500 dark:text-slate-400 mt-0.5" title={m.detail}>{middleEllipsis(m.detail, 18, 10)}</span></span>
              <span className="flex gap-1.5 shrink-0">
                <button onClick={() => openPmEdit(m)} aria-label={'Edit ' + m.label} className="w-11 h-11 rounded-full bg-violet-50 dark:bg-violet-500/10 text-violet-600 dark:text-violet-300 flex items-center justify-center"><Pencil size={16} aria-hidden /></button>
                <button onClick={() => { removeUserPayMethod(m.id); toast({ kind: 'info', title: 'Payment method removed' }) }} aria-label={'Remove ' + m.label} className="w-8 h-8 rounded-full bg-rose-50 dark:bg-rose-500/10 text-rose-500 font-extrabold"><Trash2 size={16} aria-hidden /></button>
              </span>
            </span></ModalRow>
          ))}
        </div>
        {pmForm.show ? (
          <div className="mt-4 rounded-3xl border-2 border-violet-200 dark:border-violet-500/30 bg-violet-50/60 dark:bg-violet-500/5 p-4 space-y-3.5">
            <Select label="Method type" value={pmForm.type} onChange={(e: any) => setPmForm(f => ({ ...f, type: e.target.value }))}>
              <option value="bank">Bank account</option>
              <option value="crypto">Crypto wallet</option>
            </Select>
            <Input label="Name / label" placeholder={pmForm.type === 'bank' ? 'e.g. My BRAC Bank account' : 'e.g. My Binance wallet'} value={pmForm.label} onChange={e => setPmForm(f => ({ ...f, label: e.target.value }))} />
            {pmForm.type === 'crypto' && (
              <Select label="Network / transfer system" value={pmForm.network} onChange={(e: any) => setPmForm(f => ({ ...f, network: e.target.value }))}>
                {CRYPTO_NETWORK_LABELS.map(n => <option key={n}>{n}</option>)}
              </Select>
            )}
            <Input label={pmForm.type === 'bank' ? 'Account number' : 'Wallet address'} placeholder={pmForm.type === 'bank' ? 'e.g. 1501200012345' : 'Paste your wallet address'} value={pmForm.detail} onChange={e => setPmForm(f => ({ ...f, detail: e.target.value }))} />
            <div className="flex gap-2">
              <Btn variant="ghost" className="flex-1 py-3" onClick={() => setPmForm(pmFormReset)}>Cancel</Btn>
              <Btn className="flex-1 py-3 min-h-11" disabled={!pmForm.label.trim() || !pmForm.detail.trim()} title={!pmForm.label.trim() || !pmForm.detail.trim() ? t('disabled_reason_default') : undefined} onClick={() => { const composed = pmForm.type === 'crypto' ? pmForm.network + ' · ' + pmForm.detail : pmForm.detail; if (pmForm.id) { updateUserPayMethod(pmForm.id, pmForm.type, pmForm.label, composed); toast({ kind: 'success', title: 'Payment method updated', body: 'The change is saved and synced.' }) } else { addUserPayMethod(pmForm.type, pmForm.label, composed); toast({ kind: 'success', title: 'Payment method linked', body: 'It is saved to your account and syncs across devices.' }) } setPmForm(pmFormReset) }}>{pmForm.id ? 'Save changes' : 'Save method'}</Btn>
            </div>
          </div>
        ) : (
          <Btn variant="outline" className="w-full py-3.5 mt-4" onClick={() => setPmForm({ ...pmFormReset, show: true })}>＋ Add payment method</Btn>
        )}
        <ModalActions><Btn variant="ghost" className="w-full py-3.5" onClick={() => setModal(null)}>{t('done')}</Btn></ModalActions>
      </Modal>
      <Modal open={modal === 'notif'} onClose={() => setModal(null)} title={t('p_notif')}>
        <ModalDesc>Choose which alerts you want to receive.</ModalDesc>
        <div className="space-y-2.5">
          <ModalRow><label className="flex items-center justify-between font-semibold text-sm">Push notifications (this device)
            <input type="checkbox" checked={pushOn} disabled={pushBusy} onChange={e => void togglePush(e.target.checked)} className="w-5 h-5 accent-violet-600" /></label>
            <span className="block text-xs text-slate-500 dark:text-slate-400 mt-1">Get notified even when the app is closed — money received, approvals, support replies.</span></ModalRow>
          <ModalRow><label className="flex items-center justify-between font-semibold text-sm">Transaction alerts
            <input type="checkbox" checked={emailPrefs.txEmails} onChange={e => void setTxEmails(e.target.checked)} className="w-5 h-5 accent-violet-600" /></label>
            <span className="block text-xs text-slate-500 dark:text-slate-400 mt-1">Deposit, withdrawal, send/receive and loan updates by email — saved to your account.</span></ModalRow>
          {([['market', 'Crypto market alerts'], ['promo', 'Promotions & offers']] as const).map(([k, l]) => (
            <ModalRow key={k}><label className="flex items-center justify-between font-semibold text-sm">{l}
              <input type="checkbox" checked={notifPrefs[k]} onChange={e => setNotifPref(k, e.target.checked)} className="w-5 h-5 accent-violet-600" /></label></ModalRow>
          ))}
        </div>
        <ModalActions><Btn className="w-full py-3.5" onClick={() => { setModal(null); toast({ kind: 'success', title: 'Preferences saved' }) }}>{t('save')}</Btn></ModalActions>
      </Modal>
      <Modal open={modal === 'email'} onClose={() => { setModal(null); setEcStep('current'); setEcSent(false) }} title={t('p_email')}>
        <ModalDesc>Changing your email takes two proofs: a code to your current email first, then a code to the new one.</ModalDesc>
        <div className="space-y-2.5">
          <ModalRow>
            <span className="flex items-center justify-between gap-3">
              <span><span className="block font-bold text-sm">{user.email}</span><span className="text-xs text-slate-500 dark:text-slate-400">Current email address</span></span>
              {user.emailVerified ? <Badge tone="green">✓ Verified</Badge> : <Badge tone="amber">Not verified</Badge>}
            </span>
          </ModalRow>
          {ecStep === 'current' && (!ecSent ? (
            <>
              <p className="text-sm text-slate-500 leading-relaxed">Step 1 of 2 — we'll send a <b>6-digit code to your current email</b> ({user.email}) to prove it's really you.</p>
              <Btn className="w-full py-3 min-h-11" busy={ecBusy} disabled={ecBusy} onClick={sendEcCurrent}>{ecBusy ? <Loader2 size={16} className="animate-spin" /> : 'Send code to current email'}</Btn>
            </>
          ) : (
            <>
              <div className="rounded-2xl bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200/70 dark:border-emerald-500/20 px-4 py-3 text-center">
                <p className="text-xs font-bold text-emerald-700 dark:text-emerald-300"><Mail size={14} className="inline -mt-0.5 mr-1" aria-hidden />Step 1 of 2 — code sent to {user.email}. It expires in 2 minutes.</p>
              </div>
              <PinBoxes label={t('enter_code_6')} length={6} showDigits value={ecCode} onChange={setEcCode} />
              <Btn className="w-full py-3 min-h-11" busy={ecBusy} disabled={ecCode.length !== 6 || ecBusy} onClick={verifyEcCurrent}>{ecBusy ? <Loader2 size={16} className="animate-spin" /> : 'Verify current email'}</Btn>
              <button onClick={sendEcCurrent} className="w-full min-h-11 text-center text-sm font-bold text-violet-600">{t('didnt_get_it')}</button>
            </>
          ))}
          {ecStep === 'new' && (
            <>
              <p className="text-center text-sm font-bold text-emerald-600">✓ Current email verified — step 2 of 2.</p>
              <Input label="New email address" type="email" placeholder="you@email.com" value={ecEmail} onChange={e => setEcEmail(e.target.value)} />
              <Btn className="w-full py-3 min-h-11" busy={ecBusy} disabled={!ecEmail.trim() || ecBusy} onClick={sendEcNew}>{ecBusy ? <Loader2 size={16} className="animate-spin" /> : 'Send code to new email'}</Btn>
              <button onClick={() => { setEcStep('current'); setEcSent(false) }} className="w-full min-h-11 flex items-center justify-center text-center text-sm font-bold text-slate-500 dark:text-slate-400">← Start over</button>
            </>
          )}
          {ecStep === 'newcode' && (
            <>
              <div className="rounded-2xl bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200/70 dark:border-emerald-500/20 px-4 py-3 text-center">
                <p className="text-xs font-bold text-emerald-700 dark:text-emerald-300"><Mail size={14} className="inline -mt-0.5 mr-1" aria-hidden />Step 2 of 2 — code sent to {ecEmail.trim().toLowerCase()}. It expires in 2 minutes.</p>
              </div>
              <PinBoxes label={t('enter_code_6')} length={6} showDigits value={ecCode} onChange={setEcCode} />
              <Btn className="w-full py-3 min-h-11" busy={ecBusy} disabled={ecCode.length !== 6 || ecBusy} onClick={confirmEc}>{ecBusy ? <Loader2 size={16} className="animate-spin" /> : 'Confirm new email'}</Btn>
              <button onClick={sendEcNew} className="w-full min-h-11 text-center text-sm font-bold text-violet-600">{t('didnt_get_it')}</button>
              <button onClick={() => setEcStep('new')} className="w-full min-h-11 flex items-center justify-center text-center text-sm font-bold text-slate-500 dark:text-slate-400">← Different email</button>
            </>
          )}
          <ModalRow><label className="flex items-center justify-between font-semibold text-sm">Transaction emails
            <input type="checkbox" checked={emailPrefs.txEmails} onChange={e => void setTxEmails(e.target.checked)} className="w-5 h-5 accent-violet-600" /></label>
            <span className="block text-xs text-slate-500 dark:text-slate-400 mt-1">Deposit, withdrawal, send/receive and loan updates by email.</span></ModalRow>
          <ModalRow><label className="flex items-center justify-between font-semibold text-sm">Security alerts
            <input type="checkbox" checked disabled className="w-5 h-5 accent-violet-600 opacity-50" /></label>
            <span className="block text-xs text-slate-500 dark:text-slate-400 mt-1">Password changes, email changes and new sign-ins — always on, for your safety.</span></ModalRow>
        </div>
      </Modal>
      <Modal open={modal === 'sessions'} onClose={() => setModal(null)} title={t('p_sessions')}>
        <ModalDesc>Devices currently signed in to your account. Signing a device out here ends its access right away — it will have to log in again.</ModalDesc>
        <div className="space-y-2.5">
          {(db.sessions ?? []).length === 0 ? user.sessions.map(s => <ModalRow key={s.id}><span className="flex justify-between items-center gap-3"><span><span className="block font-bold text-sm">{s.device}</span><span className="text-xs text-slate-500 dark:text-slate-400">Last login {fmtDateLocale(user.lastLogin, lang, true)}</span></span>{s.current && <Badge tone="green">This device</Badge>}</span></ModalRow>)
          : (db.sessions ?? []).map(s => { const isCurrent = (() => { try { return localStorage.getItem('nova.sessionId') === s.id } catch { return false } })(); return (
            <ModalRow key={s.id}><span className="flex justify-between items-center gap-3"><span className="min-w-0"><span className="block font-bold text-sm truncate">{s.device || 'Unknown device'}</span><span className="block text-xs text-slate-500 dark:text-slate-400">{s.ip ? s.ip + ' · ' : ''}Signed in {fmtDateLocale(s.createdAt, lang, true)}{s.lastSeenAt ? ' · Active ' + fmtDateLocale(s.lastSeenAt, lang, true) : ''}</span></span>{isCurrent ? <Badge tone="green">This device</Badge> : <Btn variant="outline" className="shrink-0 min-h-11" busy={secBusy === 'sess-' + s.id} disabled={!!secBusy} onClick={async () => { setSecBusy('sess-' + s.id); try { const e = await revokeSession(s.id); if (e) toast({ kind: 'error', title: e }); else toast({ kind: 'success', title: 'Device signed out', body: s.device || '' }) } finally { setSecBusy('') } }}>Sign out</Btn>}</span></ModalRow>
          ) })}
        </div>
        <ModalActions><Btn variant="ghost" className="w-full py-3.5" onClick={() => setModal(null)}>{t('done')}</Btn></ModalActions>
      </Modal>
      <Modal open={modal === 'login'} onClose={() => { setModal(null); setPinEdit(false); setPinVal(''); setPinValConfirm('') }} title={t('p_login_options')}>
        {(() => {
          const methodsOn = 1 + (devicePinSet ? 1 : 0) + (fingerprintSet ? 1 : 0)
          return (
            <>
              <div className="rounded-3xl bg-gradient-to-br from-violet-700 via-purple-700 to-indigo-800 text-white p-5 mb-4">
                <div className="flex items-center gap-3">
                  <span className="w-11 h-11 rounded-2xl bg-white/15 flex items-center justify-center shrink-0"><ShieldCheck size={21} /></span>
                  <div className="flex-1">
                    <p className="font-extrabold text-sm">Your unlock security</p>
                    <p className="text-xs text-white/75 mt-0.5">{methodsOn} of 3 ways to unlock are on for this device</p>
                  </div>
                  <span className="text-2xl font-extrabold">{methodsOn}/3</span>
                </div>
                <div className="h-2 rounded-full bg-white/20 mt-3.5 overflow-hidden"><div className="h-full rounded-full bg-gradient-to-r from-emerald-400 to-cyan-400 transition-all" style={{ width: (methodsOn / 3 * 100) + '%' }} /></div>
                <p className="text-[11px] text-white/70 mt-2.5 leading-relaxed">Your login stays saved on this device. Unlock fast with PIN or fingerprint (a local lock only) — your account password always works as a fallback and is still required to sign in.</p>
              </div>
              <div className="space-y-3">
                <div className="rounded-3xl border-2 border-emerald-500/50 bg-emerald-50/60 dark:bg-emerald-500/5 px-4 py-4">
                  <div className="flex items-center gap-3">
                    <span className="w-11 h-11 rounded-2xl bg-gradient-to-br from-emerald-500 to-teal-500 text-white flex items-center justify-center shrink-0"><KeyRound size={19} /></span>
                    <div className="flex-1 min-w-0"><p className="font-extrabold text-sm">Password</p><p className="text-xs text-slate-500 mt-0.5">Full sign-in with email + password. Works on any device, any time.</p></div>
                    <Badge tone="green">Always on</Badge>
                  </div>
                </div>
                <div className={`rounded-3xl border-2 px-4 py-4 ${devicePinSet ? 'border-violet-500 bg-violet-50/70 dark:bg-violet-500/10' : 'border-slate-200/80 dark:border-slate-700/70 bg-slate-50/60 dark:bg-slate-800/50'}`}>
                  <div className="flex items-center gap-3">
                    <span className="w-11 h-11 rounded-2xl bg-gradient-to-br from-violet-600 to-indigo-600 text-white flex items-center justify-center shrink-0"><Hash size={19} /></span>
                    <div className="flex-1 min-w-0"><p className="font-extrabold text-sm">Login PIN</p><p className="text-xs text-slate-500 mt-0.5">A 4-digit PIN saved only on this device — separate from your transaction PIN. Clearing app data or uninstalling means you set a new one here.</p></div>
                    {devicePinSet ? <Badge tone="green">On</Badge> : <Badge tone="slate">Off</Badge>}
                  </div>
                  {pinEdit ? (
                    <div className="mt-4 space-y-5">
                      <PinBoxes label={devicePinSet ? 'New login PIN' : 'Choose a 4-digit login PIN'} value={pinVal} onChange={setPinVal} />
                      <PinBoxes label="Confirm PIN" value={pinValConfirm} onChange={setPinValConfirm} />
                      {pinValConfirm.length === 4 && pinVal.length === 4 && pinValConfirm !== pinVal && <p className="text-center text-sm font-bold text-rose-500">PINs don't match yet.</p>}
                      <div className="flex gap-2">
                        <Btn variant="ghost" className="flex-1 py-3" onClick={() => { setPinEdit(false); setPinVal(''); setPinValConfirm('') }}>Cancel</Btn>
                        <Btn className="flex-1 min-h-11" disabled={pinVal.length !== 4 || pinValConfirm !== pinVal} title={pinVal.length !== 4 ? t('pin_enter_4') : pinValConfirm !== pinVal ? t('pin_mismatch') : undefined} onClick={async () => { const e = await setDevicePin(pinVal); if (e) return toast({ kind: 'error', title: e }); setPinEdit(false); setPinVal(''); setPinValConfirm(''); toast({ kind: 'success', title: 'Login PIN saved on this device', body: 'Next time you can unlock in seconds.' }) }}>Save PIN</Btn>
                      </div>
                    </div>
                  ) : (
                    <div className="flex gap-2 mt-3.5">
                      <Btn className="flex-1 min-h-11" onClick={() => { setPinEdit(true); setPinVal(''); setPinValConfirm('') }}>{devicePinSet ? 'Change PIN' : 'Set up PIN — 10 seconds'}</Btn>
                      {devicePinSet && <Btn variant="ghost" className="min-h-11" onClick={() => { clearDevicePin(); toast({ kind: 'success', title: 'Login PIN removed from this device' }) }}>Remove</Btn>}
                    </div>
                  )}
                </div>
                <div className={`rounded-3xl border-2 px-4 py-4 ${fingerprintSet ? 'border-violet-500 bg-violet-50/70 dark:bg-violet-500/10' : 'border-slate-200/80 dark:border-slate-700/70 bg-slate-50/60 dark:bg-slate-800/50'}`}>
                  <div className="flex items-center gap-3">
                    <span className="w-11 h-11 rounded-2xl bg-gradient-to-br from-cyan-500 to-blue-600 text-white flex items-center justify-center shrink-0"><Fingerprint size={20} /></span>
                    <div className="flex-1 min-w-0"><p className="font-extrabold text-sm">Fingerprint / Face unlock</p><p className="text-xs text-slate-500 mt-0.5">{appInstalled ? 'One touch to unlock the app on this device. This is a local lock only — it does not sign you in and never replaces your account password. Your fingerprint never leaves this device.' : 'Available inside the installed app only. Install NovaWallet, open the installed app, then set it up here.'}</p></div>
                    {fingerprintSet ? <Badge tone="green">On</Badge> : <Badge tone="slate">Off</Badge>}
                  </div>
                  <div className="flex gap-2 mt-3.5">
                    {!fingerprintSet && appInstalled && <Btn className="flex-1 min-h-11" busy={secBusy === 'fp'} disabled={!!secBusy} onClick={async () => { setSecBusy('fp'); const e = await setupFingerprint(); setSecBusy(''); if (e) return toast({ kind: 'error', title: e }); toast({ kind: 'success', title: 'Fingerprint unlock is on', body: 'Unlock this device with one touch. Your password still protects sign-in.' }) }}><Fingerprint size={16} /> Set up fingerprint</Btn>}
                    {!fingerprintSet && !appInstalled && <Btn className="flex-1 min-h-11" onClick={doInstall}><Smartphone size={16} /> Install the app first</Btn>}
                    {fingerprintSet && <Btn variant="ghost" className="flex-1 min-h-11" onClick={() => { clearFingerprint(); toast({ kind: 'success', title: 'Fingerprint removed from this device' }) }}>Remove fingerprint</Btn>}
                  </div>
                </div>
              </div>
              <div className="rounded-2xl bg-slate-100/80 dark:bg-slate-800/70 px-4 py-3 mt-4 flex gap-2.5">
                <Lock size={16} className="text-slate-500 shrink-0 mt-0.5" />
                <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">PIN and fingerprint are a <b>local lock on this device only</b> — they are never uploaded, do not sign you in, and never replace your account password. Lock the app any time from the top bar; the lock screen will ask for one of these methods.</p>
              </div>
              <ModalActions><Btn variant="ghost" className="w-full py-3.5" onClick={() => setModal(null)}>{t('done')}</Btn></ModalActions>
            </>
          )
        })()}
      </Modal>
      <Modal open={modal === 'lang'} onClose={() => setModal(null)} title={t('p_language')}>
        <ModalDesc>{t('language_choose')}</ModalDesc>
        <div className="space-y-2.5">
          {LANGUAGES.map(l => (
            <button key={l.code} aria-pressed={lang === l.code} onClick={() => { setLanguage(l.code); toast({ kind: 'success', title: t('language_set') + ': ' + l.native }) }}
              className={`w-full flex items-center gap-3 rounded-2xl border-2 px-4 py-3.5 text-left ${lang === l.code ? 'border-violet-500 bg-violet-50 dark:bg-violet-500/10' : 'border-slate-200/80 dark:border-slate-700/70 bg-slate-50/60 dark:bg-slate-800/50'}`}>
              <span className="flex-1"><span className="block font-bold">{l.native}</span><span className="text-xs text-slate-500">{l.label}</span></span>
              {lang === l.code && <Badge tone="violet">{t('current')}</Badge>}
            </button>
          ))}
        </div>
        <ModalActions><Btn variant="ghost" className="w-full py-3.5" onClick={() => setModal(null)}>{t('done')}</Btn></ModalActions>
      </Modal>
      <Modal open={modal === 'terms'} onClose={() => setModal(null)} title={t('p_terms')}>
        <div className="space-y-2.5">
          <ModalRow><p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed"><b>Terms:</b> NovaWallet is a digital finance platform. Deposits and withdrawals are processed only after admin verification. Loans are subject to admin approval and KYC. Crypto prices are indicative market data, not a guarantee of executable price.</p></ModalRow>
          <ModalRow><p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed"><b>Privacy:</b> We store only the data needed to operate your wallet. Passwords and PINs are hashed. Financial movements are recorded in your transaction history with their amount, fee and status, so balances can be checked against that history. We never sell personal data.</p></ModalRow>
        </div>
        <div className="grid grid-cols-2 gap-2 mt-3">
          <Btn variant="outline" className="py-3" onClick={() => { setModal(null); navigate('/terms') }}>Full Terms of Service</Btn>
          <Btn variant="outline" className="py-3" onClick={() => { setModal(null); navigate('/privacy') }}>Full Privacy Policy</Btn>
        </div>
        <ModalActions><Btn variant="ghost" className="w-full py-3.5" onClick={() => setModal(null)}>{t('done')}</Btn></ModalActions>
      </Modal>
    </div>
  )
}
