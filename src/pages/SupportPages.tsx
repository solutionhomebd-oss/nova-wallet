import { Fragment, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { ArrowLeft, BookOpen, Headset, Plus, Check, Info, KeyRound, Loader2, Lock, Mail, MoreVertical, ShieldCheck, ThumbsDown, ThumbsUp, Trash2 } from 'lucide-react'
import { useApp } from '../lib/store'
import { apiGet, apiPost } from '../lib/api'
import { Avatar, Badge, Btn, Card, Empty, MsgTicks, OtpBoxes } from '../components/ui'
import LogoLoader from '../components/LogoLoader'
import { fmtDateLocale, fmtTimeLocale, humanLabel, isNonLatinLang } from '../lib/i18n'
import type { SupportTicket } from '../lib/types'

// Fixed support subjects — users pick from this list only (no typing);
// "Others" stays last, as the owner asked.
export const SUPPORT_SUBJECTS = [
  'Account & Login', 'KYC & Verification', 'Deposit / Add Money', 'Withdrawal / Cash Out',
  'Send Money / Transfer', 'Crypto Buy, Sell & Swap', 'Loan', 'Earn, Staking & Rewards',
  'Referral', 'Level Upgrade', 'Transaction Problem', 'Fees & Limits', 'Security Concern',
  'App Problem / Bug', 'Feedback & Suggestion', 'Others',
]

const statusBadge = (t: (k: string) => string, st: string) => <Badge tone={st === 'pending' ? 'amber' : st === 'processing' ? 'violet' : 'green'}>{humanLabel(t, 'st', st)}</Badge>

// The PIN card works like a scratch card on the user's side: the PIN
// stays masked until the user taps, and it hides itself again after
// 10 seconds. Admins always see **** (the server never sends them the
// real PIN in the first place).
function PinCard({ messageId, ticketId, pinAvailable, selfFrom }: { messageId: string; ticketId: string; pinAvailable?: boolean; selfFrom: 'user' | 'admin' }) {
  const { t, lang } = useApp()
  const [pin, setPin] = useState<string | null>(null)
  const [spent, setSpent] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!pin) return
    const id = window.setTimeout(() => { setPin(null); setSpent(true) }, 10000)
    return () => window.clearTimeout(id)
  }, [pin])
  if (selfFrom === 'admin') return (
    <div className="flex justify-center px-2 shrink-0">
      <div className="text-center px-5 py-3.5 rounded-3xl bg-slate-300/75 dark:bg-slate-600/75 text-slate-700 dark:text-slate-100 max-w-[86%]">
        <p className={`text-[11px] font-extrabold ${isNonLatinLang(lang) ? '' : 'uppercase tracking-wide'} opacity-90 flex items-center justify-center gap-1.5`}><Lock size={13} aria-hidden /> Transaction PIN sent to the user</p>
        <p className="text-2xl font-extrabold tracking-[0.35em] mt-1">****</p>
        <p className="text-[11px] font-semibold leading-relaxed mt-1.5 opacity-90">Hidden for privacy — only the user can see their PIN.</p>
      </div>
    </div>
  )
  const isSpent = spent || !pinAvailable
  const reveal = async () => {
    if (busy || pin || isSpent) return
    setBusy(true)
    try {
      const r: any = await apiPost('/v1/tickets/pin-reveal', { ticketId, messageId })
      if (r?.pin) setPin(String(r.pin))
      else setSpent(true)
    } catch { setSpent(true) }
    setBusy(false)
  }
  return (
    <div className="flex justify-center px-2 shrink-0">
      <button onClick={reveal} className="text-center px-5 py-3.5 rounded-3xl bg-slate-300/75 dark:bg-slate-600/75 text-slate-700 dark:text-slate-100 max-w-[86%]">
        <p className={`text-[11px] font-extrabold ${isNonLatinLang(lang) ? '' : 'uppercase tracking-wide'} opacity-90 flex items-center justify-center gap-1.5`}><Lock size={13} aria-hidden /> {t('pin_title')}</p>
        <p className="text-2xl font-extrabold tracking-[0.35em] mt-1">{pin ?? '****'}</p>
        <p className="text-[11px] font-bold leading-relaxed mt-1.5 text-violet-700 dark:text-violet-300">{busy ? '…' : pin ? t('pin_hint_shown') : isSpent ? t('pin_spent') : t('pin_hint_hidden')}</p>
        <p className="text-[11px] font-semibold leading-relaxed mt-1 opacity-90">{t('pin_note')}</p>
      </button>
    </div>
  )
}

