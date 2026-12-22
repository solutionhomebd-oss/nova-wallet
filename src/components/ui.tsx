import React, { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, ArrowDownLeft, ArrowLeftRight, ArrowUpRight, Check, CheckCheck, CheckCircle2, Copy, Info, Loader2, X, XCircle } from 'lucide-react'
import { useApp } from '../lib/store'
import { gradientFor, initials } from '../lib/utils'

/** Shared a11y/contrast tokens — pages should reuse these instead of
 *  re-rolling slate-400/violet-600 small text or focus styles.
 *  Muted floor: slate-500 on light, slate-400 on dark (never slate-400
 *  on light). Accent text: violet-600 on light, violet-400 on dark.
 *  Tiny text floor is 11px everywhere in this file. */
export const mutedCls = 'text-slate-500 dark:text-slate-400'
export const accentTextCls = 'text-violet-600 dark:text-violet-400'
export const focusRingCls = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:focus-visible:ring-offset-slate-950'
/** 44×44 minimum hit area for icon-only buttons. */
export const iconBtnCls = `inline-flex h-11 w-11 min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full transition active:scale-95 ${focusRingCls}`
/** Shared widths (index.css): shellContainerCls is the ONE header+main
 *  container (tablet/desktop steps included) — pages normally inherit
 *  it from Layout and must not re-cap themselves. formColCls /
 *  historyColCls are deliberately the SAME class: put formColCls on a
 *  form card and historyColCls on the history list under/beside it so
 *  their edges align at every width instead of a 36rem form floating
 *  over a full-width history. Wide lists/tables use pageWideCls. */
export const shellContainerCls = 'nw-shell'
export const formColCls = 'nw-form-col'
export const historyColCls = 'nw-form-col'
export const pageWideCls = 'w-full min-w-0'
/** Selectable pill/chip with a 44px hit area (visual padding included). */
/** Refcounted body scroll lock: while any drawer/modal is open the
 * background page cannot scroll (owner's request for the admin menu).
 * First lock saves the previous overflow values, last unlock restores
 * them — scroll position itself is untouched, so closing a drawer
 * returns the page exactly where it was. */
