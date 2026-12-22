import { useEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { BellRing, X } from 'lucide-react'
import { useApp } from '../lib/store'
import { enablePush, currentSubscription, resyncSubscription, pushSupported, pushPermission, isIOS, isStandalone } from '../lib/push'

// Friendly in-app card asking to enable push notifications. The Enable tap
// is the user gesture browsers require before they show the real permission
// dialog. "Later" snoozes for 7 days; a denied permission is never re-asked
// (Profile → Notification preferences shows the browser-settings hint).
// iOS Safari tabs cannot subscribe — there the card explains installing the
// app first instead of erroring.
const SNOOZE_KEY = 'nw.pushPromptSnoozeUntil'
const snoozed = () => { try { return Date.now() < Number(localStorage.getItem(SNOOZE_KEY) || 0) } catch { return false } }
const snooze = () => { try { localStorage.setItem(SNOOZE_KEY, String(Date.now() + 7 * 864e5)) } catch { /* ignore */ } }

export default function PushPrompt() {
  const { user, locked, db, appInstalled, t, toast } = useApp()
  const location = useLocation()
  const [show, setShow] = useState(false)
  const [busy, setBusy] = useState(false)
  const checkedFor = useRef<string | null>(null)

  const iosNeedsInstall = isIOS() && !isStandalone()
  const vapid = db.settings.vapidPublic

  useEffect(() => {
    if (!user || locked || checkedFor.current === user.id) return
    checkedFor.current = user.id
    let alive = true
    const timer = setTimeout(async () => {
      if (!alive || snoozed()) return
      if (iosNeedsInstall) { setShow(true); return }
      if (!pushSupported() || !vapid) return
      const perm = pushPermission()
      if (perm === 'denied' || perm === 'unsupported') return
      const sub = await currentSubscription()
      if (!alive) return
      if (sub) { void resyncSubscription(); return } // already on — heal server copy, stay quiet
      setShow(true) // permission 'default', or granted but never subscribed
    }, 1500)
    return () => { alive = false; clearTimeout(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id, locked])

  if (!show || !user || locked || location.pathname.startsWith('/admin')) return null

  // Stack above the install banner when that is also on screen.
  const installVisible = !appInstalled && (() => {
    try { return sessionStorage.getItem('nw.installBannerOff') !== (localStorage.getItem('nw.lastLoginAt') || '0') } catch { return false }
  })()

  const later = () => { snooze(); setShow(false) }
  const enable = async () => {
    if (iosNeedsInstall) { toast({ kind: 'info', title: t('push_ios_hint') }); later(); return }
    setBusy(true)
    const r = await enablePush(vapid)
    setBusy(false)
    if (r === 'granted') {
      setShow(false)
      toast({ kind: 'success', title: t('push_on_title'), body: t('push_on_body') })
    } else if (r === 'denied') {
      setShow(false)
      toast({ kind: 'info', title: t('push_denied_hint') })
    } else if (r === 'dismissed') {
      later()
    } else {
      toast({ kind: 'error', title: t('push_error') })
    }
  }

  return (
    <div className={`fixed z-[79] inset-x-3 sm:inset-x-auto sm:right-5 sm:w-[368px] md:right-6 anim-fade-up ${installVisible
      ? 'bottom-[calc(13.5rem+env(safe-area-inset-bottom))] md:bottom-[calc(14.75rem+env(safe-area-inset-bottom))] lg:bottom-[calc(11.5rem+env(safe-area-inset-bottom))]'
      : 'bottom-[calc(4.25rem+env(safe-area-inset-bottom))] md:bottom-[calc(5.5rem+env(safe-area-inset-bottom))] lg:bottom-6'}`}>
      <div className="relative overflow-hidden rounded-3xl bg-white dark:bg-slate-900 text-slate-900 dark:text-white p-4 shadow-2xl shadow-violet-900/25 ring-1 ring-violet-600/20 dark:ring-white/10">
        <button onClick={later} aria-label="Dismiss" className="absolute top-1 right-1 inline-flex h-11 w-11 min-h-11 min-w-11 items-center justify-center rounded-full text-slate-400 hover:bg-slate-100 dark:hover:bg-white/10 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"><X size={16} /></button>
        <div className="flex items-center gap-3">
          <span className="shrink-0 rounded-2xl bg-gradient-to-br from-violet-700 to-indigo-800 text-white p-2.5"><BellRing size={22} /></span>
          <div className="flex-1 min-w-0 pr-10">
            <p className="font-extrabold text-[15px] leading-tight">{t('push_title')}</p>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 leading-snug">{iosNeedsInstall ? t('push_ios_hint') : t('push_body')}</p>
          </div>
        </div>
        <div className="mt-3 flex gap-2">
          <button onClick={() => void enable()} disabled={busy} className="flex-1 min-h-11 py-2.5 rounded-2xl bg-gradient-to-r from-violet-700 to-indigo-800 text-white font-extrabold text-sm active:scale-[0.98] transition shadow disabled:opacity-60">{busy ? '…' : t('push_enable')}</button>
          <button onClick={later} disabled={busy} className="min-h-11 px-5 py-2.5 rounded-2xl bg-slate-100 dark:bg-white/10 font-bold text-sm active:scale-[0.98] transition disabled:opacity-60">{t('push_later')}</button>
        </div>
      </div>
    </div>
  )
}
