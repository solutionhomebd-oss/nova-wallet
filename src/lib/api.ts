// NovaWallet API client — talks to the Cloudflare Worker, which is the
// source of truth for balances and transactions (D1). Every call carries
// the current Firebase ID token; the Worker verifies it and derives the
// user from it. Money calls throw an Error with a human-readable message
// (raw server codes are mapped below; the code stays on `error.code` for
// the few places that branch on it, e.g. account_not_on_server).
import { loadFirebase, peekFirebase } from './firebase'

export const API_BASE = 'https://novawallet-api.solution-home-bd.workers.dev'

/** The one honest message for "the API could not be reached at all"
 * (offline, DNS, timeout). There is NO local/demo fallback behind it:
 * callers surface this and the user retries. */
export const NETWORK_ERROR_MESSAGE = 'Could not reach the server. Check your connection and try again.'

function networkError(): ApiError {
  const err = new Error(NETWORK_ERROR_MESSAGE) as ApiError
  err.code = 'network_error'
  return err
}

/** Fresh idempotency key for one money-submit intent. The store caches
 * key+payload briefly so a retry after a timeout replays the SAME key
 * (server dedupes) instead of double-charging. */
export function newIdempotencyKey(): string {
  try { return crypto.randomUUID() } catch { /* older WebView */ }
  return 'idem-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)
}

/** Fee floor: any non-zero fee quote is at least ৳1. Zero stays zero
 * (genuinely free actions must not gain a fee). UI quote code should
 * run its computed fee through this so display matches the server. */
export const floorFee = (feeBdt: number): number => (feeBdt > 0 ? Math.max(1, feeBdt) : 0)

export async function authToken(): Promise<string | null> {
  try {
    // Firebase is lazy-loaded; an authed call is a valid reason to load it.
    // authStateReady() waits for a persisted session to be restored, so a
    // cold-start pull never races currentUser still being null.
    const fb = peekFirebase() ?? (await loadFirebase())
    await fb.auth.authStateReady()
    return (await fb.auth.currentUser?.getIdToken()) ?? null
  } catch {
    return null
  }
}

/** Error thrown by every API call: human message + machine `code` (branch
 * on the code, never on message text) + HTTP status + raw payload. */
export type ApiError = Error & { code?: string; status?: number; data?: any }
export const errCode = (e: unknown): string => (e as ApiError | null)?.code ?? ''

const ERROR_MESSAGES: Record<string, string> = {
  step_up_required: 'For security, please re-enter your account password to continue.',
  registration_closed: 'New registrations are currently closed. Please contact support.',
  verify_required: 'Please verify your email with the code we sent to finish setting up your wallet.',
  email_verification_required: 'Please verify your email with the code we sent to finish setting up your wallet.',
  scope_denied: 'Your admin role does not allow this action.',
  admin_only: 'This action is for admins only.',
  server_error: 'Something went wrong on the server. Please try again in a moment.',
  duplicate_recent: 'This looks like a duplicate of a recent request. Please wait a moment and check before trying again.',
  not_found: 'That item could not be found. It may have already been processed.',
  unauthorized: 'Your session has expired. Please log in again.',
  profile_not_bootstrapped: 'Your wallet setup is not finished yet. Please log out and log in again to complete it.',
  wallet_not_found: 'Your wallet could not be found. Please log out and log in again, or contact support.',
  account_not_on_server: 'Account not found. Check the email address and try again.',
  account_not_found: 'Account not found. Check the email address and try again.',
  user_not_found: 'Account not found. Check the email address and try again.',
  not_configured: 'This feature is not fully set up yet. Please contact support.',
  kyc_required: 'KYC verification is required for this. Please complete KYC from your profile first.',
  stage_expired: 'That verification step expired. Please start again.',
  session_revoked: 'This device was signed out from another device. Please log in again.',
  session_required: 'Your session has expired. Please log in again.',
  maintenance: 'NovaWallet is under maintenance right now. Please try again in a little while.',
  maintenance_mode: 'NovaWallet is under maintenance right now. Please try again in a little while.',
  feature_disabled: 'This feature is currently unavailable. Please try again later or contact support.',
  feature_blocked: 'This feature is currently unavailable for your account. Please contact support.',
  level_required: 'Your account level does not allow this yet. Upgrade your level to continue.',
  incorrect_pin: 'Incorrect transaction PIN.',
  pin_incorrect: 'Incorrect transaction PIN.',
  wrong_pin: 'Incorrect transaction PIN.',
  invalid_pin: 'Incorrect transaction PIN.',
  pin_locked: 'Too many wrong PIN attempts. Your PIN is locked for a while — please try again later.',
  insufficient_balance: 'Insufficient balance for this transaction.',
  insufficient_funds: 'Insufficient balance for this transaction.',
  account_frozen: 'Your wallet is frozen. Contact support.',
  frozen: 'Your wallet is frozen. Contact support.',
  account_suspended: 'This account is suspended. Contact support.',
  suspended: 'This account is suspended. Contact support.',
  username_taken: 'That username is already taken — please choose another.',
  email_taken: 'An account with this email already exists.',
  invalid_amount: 'Enter a valid amount.',
  invalid_code: 'Incorrect code — please check and try again.',
  incorrect_code: 'Incorrect code — please check and try again.',
  otp_expired: 'That code has expired. Please request a new one.',
  code_expired: 'That code has expired. Please request a new one.',
  already_claimed: 'Already claimed — please come back later.',
  rate_limited: 'Too many attempts. Please wait a few minutes and try again.',
  too_many_requests: 'Too many attempts. Please wait a few minutes and try again.',
  invalid_request: 'That request could not be processed. Please check the details and try again.',
  bad_request: 'That request could not be processed. Please check the details and try again.',
  network_error: NETWORK_ERROR_MESSAGE,
}