// One message list for both chat pages. System messages (verification
// prompts and results) sit centred at ~75% opacity, as the owner asked;
// regular bubbles keep the WhatsApp-style layout with read ticks.
function ChatMessages({ tk, selfFrom, otherName }: { tk: SupportTicket; selfFrom: 'user' | 'admin'; otherName: string }) {
  const { t, lang } = useApp()
  const dayLabel = (iso: string) => {
    const d = new Date(iso); const now = new Date()
    const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
    if (sameDay(d, now)) return t('today_word')
    const y = new Date(now); y.setDate(now.getDate() - 1)
    return sameDay(d, y) ? t('yesterday_word') : fmtDateLocale(iso, lang)
  }
  let lastDay = ''
  return (
    <>
      {tk.messages.map(m => {
        const day = dayLabel(m.at)
        const sep = day !== lastDay ? (lastDay = day, (
          <div key={'sep-' + m.id} className="flex justify-center py-1 shrink-0" aria-hidden>
            <span className="text-[11px] font-bold px-3 py-1 rounded-full bg-slate-200/80 dark:bg-slate-700/70 text-slate-600 dark:text-slate-200">{day}</span>
          </div>
        )) : null
        const body = (() => {
        if (m.from === 'system' && m.text.startsWith('PINSECURE::')) return <PinCard key={m.id} messageId={m.id} ticketId={tk.id} pinAvailable={m.pinAvailable} selfFrom={selfFrom} />
        if (m.from === 'system') return (
          <div key={m.id} className="flex justify-center px-2 shrink-0">
            <p className="text-center text-xs font-semibold leading-relaxed px-4 py-2 rounded-2xl bg-slate-300/75 dark:bg-slate-600/75 text-slate-700 dark:text-slate-100 max-w-[86%]">{m.text}</p>
          </div>
        )
        const mine = m.from === selfFrom
        return (
          <div key={m.id} className={`flex shrink-0 ${mine ? 'justify-end' : 'justify-start'}`}>
            <div className={`max-w-[82%] min-w-0 px-3.5 py-2.5 rounded-2xl text-sm ${mine ? 'bg-violet-600 text-white rounded-br-md' : 'bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-700/60 rounded-bl-md'}`}>
              {!mine && <p className="text-[10px] font-extrabold text-violet-500 mb-0.5">{m.from === 'admin' ? t('chat_team') : otherName}</p>}
              <p className="whitespace-pre-wrap break-words">{m.text}</p>
              <p className={`text-[10px] font-semibold mt-1 ${mine ? 'text-violet-100' : 'text-slate-500 dark:text-slate-400'}`}>
                {fmtTimeLocale(m.at, lang)}
                {mine && (m.pending
                  ? <span className="ml-1.5 font-bold">{t('sending_word')}</span>
                  : <MsgTicks at={m.at} readAt={selfFrom === 'user' ? tk.adminReadAt : tk.userReadAt} fetchedAt={selfFrom === 'user' ? tk.adminFetchedAt : tk.userFetchedAt} label />)}
                {!mine && m.from === 'user' && <MsgTicks at={m.at} readAt={tk.adminReadAt} fetchedAt={tk.adminFetchedAt} tone="dark" label />}
              </p>
            </div>
          </div>
        )
        })()
        return <Fragment key={m.id}>{sep}{body}</Fragment>
      })}
    </>
  )
}

// Shared send behaviour: optimistic bubble from the store, an 800ms
// minimum spinner, and the spinner clears as soon as the store confirms.
function useChatSend(tk: SupportTicket | undefined, as: 'user' | 'admin') {
  const { replyTicket } = useApp()
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const startRef = useRef(0)
  useEffect(() => {
    if (!sending || !tk) return
    if (tk.messages.some(m => m.from === as && m.pending)) return
    const id = window.setTimeout(() => setSending(false), Math.max(0, 250 - (Date.now() - startRef.current)))
    return () => window.clearTimeout(id)
  }, [sending, tk, as])
  const send = () => {
    if (!tk || !text.trim() || sending) return
    const t0 = Date.now(); startRef.current = t0; setSending(true)
    void replyTicket(tk.id, text, as).finally(() => window.setTimeout(() => setSending(false), Math.max(0, 250 - (Date.now() - t0))))
    setText('')
  }
  return { text, setText, sending, send }
}

