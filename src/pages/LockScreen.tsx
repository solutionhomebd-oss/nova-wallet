import { useState } from 'react'
import { Fingerprint, KeyRound, LogOut, ShieldCheck } from 'lucide-react'
import { useApp } from '../lib/store'
import { Avatar, Btn, Input, PinPad } from '../components/ui'
import { Logo } from '../components/Layout'
import { fmtDateTime } from '../lib/utils'

// Full-screen lock — design #2: violet gradient header (like the balance
// card) with identity + PIN dots, bottom sheet with the keypad. Everything
// fits on ONE screen, no scrolling. Unlock with the on-screen PIN pad
// (auto-unlocks at 4 digits), fingerprint, or the password view.
export default function LockScreen() {
  const { user, devicePinSet, fingerprintSet, unlockWithPin, unlockWithFingerprint, unlockWithPassword, signOut } = useApp()
  const [pin, setPin] = useState('')
  const [pw, setPw] = useState('')
  const [err, setErr] = useState('')
  const [shake, setShake] = useState(0)
  const [showPw, setShowPw] = useState(false)
  const [confirmOut, setConfirmOut] = useState(false)
  const [busy, setBusy] = useState(false)
  if (!user) return null
  const first = user.name.split(' ')[0]
  const hasQuick = devicePinSet || fingerprintSet
  const pwView = showPw || !hasQuick
  const fail = (e: string) => { setErr(e); setShake(x => x + 1) }
  const addDigit = (d: string) => {
    if (busy || pin.length >= 4) return
    const next = pin + d
    setPin(next); setErr('')
    if (next.length === 4) {
      setBusy(true)
      void unlockWithPin(next).then(e => { if (e) { fail(e); setPin('') } }).finally(() => setBusy(false))
    }
  }
  const tryFp = async () => { if (busy) return; setBusy(true); try { const e = await unlockWithFingerprint(); if (e) fail(e) } finally { setBusy(false) } }
  const tryPw = async () => { if (busy) return; setBusy(true); try { const e = await unlockWithPassword(pw); if (e) { fail(e); setPw('') } } finally { setBusy(false) } }
  return (
    <div className="fixed inset-0 z-[100] h-dvh overflow-hidden bg-slate-100 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      <div className="relative h-full w-full max-w-md mx-auto flex flex-col sm:shadow-[0_0_60px_rgba(124,58,237,0.25)]">
        {/* Gradient header */}
        <div className="relative overflow-hidden bg-gradient-to-br from-violet-700 via-purple-700 to-indigo-800 text-white px-5 pt-[max(1.1rem,env(safe-area-inset-top))] pb-10 shrink-0">
          <div className="pointer-events-none absolute -top-16 -right-10 w-56 h-56 rounded-full bg-cyan-400/35 blur-3xl" />
          <div className="pointer-events-none absolute -bottom-20 -left-12 w-60 h-60 rounded-full bg-fuchsia-500/35 blur-3xl" />
          <div className="pointer-events-none absolute top-10 left-1/3 w-32 h-32 rounded-full bg-white/10 blur-2xl" />
          <div className="relative flex flex-col items-center">
            <div style={{ filter: 'drop-shadow(0 6px 18px rgba(0,0,0,0.35))' }}><Logo size={34} /></div>
            <div className="relative w-fit mt-3">
              <span className="block rounded-full p-[3px] bg-white/25 shadow-[0_0_36px_rgba(255,255,255,0.35)]">
                <Avatar name={user.name} size={54} photo={user.photo} />
              </span>
              <span className="absolute -bottom-0.5 -right-0.5 w-5 h-5 rounded-full bg-gradient-to-br from-violet-600 to-cyan-500 text-white flex items-center justify-center border-2 border-white text-[9px] shadow">🔒</span>
            </div>
            <p className="text-center font-extrabold text-xl mt-2.5">Welcome back, {first} 👋</p>
            <p className="text-center text-xs font-semibold text-white/75 mt-0.5">{user.email}</p>
            {user.lastLogin && <p className="text-center text-[11px] text-white/60 mt-1">Last login · {fmtDateTime(user.lastLogin)}</p>}
            {!pwView && devicePinSet && (
              <div key={shake} className={`flex justify-center gap-3 mt-3.5 ${shake ? 'animate-[nw-shake_.35s_ease]' : ''}`}>
                {[0, 1, 2, 3].map(i => (
                  <span key={i} className={`w-3.5 h-3.5 rounded-full transition-all ${pin.length > i ? 'bg-white scale-110 shadow-[0_0_14px_rgba(255,255,255,0.9)]' : 'bg-white/30'}`} />
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Bottom sheet */}
        <div className="relative flex-1 min-h-0 -mt-6 rounded-t-[2rem] bg-white dark:bg-slate-900 shadow-[0_-12px_40px_rgba(15,23,42,0.18)] px-5 pt-4 pb-[max(0.9rem,env(safe-area-inset-bottom))] flex flex-col">
          <div className="w-10 h-1.5 rounded-full bg-slate-200 dark:bg-slate-700 mx-auto mb-3 shrink-0" />
          {err && <div className="mb-3 rounded-2xl bg-rose-100 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 px-3 py-2.5 text-[13px] font-semibold text-center shrink-0">{err}</div>}

          {!pwView && devicePinSet && (
            <div className="shrink-0">
              <PinPad onDigit={addDigit} onBackspace={() => setPin(p => p.slice(0, -1))}
                leftCell={fingerprintSet ? (
                  <span className="relative flex w-12 h-12">
                    <span className="absolute inline-flex h-full w-full rounded-full bg-violet-500/40 animate-ping" />
                    <button type="button" aria-label="Unlock with fingerprint" onClick={tryFp} className="relative w-12 h-12 rounded-full bg-gradient-to-br from-violet-600 via-fuchsia-500 to-cyan-500 text-white flex items-center justify-center shadow-[0_8px_24px_rgba(168,85,247,0.55)] active:scale-95 transition"><Fingerprint size={23} /></button>
                  </span>
                ) : undefined} />
              <button onClick={() => { setShowPw(true); setErr('') }} className="w-full mt-3.5 rounded-2xl border-2 border-violet-500/50 bg-gradient-to-r from-violet-600/10 to-cyan-500/10 py-3 text-sm font-bold text-violet-600 dark:text-violet-300 inline-flex items-center justify-center gap-2 active:scale-[.98] transition"><KeyRound size={15} /> Unlock with password</button>
            </div>
          )}

          {!pwView && !devicePinSet && fingerprintSet && (
            <div className="shrink-0">
              <button type="button" onClick={tryFp} className="w-full rounded-3xl bg-gradient-to-br from-violet-600 to-cyan-500 text-white py-4 flex flex-col items-center gap-1.5 shadow-xl shadow-violet-600/25 active:scale-[.98] transition">
                <Fingerprint size={34} />
                <span className="font-extrabold text-sm">Unlock with fingerprint</span>
              </button>
              <button onClick={() => { setShowPw(true); setErr('') }} className="w-full mt-3 rounded-2xl border-2 border-violet-500/50 bg-gradient-to-r from-violet-600/10 to-cyan-500/10 py-3 text-sm font-bold text-violet-600 dark:text-violet-300 inline-flex items-center justify-center gap-2 active:scale-[.98] transition"><KeyRound size={15} /> Unlock with password</button>
            </div>
          )}

          {pwView && (
            <div className="space-y-3 shrink-0">
              <Input label="Account password" type="password" placeholder="••••••••" value={pw} onChange={e => setPw(e.target.value)} onKeyDown={e => e.key === 'Enter' && tryPw()} />
              <Btn className="w-full py-3.5" disabled={busy} onClick={tryPw}><KeyRound size={16} /> Unlock with password</Btn>
              {fingerprintSet && <Btn variant="outline" className="w-full py-3" onClick={tryFp}><Fingerprint size={17} /> Unlock with fingerprint</Btn>}
              {hasQuick && <button onClick={() => { setShowPw(false); setErr('') }} className="w-full text-center text-sm font-bold text-violet-600 py-1">← Back to PIN</button>}
            </div>
          )}

          <div className="mt-auto pt-3 shrink-0">
            <p className="text-center text-[11px] font-semibold text-slate-400 flex items-center justify-center gap-1.5"><ShieldCheck size={13} className="text-emerald-500 shrink-0" /> Locked for your security · Auto-locks after 5 min away</p>
            {confirmOut ? (
              <div className="flex gap-2 mt-2">
                <Btn variant="ghost" className="flex-1 py-2.5" onClick={() => setConfirmOut(false)}>Cancel</Btn>
                <Btn variant="danger" className="flex-1 py-2.5" onClick={signOut}><LogOut size={16} /> Sign out</Btn>
              </div>
            ) : (
              <button onClick={() => setConfirmOut(true)} className="w-full py-1.5 mt-1 text-sm font-bold text-rose-500 inline-flex items-center justify-center gap-1.5"><LogOut size={15} /> Sign out</button>
            )}
            <p className="text-center text-[10px] font-semibold text-slate-400/80">NovaWallet · Your money &amp; crypto, one global wallet</p>
          </div>
        </div>
      </div>
    </div>
  )
}