// Server error shape is { error: <code>, detail: <sentence> }. Preserve
// BOTH: the sentence becomes the human message, the code stays on
// err.code so callers can branch. Tolerate the older variants too
// ({code}, code-like detail, sentence in `error`) without losing either.
function serverError(data: any, status: number): ApiError {
  const detail = typeof data?.detail === 'string' ? data.detail : ''
  const rawError = typeof data?.error === 'string' ? data.error : ''
  const rawCodeField = typeof data?.code === 'string' ? data.code : ''
  const isCode = (s: string) => !!s && !s.includes(' ')
  const code = isCode(rawError) ? rawError
    : isCode(rawCodeField) ? rawCodeField
    : isCode(detail) ? detail
    : ''
  const sentence = detail.includes(' ') ? detail
    : rawError.includes(' ') ? rawError
    : typeof data?.message === 'string' && data.message.includes(' ') ? data.message
    : ''
  let message: string
  if (sentence) message = sentence
  else if (code && ERROR_MESSAGES[code]) message = ERROR_MESSAGES[code]
  else if (status >= 500) message = ERROR_MESSAGES.server_error
  else message = 'Something went wrong. Please try again.'
  const err = new Error(message) as ApiError
  if (code) err.code = code
  err.status = status
  err.data = data
  return err
}

// Every request gets a hard timeout — a stalled connection must never
// leave the UI hanging (login used to sit forever on slow networks).
async function fetchWithTimeout(url: string, init: RequestInit, ms: number): Promise<Response> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), ms)
  try { return await fetch(url, { ...init, signal: ctrl.signal }) }
  finally { clearTimeout(timer) }
}

async function call(path: string, init: RequestInit): Promise<any> {
  const token = await authToken()
  if (!token) {
    const err = new Error('Not signed in to the server. Please log in again.') as ApiError
    err.code = 'session_required'
    throw err
  }
  let sid: string | null = null
  try { sid = localStorage.getItem('nova.sessionId') } catch { /* storage unavailable */ }
  let res: Response
  try {
    res = await fetchWithTimeout(API_BASE + path, {
      ...init,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, ...(sid ? { 'X-Session-Id': sid } : {}), ...(init.headers || {}) },
    }, 30000)
  } catch {
    throw networkError()
  }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    // This device's session was revoked from another device — drop the
    // local sign-in and start over from the login screen.
    if (data.error === 'session_revoked' || data.code === 'session_revoked') {
      try { localStorage.removeItem('novawallet.session'); localStorage.removeItem('nova.sessionId') } catch { /* ignore */ }
      location.reload()
    }
    throw serverError(data, res.status)
  }
  return data
}

export async function publicPost(path: string, body: unknown): Promise<any> {
  // Network failure / timeout throws a network_error ApiError with the
  // honest "could not reach the server" message. Callers must surface it
  // — there is no demo/local fallback behind an unreachable API.
  let res: Response
  try {
    res = await fetchWithTimeout(API_BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 20000)
  } catch {
    throw networkError()
  }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw serverError(data, res.status)
  return data
}

export const apiGet = (path: string) => call(path, { method: 'GET' })
export const apiPost = (path: string, body: unknown) => call(path, { method: 'POST', body: JSON.stringify(body) })

// Bootstrap creates the server profile/wallet. It THROWS on failure (with
// a human message) so registration/login can surface setup problems
// instead of silently entering a broken account; callers that treat it as
// best-effort catch it themselves.
export async function apiBootstrap(
  token: string,
  profile: { username: string; fullName: string; pinHash?: string; phone?: string; referralCode?: string; sessionId?: string; deviceLabel?: string; turnstileToken?: string; verifyGrant?: string },
): Promise<any> {
  let res: Response
  try {
    res = await fetchWithTimeout(API_BASE + '/v1/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(profile),
    }, 15000)
  } catch {
    throw networkError()
  }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw serverError(data, res.status)
  return data
}

/** Sentinel: /v1/me could not be reached (offline/timeout/5xx), as
 * opposed to `null` = the server answered and there is no profile yet.
 * Unreachable must NEVER route to the setup-completion flow. */
export const ME_UNREACHABLE = { unreachable: true } as const
export type MeResult = any | null | typeof ME_UNREACHABLE

export async function apiMe(token: string): Promise<MeResult> {
  let res: Response
  try {
    res = await fetchWithTimeout(API_BASE + '/v1/me', {
      headers: { Authorization: 'Bearer ' + token },
    }, 10000)
  } catch {
    return ME_UNREACHABLE
  }
  const data = await res.json().catch(() => ({}))
  if (res.ok) return data
  const code = typeof data?.error === 'string' ? data.error : typeof data?.code === 'string' ? data.code : ''
  // Only a definite "no such profile" answer means not-bootstrapped.
  if (res.status === 404 || code === 'profile_not_bootstrapped' || code === 'account_not_on_server' || code === 'account_not_found' || code === 'not_found') return null
  return ME_UNREACHABLE
}