function useScrollToBottom(dep: unknown) {
  const ref = useRef<HTMLDivElement | null>(null)
  useEffect(() => { if (ref.current) ref.current.scrollTop = ref.current.scrollHeight }, [dep])
  return ref
}

/* 16px autogrowing composer (16px stops iOS focus zoom); Enter sends,
   Shift+Enter adds a line. Height follows content up to ~5 lines. */
function Composer({ value, onChange, onSend, placeholder, label }: { value: string; onChange: (v: string) => void; onSend?: () => void; placeholder?: string; label?: string }) {
  const ref = useRef<HTMLTextAreaElement | null>(null)
  useEffect(() => {
    const el = ref.current; if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, 132) + 'px'
  }, [value])
  return (
    <textarea ref={ref} value={value} rows={1} aria-label={label ?? placeholder}
      onChange={e => onChange(e.target.value)}
      onKeyDown={e => { if (onSend && e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); onSend() } }}
      placeholder={placeholder}
      className="flex-1 min-w-0 w-full resize-none overflow-y-auto rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-4 py-3 text-base font-medium outline-none focus:border-violet-400" />
  )
}

/* ---------------- User: ticket list + new chat ---------------- */

export function SupportListPage() {
  const { db, user, addTicket, toast, t, lang } = useApp()
  const navigate = useNavigate()
  const [form, setForm] = useState({ subject: '', message: '' })
  const [starting, setStarting] = useState(false)
  const [showNew, setShowNew] = useState(false)
  if (!user) return null
  const mine = db.tickets.filter(x => x.userId === user.id).slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const start = async () => {
    if (starting) return
    if (!form.subject) return toast({ kind: 'error', title: 'Select a subject' })
    if (!form.message.trim()) return toast({ kind: 'error', title: 'Write your message' })
    setStarting(true)
    const before = new Set(mine.map(x => x.id))
    const err = await addTicket(form.subject.trim(), form.message.trim())
    setStarting(false)
    if (err) return toast({ kind: 'error', title: err })
    setForm({ subject: '', message: '' }); setShowNew(false)
    toast({ kind: 'success', title: 'Support chat started', body: 'Status: Pending — we usually reply within 1 hour.' })
    // Jump straight into the new conversation when it lands in state.
    window.setTimeout(() => {
      const fresh = db.tickets.filter(x => x.userId === user.id && !before.has(x.id)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
      if (fresh) navigate('/support/' + fresh.id)
    }, 600)
  }
  const unreadOf = (x: SupportTicket) => x.messages.filter(m => m.from === 'admin' && m.at > (x.userReadAt ?? '')).length
  return (
    <div>
      <div className="flex items-center gap-3 mb-4">
        <button onClick={() => navigate('/profile')} aria-label={t('back_word')} className="w-11 h-11 rounded-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center shrink-0"><ArrowLeft size={17} /></button>
        <div className="flex-1 min-w-0">
          <h1 className="font-extrabold text-lg leading-tight">{t('p_support')}</h1>
          <p className="text-xs font-semibold text-slate-500 dark:text-slate-400">{t('support_reply_time')}</p>
        </div>
        <Btn className="min-h-11 px-4 shrink-0" onClick={() => setShowNew(v => !v)}><Plus size={16} aria-hidden /> {t('chat_new')}</Btn>
      </div>
      {showNew && (
        <Card className="p-5 mb-5 anim-fade-up">
          <p className="font-extrabold text-sm mb-3">{t('chat_new')}</p>
          <div className="space-y-4">
            <div>
              <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1.5">{t('subject_word')}</label>
              <select value={form.subject} aria-label={t('subject_word')} onChange={e => setForm(x => ({ ...x, subject: e.target.value }))} className="w-full min-h-11 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-4 py-3 text-base font-medium outline-none focus:border-violet-400">
                <option value="" disabled>{t('select_subject')}</option>
                {SUPPORT_SUBJECTS.map(x => <option key={x} value={x}>{x}</option>)}
              </select>
            </div>
            <div><span className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1.5">{t('message_word')}</span><Composer value={form.message} onChange={v => setForm(x => ({ ...x, message: v }))} placeholder={t('chat_placeholder')} label={t('message_word')} /></div>
            <Btn className="w-full py-3.5 min-h-11" busy={starting} disabled={starting} onClick={start}>{t('chat_start')}</Btn>
          </div>
        </Card>
      )}
      {mine.length === 0 ? (
        <Card className="p-6 text-center">
          <span className="mx-auto mb-3 w-14 h-14 rounded-full bg-violet-100 dark:bg-violet-500/15 text-violet-600 dark:text-violet-300 flex items-center justify-center"><Headset size={26} aria-hidden /></span>
          <Empty title={t('support_empty_title')} body={t('support_empty_body')} />
          {!showNew && <Btn className="mt-4 min-h-11 px-5" onClick={() => setShowNew(true)}><Plus size={16} aria-hidden /> {t('chat_new')}</Btn>}
        </Card>
      ) : (
        <div className="rounded-3xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-700/60 overflow-hidden divide-y divide-slate-100 dark:divide-slate-800">
          {mine.map(x => {
            const last = x.messages[x.messages.length - 1]
            const unread = unreadOf(x)
            return (
              <button key={x.id} onClick={() => navigate('/support/' + x.id)} className="w-full text-left flex items-center gap-3 px-4 py-3.5 min-h-11 hover:bg-slate-50 dark:hover:bg-slate-800/60 active:bg-slate-100 dark:active:bg-slate-800">
                <span className="w-11 h-11 rounded-full bg-violet-600 text-white flex items-center justify-center shrink-0"><Headset size={19} aria-hidden /></span>
                <span className="flex-1 min-w-0">
                  <span className="flex items-center gap-2">
                    <span className={`flex-1 min-w-0 truncate text-sm ${unread ? 'font-extrabold' : 'font-bold'}`}>{x.subject}</span>
                    <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 shrink-0">{fmtDateLocale(x.updatedAt, lang, true)}</span>
                  </span>
                  <span className="flex items-center gap-2 mt-0.5">
                    <span className={`flex-1 min-w-0 truncate text-xs ${unread ? 'font-bold text-slate-700 dark:text-slate-200' : 'font-semibold text-slate-500 dark:text-slate-400'}`}>
                      {last ? (last.from === 'user' ? t('you_word') + ': ' : last.from === 'admin' ? t('chat_team') + ': ' : '') + last.text.replace(/\s+/g, ' ') : ''}
                    </span>
                    {unread > 0 && <span className="min-w-5 h-5 px-1 rounded-full bg-rose-500 text-white text-[11px] font-extrabold flex items-center justify-center shrink-0">{unread}</span>}
                    {statusBadge(t, x.status)}
                  </span>
                </span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

/* iOS keyboard: 100dvh does not shrink when the keyboard opens (the
   visual viewport does), so track it and size the chat to what is
   actually visible; null when no keyboard is up (CSS dvh rules). */
function useKeyboardViewportH() {
  const [h, setH] = useState<number | null>(null)
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const on = () => setH(window.innerHeight - vv.height > 80 ? vv.height : null)
    on()
    vv.addEventListener('resize', on)
    return () => vv.removeEventListener('resize', on)
  }, [])
  return h
}

/* ---------------- User: full-page chat ---------------- */

export function SupportChatPage() {
  const { db, user, markTicketRead, replyTicket, t } = useApp()
  const navigate = useNavigate()
  const { ticketId } = useParams()
  const tk = user ? db.tickets.find(x => x.id === ticketId && x.userId === user.id) : undefined
  const { text, setText, sending, send } = useChatSend(tk, 'user')
  const kbH = useKeyboardViewportH()
  const scrollRef = useScrollToBottom((tk?.messages.length ?? 0) + ':' + (tk?.verifyStatus ?? '') + ':' + (kbH ?? ''))
  const [code, setCode] = useState('')
  const [codeBusy, setCodeBusy] = useState(false)
  const submitCode = (v: string) => {
    if (!tk || v.length !== 6 || codeBusy) return
    setCodeBusy(true)
    void replyTicket(tk.id, v, 'user').finally(() => { setCodeBusy(false); setCode('') })
  }
  useEffect(() => { if (ticketId) void markTicketRead(ticketId, false) }, [ticketId])
  if (!user) return null
  return (
    <div style={kbH ? { height: Math.max(220, kbH - 152) } : undefined}
      className="flex flex-col h-[calc(100dvh-9.5rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] -mb-11 md:h-[calc(100dvh-10.75rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] md:-mb-9 lg:h-[calc(100dvh-9rem-env(safe-area-inset-top))] lg:mb-0 min-h-[220px]">
      <div className="flex items-center gap-3 mb-3 shrink-0">
        <button onClick={() => navigate('/support')} aria-label={t('back_word')} className="w-11 h-11 rounded-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center shrink-0"><ArrowLeft size={17} /></button>
        <span className="w-10 h-10 rounded-full bg-violet-600 text-white flex items-center justify-center shrink-0"><Headset size={18} aria-hidden /></span>
        <div className="flex-1 min-w-0">
          <h1 className="font-extrabold text-sm truncate">{tk?.subject ?? t('support_chat')}</h1>
          <p className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 truncate">{t('chat_team')} · {t('support_reply_time')}</p>
        </div>
        {tk?.verifyStatus === 'verified' && <Badge tone="green"><Check size={12} aria-hidden /> {t('verified')}</Badge>}
        {tk && statusBadge(t, tk.status)}
      </div>
      {!tk ? (
        <Card className="p-6"><Empty title={t('chat_not_available')} body="This conversation may have been deleted, or it belongs to another account." /></Card>
      ) : (
        <>
          <div ref={scrollRef} role="log" aria-live="polite" aria-label={t('new_messages')} className="flex-1 min-h-0 overflow-y-auto rounded-3xl bg-slate-50 dark:bg-slate-800/60 p-3.5 flex flex-col gap-2.5 mb-3">
            <ChatMessages tk={tk} selfFrom="user" otherName="Support" />
          </div>
          {tk.status === 'resolved' ? (
            <div className="shrink-0">
              {tk.ratingAsked && !tk.rating ? (
                <div className="flex items-center gap-2 bg-violet-50 dark:bg-violet-500/10 rounded-2xl px-3.5 py-3 mb-2">
                  <p className="flex-1 text-xs font-bold">{t('how_was_support')}</p>
                  <button onClick={() => void replyTicket(tk.id, '👍', 'user')} aria-label="Good" className="w-11 h-11 rounded-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-emerald-600"><ThumbsUp size={18} aria-hidden /></button>
                  <button onClick={() => void replyTicket(tk.id, '👎', 'user')} aria-label="Bad" className="w-11 h-11 rounded-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-rose-600"><ThumbsDown size={18} aria-hidden /></button>
                </div>
              ) : null}
              <p className="text-xs text-slate-500 bg-slate-100 dark:bg-slate-800 rounded-xl px-3.5 py-3">{t('chat_closed_note')}</p>
            </div>
          ) : (
            <div className="shrink-0">
              {tk.verifyStatus === 'pending' && (
                <div className="mb-3 rounded-3xl border border-violet-200 dark:border-violet-500/30 bg-violet-50 dark:bg-violet-500/10 px-4 py-4">
                  <OtpBoxes label={t('enter_code_6')} value={code} autoFocus
                    onChange={v => { setCode(v); if (v.length === 6) submitCode(v) }}
                    onEnter={() => submitCode(code)} />
                  <Btn className="w-full mt-3 min-h-11" busy={codeBusy} disabled={codeBusy || code.length !== 6} onClick={() => submitCode(code)}>{t('verify_btn')}</Btn>
                </div>
              )}
              <div className="flex gap-2 items-end">
                <Composer value={text} onChange={setText} onSend={send} placeholder={t('chat_placeholder')} />
                <Btn className="px-5 shrink-0 min-h-11" busy={sending} disabled={sending || !text.trim()} title={!text.trim() ? t('message_word') : undefined} onClick={send}>{t('chat_send')}</Btn>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}

/* ---------------- Admin: full-page chat ---------------- */

export function AdminSupportChatPage() {
  const { db, user, markTicketRead, resolveTicket, deleteTicket, startChatVerify, setChatVerify, sendChatPin, toast, walletOf, fmtMoney, t } = useApp()
  const navigate = useNavigate()
  const { ticketId } = useParams()
  const tk = db.tickets.find(x => x.id === ticketId)
  const tku = tk ? db.users.find(u => u.id === tk.userId) : undefined
  const { text, setText, sending, send } = useChatSend(tk, 'admin')
  const scrollRef = useScrollToBottom(tk?.messages.length)
  const [menuOpen, setMenuOpen] = useState(false)
  const [infoOpen, setInfoOpen] = useState(false)
  const [menuDelArm, setMenuDelArm] = useState(false)
  const [menuBusy, setMenuBusy] = useState('')
  const [tplOpen, setTplOpen] = useState(false)
  const [canned, setCanned] = useState<{ id: string; title: string; text: string }[] | null>(null)
  const [tplDelArm, setTplDelArm] = useState('')
  const [tplForm, setTplForm] = useState<{ id?: string; title: string; text: string } | null>(null)
  const [tplBusy, setTplBusy] = useState(false)
  useEffect(() => { if (ticketId) void markTicketRead(ticketId, true) }, [ticketId])
  useEffect(() => { setMenuOpen(false); setMenuDelArm(false); setInfoOpen(false) }, [ticketId])
  useEffect(() => {
    if (!menuDelArm) return
    const id = window.setTimeout(() => setMenuDelArm(false), 4000)
    return () => window.clearTimeout(id)
  }, [menuDelArm])
  // Quick replies are prefetched on mount from the light endpoint, so the
  // panel opens instantly (the full admin overview is far too heavy).
  useEffect(() => {
    if (canned !== null) return
    let alive = true
    const tryFetch = (n: number) => {
      apiGet('/v1/admin/canned').then((r: any) => { if (alive) setCanned(r.cannedReplies ?? []) }).catch(() => { if (alive && n < 6) window.setTimeout(() => tryFetch(n + 1), 1500) })
    }
    tryFetch(0)
    return () => { alive = false }
  }, [canned, tplOpen])
  const saveCanned = async () => {
    if (!tplForm || tplBusy) return
    if (!tplForm.title.trim() || !tplForm.text.trim()) return toast({ kind: 'error', title: 'Write a title and the reply text' })
    setTplBusy(true)
    try { const r: any = await apiPost('/v1/admin/canned/save', { item: tplForm }); const ov = r.overview ?? r; setCanned(ov.cannedReplies ?? []); setTplForm(null); toast({ kind: 'success', title: 'Template saved' }) }
    catch (e: any) { toast({ kind: 'error', title: e.message }) }
    setTplBusy(false)
  }
  const delCanned = async (id: string) => {
    try { const r: any = await apiPost('/v1/admin/canned/delete', { id }); const ov = r.overview ?? r; setCanned(ov.cannedReplies ?? []) }
    catch (e: any) { toast({ kind: 'error', title: e.message }) }
  }
  if (!user || user.role !== 'admin') return <Card className="p-6"><Empty title="Admins only" body="This page is part of the admin panel." /></Card>
  const runMenu = async (key: string, fn: () => Promise<string | null>, okTitle: string, okBody?: string) => {
    if (menuBusy) return
    setMenuBusy(key)
    const err = await fn()
    setMenuBusy('')
    setMenuOpen(false)
    if (err) return toast({ kind: 'error', title: err })
    toast({ kind: 'success', title: okTitle, body: okBody })
  }
  const menuItem = "w-full flex items-center gap-3 px-4 py-3 text-left text-sm font-bold hover:bg-slate-50 dark:hover:bg-slate-800/70 disabled:opacity-50"
  return (
    <div className="flex flex-col h-[calc(100dvh-9.5rem)] min-h-[340px]">
      <div className="flex items-center gap-2.5 flex-wrap mb-3 shrink-0">
        <button onClick={() => navigate('/admin?tab=support')} className="w-11 h-11 rounded-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center shrink-0"><ArrowLeft size={17} /></button>
        <Avatar name={tku?.name ?? '?'} photo={tku?.photo} />
        <div className="flex-1 min-w-0">
          <h1 className="font-extrabold truncate">{tk?.subject ?? t('support_chat')}</h1>
          <p className="text-xs font-semibold text-slate-500 dark:text-slate-400 truncate">{tku?.name} · @{tku?.username} · {tku?.email}</p>
        </div>
        {tk && (
          <div className="relative shrink-0">
            <button onClick={() => { setMenuOpen(o => !o); setMenuDelArm(false) }} title="Chat menu" className="w-11 h-11 rounded-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center justify-center"><MoreVertical size={18} /></button>
            {menuOpen && (
              <>
                <button aria-hidden className="fixed inset-0 z-30 cursor-default" onClick={() => setMenuOpen(false)} />
                <div className="absolute right-0 top-12 z-40 w-64 rounded-3xl bg-white dark:bg-slate-900 shadow-2xl border border-slate-200 dark:border-slate-700 py-1.5 overflow-hidden anim-fade-up max-h-[75vh] overflow-y-auto">
                  <button className={menuItem} onClick={() => setInfoOpen(o => !o)}>
                    <Info size={17} className="text-sky-500" />
                    <span className="flex-1">Info<span className="block text-[11px] font-semibold text-slate-500 dark:text-slate-400">Customer & chat details</span></span>
                  </button>
                  {infoOpen && tku && (
                    <div className="mx-3 mb-2 rounded-2xl bg-slate-50 dark:bg-slate-800/70 px-3.5 py-2.5 space-y-1.5">
                      {[
                        ['Status', tk.status],
                        ['Route', tk.route ?? 'general'],
                        ['Verified', tk.verifyStatus === 'verified' ? 'Yes' : 'No'],
                        ['Level', String(tku.level)],
                        ['KYC', tku.kyc],
                        ['Balance', fmtMoney(walletOf(tku.id)?.available ?? 0)],
                        ['Open chats', String(db.tickets.filter(x => x.userId === tku.id && x.status !== 'resolved').length)],
                        ...(tk.rating ? [['Rating', tk.rating === 'good' ? '👍 Good' : '👎 Bad']] : []),
                      ].map(([k, v]) => (
                        <p key={k} className="flex justify-between gap-3 text-xs"><span className="font-semibold text-slate-500 dark:text-slate-400">{k}</span><span className="font-bold capitalize text-right">{v}</span></p>
                      ))}
                    </div>
                  )}
                  <button className={menuItem} disabled={!!menuBusy} onClick={() => runMenu('verify', () => setChatVerify(tk.id, tk.verifyStatus !== 'verified'), tk.verifyStatus === 'verified' ? 'Marked as Unverified' : 'Marked as Verified')}>
                    <ShieldCheck size={17} className={tk.verifyStatus === 'verified' ? 'text-emerald-500' : 'text-slate-500 dark:text-slate-400'} />
                    <span className="flex-1">{tk.verifyStatus === 'verified' ? 'Verified' : 'Unverified'}<span className="block text-[11px] font-semibold text-slate-500 dark:text-slate-400">{tk.verifyStatus === 'verified' ? 'Tap to mark unverified' : 'Tap to mark verified manually'}</span></span>
                    {menuBusy === 'verify' && <Loader2 size={15} className="animate-spin" />}
                  </button>
                  {tk.status !== 'resolved' && (
                    <button className={menuItem} disabled={!!menuBusy} onClick={() => runMenu('code', () => startChatVerify(tk.id), 'Verification code sent', 'The code was emailed to ' + (tku?.email ?? 'the user') + '. Ask them to send it here in the chat.')}>
                      <Mail size={17} className="text-violet-500" />
                      <span className="flex-1">{tk.verifyStatus === 'pending' ? 'Resend Code' : 'Send Code'}<span className="block text-[11px] font-semibold text-slate-500 dark:text-slate-400">Email a 6-digit verification code</span></span>
                      {menuBusy === 'code' && <Loader2 size={15} className="animate-spin" />}
                    </button>
                  )}
                  {tk.status !== 'resolved' && (
                    <button className={menuItem} disabled={!!menuBusy} onClick={() => runMenu('pin', () => sendChatPin(tk.id), 'PIN sent to the user', 'Only the user can see it — it stays **** here.')}>
                      <KeyRound size={17} className="text-amber-500" />
                      <span className="flex-1">Send PIN<span className="block text-[11px] font-semibold text-slate-500 dark:text-slate-400">Send the current PIN — visible only to the user</span></span>
                      {menuBusy === 'pin' && <Loader2 size={15} className="animate-spin" />}
                    </button>
                  )}
                  {tk.status !== 'resolved' && (
                    <button className={menuItem} onClick={() => { resolveTicket(tk.id); setMenuOpen(false); toast({ kind: 'success', title: 'Chat resolved & closed' }) }}>
                      <Check size={17} className="text-emerald-500" />
                      <span className="flex-1">Resolved<span className="block text-[11px] font-semibold text-slate-500 dark:text-slate-400">Mark resolved and close this chat</span></span>
                    </button>
                  )}
                  <button className={menuItem} onClick={() => {
                    if (!menuDelArm) { setMenuDelArm(true); return }
                    deleteTicket(tk.id); setMenuOpen(false); toast({ kind: 'success', title: 'Chat deleted', body: 'The whole conversation was removed.' }); navigate('/admin?tab=support')
                  }}>
                    <Trash2 size={17} className="text-rose-500" />
                    <span className="flex-1 text-rose-600">{menuDelArm ? 'Tap again to delete' : 'Delete'}<span className="block text-[11px] font-semibold text-slate-500 dark:text-slate-400">Delete this whole conversation</span></span>
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </div>
      {!tk ? (
        <Card className="p-6"><Empty title={t('chat_not_available')} body="This conversation may have been deleted." /></Card>
      ) : (
        <>
          <div ref={scrollRef} role="log" aria-live="polite" aria-label={t('new_messages')} className="flex-1 min-h-0 overflow-y-auto rounded-3xl bg-slate-50 dark:bg-slate-800/60 p-3.5 flex flex-col gap-2.5 mb-3">
            <ChatMessages tk={tk} selfFrom="admin" otherName={tku?.name ?? 'User'} />
          </div>
          {tk.status === 'resolved' ? (
            <p className="text-xs text-slate-500 bg-slate-100 dark:bg-slate-800 rounded-xl px-3.5 py-3 shrink-0">This chat is resolved and closed. The customer must open a new chat for further help.</p>
          ) : (
            <div className="shrink-0">
              <div className="flex gap-2 items-end">
                <Composer value={text} onChange={setText} onSend={send} placeholder={t('chat_placeholder')} />
                <button onClick={() => setTplOpen(o => !o)} title="Quick replies" aria-pressed={tplOpen} className={`shrink-0 w-11 h-11 rounded-2xl border flex items-center justify-center ${tplOpen ? 'bg-violet-600 text-white border-violet-600' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'}`}><BookOpen size={17} /></button>
                <Btn className="px-5 shrink-0 min-h-11" busy={sending} disabled={sending || !text.trim()} title={!text.trim() ? t('message_word') : undefined} onClick={send}>{t('chat_send')}</Btn>
              </div>
              {tplOpen && (
                <div className="mt-2 rounded-3xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3.5 max-h-72 overflow-y-auto">
                  <div className="flex items-center justify-between mb-1.5">
                    <p className="font-extrabold text-sm">Quick replies</p>
                    <button onClick={() => setTplForm({ title: '', text: '' })} className="text-xs font-bold text-violet-600">+ New template</button>
                  </div>
                  {canned === null ? <div className="flex items-center gap-2.5 py-2"><LogoLoader size={24} /><span className="text-xs text-slate-500 dark:text-slate-400">Loading…</span></div>
                    : canned.length === 0 ? <p className="text-xs text-slate-500 dark:text-slate-400 py-2">No templates yet — create your first one.</p>
                    : canned.map(c => (
                      <div key={c.id} className="flex items-start gap-2 py-2 border-b border-slate-100 dark:border-slate-800 last:border-0">
                        <button className="flex-1 min-w-0 text-left" onClick={() => setText(c.text)}>
                          <span className="block font-bold text-xs">{c.title}</span>
                          <span className="block text-xs text-slate-500 dark:text-slate-400 truncate">{c.text}</span>
                        </button>
                        <button onClick={() => setTplForm({ id: c.id, title: c.title, text: c.text })} className="text-[11px] font-bold text-slate-500 dark:text-slate-400 shrink-0 min-w-11 min-h-11 -my-2">Edit</button>
                        <button onClick={() => { if (tplDelArm !== c.id) { setTplDelArm(c.id); window.setTimeout(() => setTplDelArm(a => a === c.id ? '' : a), 4000); return } setTplDelArm(''); void delCanned(c.id) }} className="text-[11px] font-bold text-rose-600 dark:text-rose-400 shrink-0 min-w-11 min-h-11 -my-2">{tplDelArm === c.id ? 'Tap again to delete' : 'Delete'}</button>
                      </div>
                    ))}
                  {tplForm && (
                    <div className="mt-3 space-y-2">
                      <input value={tplForm.title} onChange={e => setTplForm(f => f && ({ ...f, title: e.target.value }))} placeholder="Template title" className="w-full min-h-11 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2.5 text-base font-medium outline-none focus:border-violet-400" />
                      <textarea value={tplForm.text} onChange={e => setTplForm(f => f && ({ ...f, text: e.target.value }))} placeholder="Reply text" rows={3} className="w-full min-h-11 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2.5 text-base font-medium outline-none focus:border-violet-400" />
                      <div className="flex items-center gap-3">
                        <Btn className="min-h-11" busy={tplBusy} disabled={tplBusy} onClick={saveCanned}>Save template</Btn>
                        <button onClick={() => setTplForm(null)} className="text-xs font-bold text-slate-500 dark:text-slate-400">Cancel</button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  )
}
