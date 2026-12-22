// Web Push helpers. Permission must be requested from a real user gesture
// (button tap) — browsers silently ignore/quiet-block load-time requests,
// which is why the old auto-ask on sign-in never showed a prompt and no
// device ever subscribed.
import { apiPost } from './api'

export const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)

export const isStandalone = () =>
  window.matchMedia?.('(display-mode: standalone)').matches || (navigator as any).standalone === true

/** True when this browser can actually subscribe (iOS: installed PWA only). */
export const pushSupported = () =>
  'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window

export const pushPermission = (): NotificationPermission | 'unsupported' =>
  'Notification' in window ? Notification.permission : 'unsupported'

const keyBytes = (key: string) =>
  Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)) as BufferSource

export async function currentSubscription(): Promise<PushSubscription | null> {
  if (!pushSupported()) return null
  try {
    const reg = await navigator.serviceWorker.ready
    return await reg.pushManager.getSubscription()
  } catch { return null }
}

/** Re-save an existing subscription server-side (idempotent upsert) so a
 *  subscription the server lost (cleanup, restore) heals itself. */
export async function resyncSubscription(): Promise<boolean> {
  const sub = await currentSubscription()
  if (!sub) return false
  try {
    const r = await apiPost('/v1/push/subscribe', sub.toJSON())
    return r?.ok !== false
  } catch { return false }
}

export type EnablePushResult = 'granted' | 'denied' | 'dismissed' | 'unsupported' | 'no-key' | 'error'

/** Call ONLY from a click/tap handler. Requests permission, subscribes with
 *  the VAPID key and stores the subscription on the server. */
export async function enablePush(vapidPublic?: string): Promise<EnablePushResult> {
  if (!pushSupported()) return 'unsupported'
  if (!vapidPublic) return 'no-key'
  try {
    const perm = await Notification.requestPermission()
    if (perm === 'denied') return 'denied'
    if (perm !== 'granted') return 'dismissed'
    const reg = await navigator.serviceWorker.ready
    const existing = await reg.pushManager.getSubscription()
    const sub = existing ?? await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: keyBytes(vapidPublic),
    })
    const r = await apiPost('/v1/push/subscribe', sub.toJSON())
    if (r?.ok === false) return 'error'
    return 'granted'
  } catch { return 'error' }
}

export async function disablePush(): Promise<void> {
  const sub = await currentSubscription()
  if (!sub) return
  await apiPost('/v1/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {})
  await sub.unsubscribe().catch(() => {})
}
