// NovaWallet API client — talks to the Cloudflare Worker, which is the
// source of truth for balances and transactions (D1). Every call carries
// the current Firebase ID token; the Worker verifies it and derives the
// user from it. Money calls throw an Error with a human-readable message
// (raw server codes are mapped below; the code stays on `error.code` for
// the few places that branch on it, e.g. account_not_on_server).
import { firebaseAuth } from './firebase'

export const API_BASE = 'https://novawallet-api.solution-home-bd.workers.dev'

export async function authToken(): Promise<string | null> {
  try {
    return (await firebaseAuth.currentUser?.getIdToken()) ?? null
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
  account_not_on_server: 'This account was not found on the server.',
  not_configured: 'This feature is not fully set up yet. Please contact support.',
  kyc_required: 'KYC verification is required for this. Please complete KYC from your profile first.',
  stage_expired: 'That verification step expired. Please start again.',
  session_revoked: 'This device was signed out from another device. Please log in again.',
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
  already_claimed: 'Already claimed — please come back later.',
  rate_limited: 'Too many attempts. Please wait a few minutes and try again.',
  too_many_requests: 'Too many attempts. Please wait a few minutes and try again.',
  invalid_request: 'That request could not be processed. Please check the details and try again.',
  bad_request: 'That request could not be processed. Please check the details and try again.',
}

// Prefer a human sentence from the server (detail/error containing a
// space); otherwise map the raw code to a friendly message.
function serverError(data: any, status: number): ApiError {
  const detail = typeof data?.detail === 'string' ? data.detail : ''
  // The machine code may arrive as `error`, `code`, or a code-like `detail`
  // — preserve it on err.code in every case so callers can branch on
  // step_up_required / level_required / session_revoked / etc.
  const rawCode = typeof data?.error === 'string' ? data.error : typeof data?.code === 'string' ? data.code : ''
  const code = rawCode && !rawCode.includes(' ') ? rawCode : detail && !detail.includes(' ') ? detail : rawCode
  let message: string
  if (detail.includes(' ')) message = detail
  else if (code.includes(' ')) message = code
  else if (ERROR_MESSAGES[code]) message = ERROR_MESSAGES[code]
  else if (ERROR_MESSAGES[detail]) message = ERROR_MESSAGES[detail]
  else if (status >= 500) message = ERROR_MESSAGES.server_error
  else message = 'Something went wrong. Please try again.'
  const err = new Error(message) as ApiError
  if (code && !code.includes(' ')) err.code = code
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
  if (!token) throw new Error('Not signed in to the server. Please log in again.')
  let sid: string | null = null
  try { sid = localStorage.getItem('nova.sessionId') } catch { /* storage unavailable */ }
  let res: Response
  try {
    res = await fetchWithTimeout(API_BASE + path, {
      ...init,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, ...(sid ? { 'X-Session-Id': sid } : {}), ...(init.headers || {}) },
    }, 30000)
  } catch {
    throw new Error('Network problem — check your connection and try again.')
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
  // Network failure still throws the raw TypeError — callers use it to
  // detect "API unreachable" and fall back to demo mode.
  let res: Response
  try {
    res = await fetchWithTimeout(API_BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 20000)
  } catch (e: any) {
    if (e?.name === 'AbortError') throw new TypeError('Failed to fetch')
    throw e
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
    throw new Error('Network problem — check your connection and try again.')
  }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw serverError(data, res.status)
  return data
}

export async function apiMe(token: string): Promise<any | null> {
  // null = no server profile (not bootstrapped yet) or unreachable; the
  // login flow treats a Firebase-authenticated null as "finish setup".
  try {
    const res = await fetchWithTimeout(API_BASE + '/v1/me', {
      headers: { Authorization: 'Bearer ' + token },
    }, 10000)
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}