let scrollLocks = 0
let savedOverflow: { body: string; html: string } | null = null
export function useBodyScrollLock(active: boolean, onlyBelowPx?: number) {
  // Drawers are mobile/tablet-only (desktop shows a fixed sidebar):
  // if the viewport grows past the breakpoint while open, release.
  const [below, setBelow] = useState(() => onlyBelowPx == null || window.innerWidth < onlyBelowPx)
  useEffect(() => {
    if (onlyBelowPx == null) return
    const mq = window.matchMedia(`(max-width: ${onlyBelowPx - 1}px)`)
    const on = () => setBelow(mq.matches)
    on(); mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [onlyBelowPx])
  useEffect(() => {
    if (!active || !below) return
    if (scrollLocks === 0) {
      savedOverflow = { body: document.body.style.overflow, html: document.documentElement.style.overflow }
      document.body.style.overflow = 'hidden'
      document.documentElement.style.overflow = 'hidden'
    }
    scrollLocks++
    return () => {
      scrollLocks--
      if (scrollLocks === 0 && savedOverflow) {
        document.body.style.overflow = savedOverflow.body
        document.documentElement.style.overflow = savedOverflow.html
        savedOverflow = null
      }
    }
  }, [active, below])
}
export const chipCls = `inline-flex min-h-11 items-center justify-center gap-1.5 rounded-full px-4 py-2 text-sm font-semibold transition active:scale-[.98] ${focusRingCls}`

/** Shown instead of a money form when the owner has switched that
    feature off in Admin → Settings (the Worker enforces it too). */
// Step-up verification field: shown on large transfers (above the
// platform threshold) — the customer re-enters their account password
// once, and the store's stepUp() trades it for a single-use server grant.
// WhatsApp-style receipt ticks for chat bubbles, driven by the ticket's
// per-side timestamps: one tick = sent to the server, two grey ticks =
// delivered to the other side's app (fetched), two blue ticks = seen
// (the other side opened the thread). Rendered inside own-side bubbles.
export function MsgTicks({ at, readAt, fetchedAt, tone = 'light', label = false }: { at: string; readAt?: string | null; fetchedAt?: string | null; tone?: 'light' | 'dark'; label?: boolean }) {
  const seen = !!(readAt && readAt >= at)
  const delivered = !seen && !!(fetchedAt && fetchedAt >= at)
  const word = seen ? 'Seen' : delivered ? 'Delivered' : 'Sent'
  const cls = seen ? (tone === 'light' ? 'text-sky-300' : 'text-sky-600 dark:text-sky-400') : delivered ? (tone === 'light' ? 'text-white/85' : 'text-slate-500 dark:text-slate-400') : (tone === 'light' ? 'text-white/75' : 'text-slate-500 dark:text-slate-400')
  return <span title={word} className={`inline-flex items-center align-[-2px] ml-1.5 ${cls}`}>{seen || delivered ? <CheckCheck size={15} strokeWidth={2.5} /> : <Check size={15} strokeWidth={2.5} />}{label && <span className="text-[11px] font-bold ml-0.5">{word}</span>}</span>
}

export function StepUpField({ amountBdt, value, onChange }: { amountBdt: number; value: string; onChange: (v: string) => void }) {
  const { db, fmtMoney } = useApp()
  const th = db.settings.stepUpThresholdBdt ?? 0
  if (!th || amountBdt <= th) return null
  return (
    <div className="rounded-2xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200/70 dark:border-amber-500/25 p-4 space-y-2.5">
      <p className="font-extrabold text-sm">🔐 Extra verification</p>
      <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">Transfers above {fmtMoney(th)} need your account password once, on top of the PIN — it protects large amounts if your phone is ever misused.</p>
      <Input type="password" autoComplete="current-password" placeholder="Account password" value={value} onChange={e => onChange(e.target.value)} />
    </div>
  )
}

export const FeatureOff = ({ label }: { label: string }) => (
  <div className="rounded-3xl border border-amber-200/70 dark:border-amber-500/20 bg-amber-50 dark:bg-amber-500/10 p-6 text-center">
    <div className="text-3xl mb-2">🛠️</div>
    <p className="font-extrabold">{label} is temporarily unavailable</p>
    <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">This service is paused for maintenance. Please check back soon — your money stays safe in your wallet.</p>
  </div>
)
export const Card = ({ children, className = '' }: { children: React.ReactNode; className?: string }) => (
  <div className={`bg-white dark:bg-slate-900 rounded-3xl border border-slate-200/70 dark:border-slate-800 shadow-[0_2px_16px_rgba(15,23,42,0.05)] ${className}`}>{children}</div>
)
/** Button with a 44px minimum hit area at every size — pages must not
 *  shrink it with important py/h overrides; use size="sm" for compact rows
 *  (still 44px tall). `busy` keeps the label, adds a spinner, sets
 *  aria-busy and disables the button so double-submits can't fire. */
export const Btn = ({ children, onClick, variant = 'primary', size = 'md', busy = false, className = '', disabled, type, ...rest }: any) => {
  const styles: Record<string, string> = {
    primary: 'bg-gradient-to-r from-violet-600 to-indigo-600 text-white shadow-lg shadow-violet-600/25 hover:opacity-95 active:scale-[.98]',
    ghost: 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700',
    danger: 'bg-rose-600 text-white hover:bg-rose-500',
    success: 'bg-emerald-600 text-white hover:bg-emerald-500',
    outline: 'border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800',
  }
  const sizes: Record<string, string> = {
    sm: 'min-h-11 px-3 py-2 text-[13px]',
    md: 'min-h-11 px-4 py-2.5 text-sm',
    lg: 'min-h-12 px-5 py-3 text-[15px]',
  }
  return (
    <button type={type ?? 'button'} disabled={disabled || busy} aria-busy={busy || undefined} onClick={onClick} {...rest}
      className={`inline-flex items-center justify-center gap-2 rounded-2xl font-semibold transition disabled:opacity-40 disabled:pointer-events-none ${focusRingCls} ${sizes[size] ?? sizes.md} ${styles[variant] ?? styles.primary} ${className}`}>
      {busy && <Loader2 size={16} className="animate-spin shrink-0" aria-hidden="true" />}
      {children}
    </button>
  )
}
/** Icon-only button, always 44×44. `label` is required (aria-label). */
export const IconBtn = ({ label, children, className = '', ...rest }: { label: string; children: React.ReactNode; className?: string } & React.ButtonHTMLAttributes<HTMLButtonElement>) => (
  <button type="button" aria-label={label} title={rest.title ?? label} {...rest} className={`${iconBtnCls} ${className}`}>{children}</button>
)
/** Selectable chip/pill, 44px tall. Use instead of hand-rolled px-3 py-1 chips. */
export const Chip = ({ active = false, children, className = '', ...rest }: { active?: boolean; children: React.ReactNode; className?: string } & React.ButtonHTMLAttributes<HTMLButtonElement>) => (
  <button type="button" aria-pressed={rest['aria-pressed'] ?? active} {...rest}
    className={`${chipCls} ${active ? 'bg-violet-600 text-white shadow-lg shadow-violet-600/25' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'} ${className}`}>{children}</button>
)
/** Text input at 16px so iOS never auto-zooms on focus. All native
 *  props pass through (inputMode, autoCapitalize, autoCorrect,
 *  spellCheck, autoComplete, …). variant="amount" defaults to
 *  inputMode="decimal", autoComplete="off" and tabular numbers;
 *  type="number" also defaults inputMode="decimal". Email/password/
 *  amount fields default autoCapitalize="none" autoCorrect="off"
 *  spellCheck={false} unless the caller overrides them. */
export const Input = ({ label, variant, hint, error, className, ...props }: React.InputHTMLAttributes<HTMLInputElement> & { label?: string; variant?: 'amount'; hint?: string; error?: string }) => {
  const uid = useId()
  const hintId = hint || error ? `${uid}-hint` : undefined
  const noCaps = variant === 'amount' || props.type === 'email' || props.type === 'password' || props.type === 'number' || props.type === 'tel'
  return (
    <label className="block">
      {label && <span className="block text-xs font-semibold text-slate-500 dark:text-slate-400 mb-1.5 uppercase tracking-wide">{label}</span>}
      <input
        inputMode={variant === 'amount' || props.type === 'number' ? 'decimal' : undefined}
        autoComplete={variant === 'amount' ? 'off' : undefined}
        autoCapitalize={noCaps ? 'none' : undefined}
        autoCorrect={noCaps ? 'off' : undefined}
        spellCheck={noCaps ? false : undefined}
        aria-invalid={error ? true : undefined}
        aria-describedby={hintId}
        {...props}
        className={`w-full min-h-11 rounded-2xl border ${error ? 'border-rose-500' : 'border-slate-300 dark:border-slate-700'} bg-white dark:bg-slate-800/70 px-4 py-3 text-base text-slate-900 dark:text-white placeholder:text-slate-500 dark:placeholder:text-slate-400 outline-none focus:ring-2 focus:ring-violet-500 focus:border-transparent transition ${variant === 'amount' ? 'tabular-nums' : ''} ${className ?? ''}`}
      />
      {(error || hint) && <span id={hintId} className={`block text-xs mt-1.5 ${error ? 'font-semibold text-rose-600 dark:text-rose-400' : mutedCls}`}>{error ?? hint}</span>}
    </label>
  )
}
/** Small copy-to-clipboard button with a brief "Copied" state (clipboard API + fallback). */
export const CopyBtn = ({ value, label = 'Copy' }: { value: string; label?: string }) => {
  const [done, setDone] = useState(false)
  const copy = async () => {
    try { await navigator.clipboard.writeText(value) } catch {
      const ta = document.createElement('textarea'); ta.value = value; document.body.appendChild(ta); ta.select(); try { document.execCommand('copy') } catch { /* ignore */ } ta.remove()
    }
    setDone(true); setTimeout(() => setDone(false), 1600)
  }
  return (
    <button type="button" onClick={copy} aria-label={label + ': ' + value} aria-live="polite" className={`shrink-0 inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-xs font-extrabold transition active:scale-95 ${focusRingCls} ${done ? 'bg-emerald-600 text-white' : 'bg-violet-600/10 text-violet-600 dark:text-violet-400 hover:bg-violet-600/20'}`}>
      {done ? <Check size={14} /> : <Copy size={14} />} {done ? 'Copied' : label}
    </button>
  )
}
/** MAX shortcut overlaid on an amount Input (parent must be relative).
 *  44px tall hit area; give the Input className="pr-20" so typed digits
 *  never slide underneath it. */
export const MaxBtn = ({ onClick, label = 'MAX' }: { onClick: () => void; label?: string }) => (
  <button type="button" onClick={onClick} aria-label="Use maximum amount"
    className={`absolute right-1.5 bottom-[3px] z-10 inline-flex min-h-11 min-w-11 items-center justify-center px-3 rounded-xl bg-transparent text-violet-600 dark:text-violet-400 text-xs font-extrabold tracking-widest hover:bg-violet-600/10 active:scale-95 transition ${focusRingCls}`}>{label}</button>
)
export const Select = ({ label, children, className = '', ...props }: any) => (
  <label className="block">
    {label && <span className="block text-xs font-semibold text-slate-500 dark:text-slate-400 mb-1.5 uppercase tracking-wide">{label}</span>}
    <select {...props} className={`w-full min-h-11 rounded-2xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800/70 px-4 py-3 text-base text-slate-900 dark:text-white outline-none focus:ring-2 focus:ring-violet-500 focus:border-transparent ${className}`}>{children}</select>
  </label>
)
export const Badge = ({ children, tone = 'slate' }: { children: React.ReactNode; tone?: string }) => {
  const tones: Record<string, string> = {
    slate: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
    green: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-400',
    amber: 'bg-amber-100 text-amber-700 dark:bg-amber-500/15 dark:text-amber-400',
    red: 'bg-rose-100 text-rose-700 dark:bg-rose-500/15 dark:text-rose-400',
    violet: 'bg-violet-100 text-violet-700 dark:bg-violet-500/15 dark:text-violet-300',
    cyan: 'bg-cyan-100 text-cyan-700 dark:bg-cyan-500/15 dark:text-cyan-300',
  }
  return <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold capitalize ${tones[tone]}`}>{children}</span>
}
export const statusTone = (s: string) =>
  ['completed', 'approved', 'active', 'verified'].includes(s) ? 'green'
  : ['pending', 'processing', 'unverified'].includes(s) ? 'amber'
  : ['rejected', 'suspended', 'cancelled'].includes(s) ? 'red'
  : s === 'held' ? 'violet' : 'slate'

/** Accessible modal: role="dialog" + aria-modal, labelled by its title,
 *  Escape/backdrop dismiss (disable both with dismissible={false} for
 *  forced flows like PIN entry), focus is trapped inside and returned
 *  to the opener on close. Bottom-sheet on phones, centred card on
 *  sm+, capped at 88dvh with safe-area bottom padding.
 *  size: 'md' (default, unchanged sm:max-w-md) | 'sm' | 'lg'
 *  (sm:max-w-lg md:max-w-2xl) | 'xl' (sm:max-w-xl md:max-w-3xl
 *  lg:max-w-4xl) for tables/detail views on tablet/desktop.
 *  footer: pinned below a scrolling body (sticky-footer support) —
 *  pass actions there instead of at the end of children when they
 *  must stay visible; without footer the layout is exactly as before. */
export function Modal({ open, onClose, title, children, footer, size = 'md', dismissible = true, closeLabel = 'Close' }: {
  open: boolean; onClose: () => void; title: React.ReactNode; children: React.ReactNode
  footer?: React.ReactNode; size?: 'sm' | 'md' | 'lg' | 'xl'
  dismissible?: boolean; closeLabel?: string
}) {
  const sizeCls = { sm: 'sm:max-w-sm', md: 'sm:max-w-md', lg: 'sm:max-w-lg md:max-w-2xl', xl: 'sm:max-w-xl md:max-w-3xl lg:max-w-4xl' }[size]
  const panelRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const closeRef = useRef(onClose)
  const dismissRef = useRef(dismissible)
  useBodyScrollLock(open)
  useEffect(() => { closeRef.current = onClose; dismissRef.current = dismissible })
  useEffect(() => {
    if (!open) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    // Move focus inside: first focusable element, else the panel itself.
    const panel = panelRef.current
    const focusables = () => panel
      ? Array.from(panel.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')).filter(el => el.offsetParent !== null || el === document.activeElement)
      : []
    ;(focusables()[0] ?? panel)?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && dismissRef.current) { e.stopPropagation(); closeRef.current() }
      if (e.key !== 'Tab') return
      const els = focusables()
      if (!els.length) { e.preventDefault(); panel?.focus(); return }
      const first = els[0], last = els[els.length - 1]
      if (!panel?.contains(document.activeElement)) { e.preventDefault(); (e.shiftKey ? last : first).focus() }
      else if (e.shiftKey && (document.activeElement === first || document.activeElement === panel)) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      opener?.focus?.()
    }
  }, [open])
  if (!open) return null
  // Portal to <body>: the modal is always positioned against the viewport,
  // never against a (possibly transformed/animated) page container.
  return createPortal(
    <div className="fixed inset-0 z-[80] flex items-end sm:items-center justify-center sm:p-4">
      <div className="absolute inset-0 bg-slate-950/60 backdrop-blur-sm" onClick={dismissible ? onClose : undefined} aria-hidden="true" />
      <div ref={panelRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={titleId}
        className={`nw-modal-panel anim-pop relative w-full ${sizeCls} max-h-[88dvh] rounded-t-3xl sm:rounded-3xl bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-2xl outline-none ${footer ? 'flex flex-col overflow-hidden' : 'overflow-y-auto overscroll-contain px-5 pt-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:pb-5'}`}>
        <div className={`flex items-center justify-between gap-3 ${footer ? 'shrink-0 px-5 pt-5 pb-3' : 'mb-4'}`}>
          <h3 id={titleId} className="text-lg font-bold text-slate-900 dark:text-white min-w-0">{title}</h3>
          {dismissible && (
            <button type="button" onClick={onClose} aria-label={closeLabel} className={`${iconBtnCls} bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200`}><X size={18} /></button>
          )}
        </div>
        {footer ? (
          <>
            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-5 pb-4">{children}</div>
            <div className="shrink-0 border-t border-slate-200/70 dark:border-slate-800 bg-white dark:bg-slate-900 px-5 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:pb-4">{footer}</div>
          </>
        ) : children}
      </div>
    </div>, document.body)
}
/** Uniform modal interior pieces — every modal in the app uses these so they all look the same. */
export const ModalDesc = ({ children }: { children: React.ReactNode }) => (
  <p className="text-sm text-slate-500 dark:text-slate-400 leading-relaxed mb-4">{children}</p>
)
/** Round direction icon for transaction rows: green down-left = money in, red up-right = money out, violet = swap. */
export const TxDirIcon = ({ dir }: { dir: 'in' | 'out' | 'neutral' }) => (
  dir === 'in'
    ? <span className="w-9 h-9 rounded-full bg-emerald-100 dark:bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0"><ArrowDownLeft size={17} /></span>
    : dir === 'out'
      ? <span className="w-9 h-9 rounded-full bg-rose-100 dark:bg-rose-500/15 text-rose-600 dark:text-rose-400 flex items-center justify-center shrink-0"><ArrowUpRight size={17} /></span>
      : <span className="w-9 h-9 rounded-full bg-violet-100 dark:bg-violet-500/15 text-violet-600 dark:text-violet-400 flex items-center justify-center shrink-0"><ArrowLeftRight size={17} /></span>
)
export const ModalRow = ({ children, active = false, onClick }: { children: React.ReactNode; active?: boolean; onClick?: () => void }) => {
  const cls = `rounded-2xl border-2 px-4 py-3.5 min-h-11 ${active ? 'border-violet-500 bg-violet-50 dark:bg-violet-500/10' : 'border-slate-200/80 dark:border-slate-700/70 bg-slate-50/60 dark:bg-slate-800/50'}`
  // Clickable rows are real buttons (44px+, keyboard-focusable), not divs.
  return onClick
    ? <button type="button" onClick={onClick} aria-pressed={active} className={`${cls} block w-full text-left transition active:scale-[.99] ${focusRingCls}`}>{children}</button>
    : <div className={cls}>{children}</div>
}
/** Modal action stack. sticky pins it to the panel bottom while the
 *  body scrolls (prefer Modal's footer prop for new code; this is for
 *  existing children-embedded actions). Default unchanged. */
export const ModalActions = ({ children, sticky = false }: { children: React.ReactNode; sticky?: boolean }) => (
  <div className={sticky
    ? 'sticky bottom-0 z-10 -mx-5 mt-5 flex flex-col gap-2 border-t border-slate-200/70 dark:border-slate-800 bg-white dark:bg-slate-900 px-5 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:pb-4 -mb-[max(1.25rem,env(safe-area-inset-bottom))] sm:-mb-5'
    : 'flex flex-col gap-2 mt-5'}>{children}</div>
)
/** Confirmation dialog. variant="danger" (or danger) renders a rose
 *  icon + danger confirm button for destructive actions. If onConfirm
 *  returns a promise the dialog stays open with a busy confirm button
 *  until it settles (and stays open on rejection so the user can retry);
 *  synchronous handlers close immediately, as before. */
export function Confirm({ open, onClose, onConfirm, title, body, confirmLabel = 'Confirm', cancelLabel = 'Cancel', variant, danger = false, busy: busyProp = false }: any) {
  const [busy, setBusy] = useState(false)
  const isDanger = danger || variant === 'danger'
  const isBusy = busy || busyProp
  const run = async () => {
    if (isBusy) return
    setBusy(true)
    try { await onConfirm(); onClose() }
    catch { /* caller surfaces the error (toast); keep dialog open */ }
    finally { setBusy(false) }
  }
  return (
    <Modal open={open} onClose={onClose} title={title} dismissible={!isBusy}>
      <div className="flex gap-3 items-start">
        <div className={`p-2.5 rounded-2xl shrink-0 ${isDanger ? 'bg-rose-100 dark:bg-rose-500/15 text-rose-600 dark:text-rose-400' : 'bg-amber-100 dark:bg-amber-500/15 text-amber-600 dark:text-amber-400'}`}><AlertTriangle size={20} /></div>
        <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">{body}</p>
      </div>
      <div className="flex gap-3 mt-5">
        <Btn variant="ghost" className="flex-1" disabled={isBusy} onClick={onClose}>{cancelLabel}</Btn>
        <Btn variant={isDanger ? 'danger' : 'primary'} busy={isBusy} className="flex-1" onClick={run}>{confirmLabel}</Btn>
      </div>
    </Modal>
  )
}
/** Attractive box PIN/OTP entry: tap the boxes and type — filled boxes
 *  light up one by one. `length` 4 = PIN, 6 = email OTP (digits shown).
 *  Box size/gap use clamp() so 6 boxes fit a 360px phone inside card
 *  padding (6×44 + 5×8 = 304px) and shrink further on narrower screens
 *  instead of overflowing. */
export const PinBoxes = ({ value, onChange, label, onEnter, shake = false, length = 4, showDigits = false, autoFocus = false }: { value: string; onChange: (v: string) => void; label?: string; onEnter?: () => void; shake?: boolean; length?: number; showDigits?: boolean; autoFocus?: boolean }) => (
  <div>
    {label && <span className="block text-xs font-semibold text-slate-500 dark:text-slate-400 mb-2 uppercase tracking-wide text-center">{label}</span>}
    <label className={`relative block cursor-text ${shake ? 'animate-[nw-shake_.35s_ease]' : ''}`}>
      <span className="flex justify-center gap-[clamp(0.375rem,2vw,0.625rem)] max-w-full">
        {Array.from({ length }).map((_, i) => (
          <span key={i} aria-hidden="true" className={`${length > 4 ? 'w-[clamp(2.5rem,12.5vw,2.75rem)] h-[clamp(2.75rem,13.5vw,3rem)] text-lg' : 'w-[clamp(3rem,15vw,3.5rem)] h-[clamp(3rem,15vw,3.5rem)]'} shrink rounded-2xl border-2 flex items-center justify-center transition-all font-extrabold tabular-nums text-slate-800 dark:text-slate-100 ${value.length === i ? 'border-violet-500 ring-4 ring-violet-500/15 scale-[1.03]' : value.length > i ? 'border-violet-500 bg-violet-50 dark:bg-violet-500/10' : 'border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800/70'}`}>
            {value.length > i && (showDigits ? value[i] : <span className="w-3.5 h-3.5 rounded-full bg-gradient-to-br from-violet-600 to-cyan-500" />)}
          </span>
        ))}
      </span>
      <input type={showDigits ? 'text' : 'password'} inputMode="numeric" autoComplete={showDigits ? 'one-time-code' : 'off'} autoCapitalize="none" autoCorrect="off" spellCheck={false} autoFocus={autoFocus} maxLength={length} value={value} aria-label={label ?? (showDigits ? 'One-time code' : 'PIN')}
        onChange={e => onChange(e.target.value.replace(/\D/g, '').slice(0, length))}
        onKeyDown={e => e.key === 'Enter' && onEnter?.()}
        className="absolute inset-0 w-full h-full opacity-0 cursor-text text-base" />
    </label>
    <span className="flex justify-center gap-1.5 mt-3" aria-hidden="true">
      {Array.from({ length }).map((_, i) => <span key={i} className={`h-1.5 rounded-full transition-all ${value.length > i ? 'w-6 bg-gradient-to-r from-violet-600 to-cyan-500' : 'w-3 bg-slate-200 dark:bg-slate-700'}`} />)}
    </span>
  </div>
)
/** Email-OTP preset of PinBoxes: 6 boxes, digits visible, one-time-code autofill. */
export const OtpBoxes = (props: Omit<Parameters<typeof PinBoxes>[0], 'length' | 'showDigits'> & { length?: number }) => (
  <PinBoxes length={6} showDigits {...props} />
)
/** On-screen numeric keypad for the lock screen — big, thumb-friendly keys.
 * Fluid: key height/digit size scale with viewport height (dvh clamps), so
 * tall phones get bigger keys instead of a dead gap and small phones still
 * fit one screen. 568px→41px keys, 844px→61px, 915px→66px, capped 80px. */
export const PinPad = ({ onDigit, onBackspace, leftCell }: { onDigit: (d: string) => void; onBackspace: () => void; leftCell?: React.ReactNode }) => {
  const letters: Record<string, string> = { '2': 'ABC', '3': 'DEF', '4': 'GHI', '5': 'JKL', '6': 'MNO', '7': 'PQRS', '8': 'TUV', '9': 'WXYZ' }
  const keyCls = "h-[clamp(2.5rem,7.2dvh,5rem)] rounded-2xl bg-gradient-to-b from-white to-slate-100 dark:from-slate-800 dark:to-slate-900 border border-slate-200/90 dark:border-slate-700/70 shadow-[0_2px_10px_rgba(15,23,42,0.08)] active:scale-95 active:border-violet-400 active:shadow-[0_0_0_4px_rgba(139,92,246,0.15)] transition flex flex-col items-center justify-center leading-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:focus-visible:ring-offset-slate-950"
  const digitCls = "text-[clamp(1.125rem,2.8dvh,1.75rem)] font-extrabold text-slate-800 dark:text-slate-100"
  return (
    <div className="grid grid-cols-3 gap-[clamp(0.375rem,1.2dvh,0.75rem)] w-full max-w-[min(21rem,100%)] mx-auto">
      {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map(d => (
        <button key={d} type="button" onClick={() => onDigit(d)} className={keyCls}>
          <span className={digitCls}>{d}</span>
          {letters[d] && <span className="text-[clamp(0.625rem,1.4dvh,0.75rem)] font-bold tracking-[.14em] text-slate-500 dark:text-slate-400 mt-0.5">{letters[d]}</span>}
        </button>
      ))}
      <span className="h-[clamp(2.5rem,7.2dvh,5rem)] flex items-center justify-center">{leftCell}</span>
      <button type="button" onClick={() => onDigit('0')} className={keyCls}><span className={digitCls}>0</span></button>
      <button type="button" aria-label="Delete last digit" onClick={onBackspace} className="h-[clamp(2.5rem,7.2dvh,5rem)] min-w-11 rounded-2xl text-slate-500 dark:text-slate-400 text-[clamp(1.125rem,2.8dvh,1.75rem)] font-bold active:scale-95 transition flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500">⌫</button>
    </div>
  )
}
export const PinField = ({ pin, setPin }: { pin: string; setPin: (v: string) => void }) => {
  const { t } = useApp()
  return (
    <Input label={t('transaction_pin')} type="password" inputMode="numeric" autoComplete="off" maxLength={4} placeholder="••••" value={pin}
      onChange={e => setPin(e.target.value.replace(/\D/g, '').slice(0, 4))} />
  )
}
export const COIN_LOGOS: Record<string, { glyph: string; bg: string }> = {
  BTC: { glyph: '₿', bg: '#f7931a' }, ETH: { glyph: 'Ξ', bg: '#627eea' },
  USDT: { glyph: '₮', bg: '#26a17b' }, BNB: { glyph: '◆', bg: '#f0b90b' },
  SOL: { glyph: '◎', bg: '#9945ff' }, XRP: { glyph: '✕', bg: '#25a4e9' },
  NOVA: { glyph: 'N', bg: '#7c3aed' },
}
export function NewsLogo({ coin, category, size = 64 }: { coin?: string; category?: string; size?: number }) {
  const key = coin ?? ({ Bitcoin: 'BTC', Ethereum: 'ETH' } as any)[category ?? ''] ?? 'NOVA'
  const logo = COIN_LOGOS[key] ?? COIN_LOGOS.NOVA
  return (
    <div className="shrink-0 rounded-full flex items-center justify-center text-white font-extrabold shadow-lg ring-4 ring-white/40 dark:ring-white/10"
      style={{ width: size, height: size, background: `linear-gradient(135deg, ${logo.bg}, ${logo.bg}bb)`, fontSize: size * 0.44 }}>{logo.glyph}</div>
  )
}
export const Avatar = ({ name, size = 40, photo }: { name: string; size?: number; photo?: string }) => (
  photo
    ? <img loading="lazy" decoding="async" src={photo} alt={name} className="shrink-0 rounded-full object-cover" style={{ width: size, height: size }} />
    : <div className={`shrink-0 rounded-full bg-gradient-to-br ${gradientFor(name)} text-white flex items-center justify-center font-bold`} style={{ width: size, height: size, fontSize: size * 0.36 }}>{initials(name)}</div>
)
export const Empty = ({ title, body }: { title: string; body?: string }) => (
  <div className="py-10 md:py-14 text-center">
    <div className="text-4xl mb-2">🗂️</div>
    <p className="font-semibold text-slate-700 dark:text-slate-200">{title}</p>
    {body && <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">{body}</p>}
  </div>
)
export const SkeletonRows = ({ n = 4 }: { n?: number }) => (
  <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3" role="status" aria-busy="true" aria-label="Loading">
    {Array.from({ length: n }).map((_, i) => <div key={i} aria-hidden="true" className="skeleton h-16 rounded-2xl" />)}
  </div>
)
/** Toast stack sits below the 64px app header (plus safe-area inset)
 *  so it never covers header actions, and announces politely to
 *  screen readers (errors assertively via role="alert"). */
export function Toasts() {
  const { toasts, dismissToast } = useApp()
  return (
    <div aria-live="polite" aria-atomic="false"
      className="fixed top-[calc(env(safe-area-inset-top)+4.75rem)] md:top-[calc(env(safe-area-inset-top)+5.5rem)] left-1/2 -translate-x-1/2 sm:left-auto sm:translate-x-0 sm:right-4 md:right-6 z-[100] w-[calc(100%-2rem)] sm:w-96 md:w-[26rem] max-w-[calc(100vw-2rem)] space-y-2 pointer-events-none">
      {toasts.map(t => (
        <div key={t.id} role={t.kind === 'error' ? 'alert' : 'status'} className="anim-fade-up pointer-events-auto flex gap-3 rounded-2xl bg-slate-900/85 dark:bg-white/90 text-white dark:text-slate-900 p-3.5 shadow-2xl backdrop-blur-md border border-white/15 dark:border-slate-900/10">
          {t.kind === 'success' ? <CheckCircle2 className="text-emerald-400 dark:text-emerald-600 shrink-0 mt-0.5" size={20} /> : t.kind === 'error' ? <XCircle className="text-rose-400 dark:text-rose-600 shrink-0 mt-0.5" size={20} /> : <Info className="text-cyan-400 dark:text-cyan-600 shrink-0 mt-0.5" size={20} />}
          <div className="flex-1 min-w-0 py-0.5"><p className="text-sm font-bold">{t.title}</p>{t.body && <p className="text-xs opacity-85 mt-0.5">{t.body}</p>}</div>
          <button type="button" onClick={() => dismissToast(t.id)} aria-label="Dismiss notification"
            className={`-mr-2 -mt-2 shrink-0 self-start inline-flex h-11 w-11 min-h-11 min-w-11 items-center justify-center rounded-full opacity-70 hover:opacity-100 transition ${focusRingCls}`}><X size={18} /></button>
        </div>
      ))}
    </div>
  )
}
export function useConfirm() {
  const [state, setState] = useState<any>(null)
  return {
    confirm: (cfg: any) => setState(cfg),
    el: state ? <Confirm open {...state} onClose={() => setState(null)} onConfirm={() => state.onConfirm()} /> : null,
  }
}

/* ---------- Multi-step wizard chrome (v2.45) ---------- */
export function StepBar({ steps, current }: { steps: string[]; current: number }) {
  return (
    <div className="mb-5">
      <div className="flex items-start gap-1.5 md:gap-3">
        {steps.map((label, i) => (
          <div key={label} className="flex-1 min-w-0">
            <div className={`h-1.5 rounded-full ${i <= current ? 'bg-gradient-to-r from-violet-500 to-cyan-500' : 'bg-slate-200 dark:bg-slate-800'}`} />
            <p className={`text-[11px] md:text-xs font-bold mt-1.5 truncate ${i === current ? 'text-violet-600 dark:text-violet-400' : 'text-slate-500 dark:text-slate-400'}`}>{i < current ? '✓ ' : ''}{label}</p>
          </div>
        ))}
      </div>
      <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">Step {current + 1} of {steps.length}</p>
    </div>
  )
}
export function WizardNav({ onBack, onNext, nextLabel = 'Continue', nextDisabled, nextBusy = false, backLabel = 'Back' }: { onBack?: () => void; onNext: () => void; nextLabel?: string; nextDisabled?: boolean; nextBusy?: boolean; backLabel?: string }) {
  return (
    <div className="nw-form-col flex gap-2 pt-1">
      {onBack && <Btn variant="outline" size="lg" className="px-5" disabled={nextBusy} onClick={onBack}>{backLabel}</Btn>}
      <Btn size="lg" className="flex-1" disabled={nextDisabled} busy={nextBusy} onClick={onNext}>{nextLabel}</Btn>
    </div>
  )
}
export function CheckLine({ ok, warn, children }: { ok?: boolean; warn?: boolean; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2.5 text-sm">
      <span className={`mt-0.5 w-5 h-5 rounded-full flex items-center justify-center text-[11px] font-extrabold shrink-0 ${ok ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-400' : warn ? 'bg-amber-100 text-amber-700 dark:bg-amber-500/15 dark:text-amber-400' : 'bg-rose-100 text-rose-700 dark:bg-rose-500/15 dark:text-rose-400'}`}>{ok ? '✓' : warn ? '!' : '✕'}</span>
      <span className="flex-1 leading-snug">{children}</span>
    </div>
  )
}
