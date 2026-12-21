import { useCallback, useEffect, useRef } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom'

/**
 * History helpers for multi-step payment pages (owner's order 2026-12-21:
 * back must go to the PREVIOUS STEP, not Home). Steps live in the URL
 * search params, so the phone/browser back button walks the steps too.
 *
 * `push` records how many entries this mount added, so in-app back buttons
 * can use real history (-1) when the user actually walked forward here,
 * and fall back to a replace-navigation to the previous step when they
 * landed directly on a later step (refresh / deep link).
 */
export function usePushedHistory() {
  const navigate = useNavigate()
  const location = useLocation()
  const pushedRef = useRef(0)
  // React Router stamps each history entry with an index (history.state.idx).
  // Browser/phone back and forward fire popstate without going through
  // push()/back(), so resync the pushed counter from the index delta —
  // otherwise a later in-app back would navigate(-1) past this wizard.
  const idxRef = useRef<number | null>(typeof window !== 'undefined' && typeof window.history.state?.idx === 'number' ? window.history.state.idx : null)
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const idx = typeof e.state?.idx === 'number' ? e.state.idx : null
      if (idx !== null && idxRef.current !== null) {
        pushedRef.current = Math.max(0, pushedRef.current + (idx - idxRef.current))
      } else if (pushedRef.current > 0) {
        pushedRef.current -= 1 // no index available: assume a back step
      }
      if (idx !== null) idxRef.current = idx
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
  // Keep the tracked index current after our own push/replace navigations
  // (popstate already set it for back/forward, so this is a no-op there).
  useEffect(() => {
    const idx = typeof window !== 'undefined' && typeof window.history.state?.idx === 'number' ? window.history.state.idx : null
    if (idx !== null) idxRef.current = idx
  }, [location])
  const push = useCallback((to: string) => { pushedRef.current += 1; navigate(to) }, [navigate])
  const replace = useCallback((to: string) => { navigate(to, { replace: true }) }, [navigate])
  const back = useCallback((fallback: string) => {
    if (pushedRef.current > 0) { pushedRef.current -= 1; navigate(-1) }
    else navigate(fallback, { replace: true })
  }, [navigate])
  /** After a successful submit: collapse to the first step. Older step
   * entries may still sit in history, but each page's canEnter guard
   * (amount/recipient/docs cleared on success) bounces them back to
   * step 0 instead of resurrecting the submitted form. */
  const resetTo = useCallback((to: string) => { pushedRef.current = 0; navigate(to, { replace: true }) }, [navigate])
  return { push, replace, back, resetTo }
}

/**
 * Numeric wizard step in `?step=N` (step 0 = no param).
 * `canEnter(step)` guards direct landing / refresh / back-after-submit:
 * a step whose required data is missing falls back to the highest
 * enterable step and the URL is normalized in place.
 */
export function useStepParam(maxStep: number, canEnter?: (step: number) => boolean) {
  const [params] = useSearchParams()
  const location = useLocation()
  const hist = usePushedHistory()
  const rawParam = params.get('step')
  const raw = rawParam === null ? 0 : Number(rawParam)
  let step = Number.isInteger(raw) ? Math.min(Math.max(raw, 0), maxStep) : 0
  if (canEnter) while (step > 0 && !canEnter(step)) step -= 1
  const urlFor = useCallback((s: number) => {
    const p = new URLSearchParams(location.search)
    if (s <= 0) p.delete('step'); else p.set('step', String(s))
    const qs = p.toString()
    return location.pathname + (qs ? '?' + qs : '')
  }, [location.pathname, location.search])
  useEffect(() => {
    if (rawParam !== null && Number(rawParam) !== step) hist.replace(urlFor(step))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rawParam, step])
  const goStep = useCallback((s: number) => hist.push(urlFor(s)), [hist, urlFor])
  const goBack = useCallback(() => hist.back(urlFor(Math.max(step - 1, 0))), [hist, urlFor, step])
  const resetStep = useCallback(() => hist.resetTo(urlFor(0)), [hist, urlFor])
  return [step, goStep, goBack, resetStep] as const
}
