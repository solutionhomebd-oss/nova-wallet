/** Escape a value for interpolation into HTML (print receipts etc.). */
export const escapeHtml = (v: unknown): string =>
  String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

export const uid = (p = 'NW') =>
  p + '-' + Date.now().toString(36).toUpperCase().slice(-6) + Math.random().toString(36).slice(2, 6).toUpperCase()
export const rid = () => Math.random().toString(36).slice(2, 10)
export const nowISO = () => new Date().toISOString()

/** Demo-mode password hashing (FNV-1a + salt). Production uses Supabase Auth (bcrypt) — see supabase/ migrations. */
export function hashSecret(s: string): string {
  let h1 = 0x811c9dc5, h2 = 0x01000193
  const str = 'nova::' + s
  for (let i = 0; i < str.length; i++) {
    h1 ^= str.charCodeAt(i); h1 = Math.imul(h1, 0x01000193)
    h2 = Math.imul(h2 ^ str.charCodeAt(i), 0x811c9dc5)
  }
  return 'h$' + (h1 >>> 0).toString(16) + (h2 >>> 0).toString(16)
}

export const fmtUSD = (n: number, dec = 2) =>
  '$' + n.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec })

/** Canonical USDT amount formatter (B18) — the ONE formatter pages
 *  should use for USDT amounts (store's fmtMoney/fmtAmount already
 *  route stored BDT through fmtUsdtBdt below; don't add new ad-hoc
 *  toFixed() amount strings in pages).
 *
 *  - Explicit `dec` is honoured exactly (existing callers unchanged).
 *  - Omitted `dec` is adaptive: ≥10,000 → 0 decimals (fits cards,
 *    e.g. "12,346 USDT"), ≥1 → 2 decimals, ≥0.01 → up to 4,
 *    smaller non-zero → up to 6 so tiny earn/fee amounts never
 *    render as "0.00 USDT". Zero renders "0.00 USDT".
 *  - Non-finite input renders "0.00 USDT" instead of "NaN USDT".
 *  Pair with `amountCls` (tabular numbers) wherever amounts align
 *  in columns/rows so digits don't jitter between renders. */
export const amountCls = 'tabular-nums'
export function fmtUSDT(n: number, dec?: number): string {
  const v = Number.isFinite(n) ? n : 0
  if (dec != null) return v.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec }) + ' USDT'
  const a = Math.abs(v)
  const [min, max] = a >= 10_000 ? [0, 0] : a >= 1 || a === 0 ? [2, 2] : a >= 0.01 ? [2, 4] : [2, 6]
  return v.toLocaleString('en-US', { minimumFractionDigits: min, maximumFractionDigits: max }) + ' USDT'
}
/** Compact USDT for market cap / volume: "1.93T USDT", "138.20B USDT",
 *  "950.00M USDT"; below 1,000 falls back to adaptive fmtUSDT.
 *  Use instead of fmtUSDT(marketCap, 0) which prints 13-digit numbers. */
export function fmtCompactUSDT(n: number): string {
  const v = Number.isFinite(n) ? n : 0
  const a = Math.abs(v)
  if (a < 1000) return fmtUSDT(v)
  return v.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 2 }) + ' USDT'
}
/** Alias matching the fmtUSDT* naming family. */
export const fmtUSDTCompact = fmtCompactUSDT
/** Decimals so tiny earn rewards never render as 0.00 USDT. */
export const usdtDecimals = (usdt: number) => { const a = Math.abs(usdt); return a === 0 || a >= 1 ? 2 : a >= 0.01 ? 4 : 6 }
/** Stored BDT amount -> USDT display (owner rule: everything shows in USDT). */
export const fmtUsdtBdt = (bdt: number, bdtPerUsd: number) => { const u = bdt / (bdtPerUsd || 121); return fmtUSDT(u, usdtDecimals(u)) }
export const priceDecimals = (p: number) => p >= 100 ? 0 : p >= 1 ? 2 : p >= 0.01 ? 4 : 8
export const fmtPrice = (p: number) => fmtUSDT(p, priceDecimals(p))
/** Money direction of a transaction for display: money IN shows green with a +, money OUT red with a -, swap stays neutral. */
export const txDirection = (category: string, amount: number): 'in' | 'out' | 'neutral' => {
  switch (category) {
    case 'add_money': case 'receive': case 'referral': case 'loan_disbursement': case 'crypto_sell': case 'earn': return 'in'
    case 'cash_out': case 'send': case 'loan_repayment': case 'crypto_buy': case 'direct_withdraw': case 'stake': return 'out'
    case 'adjustment': return amount < 0 ? 'out' : 'in'
    default: return 'neutral'
  }
}
export const txAmountCls = (dir: 'in' | 'out' | 'neutral') => dir === 'in' ? 'text-emerald-600 dark:text-emerald-400' : dir === 'out' ? 'text-rose-600 dark:text-rose-400' : ''
export const txSign = (dir: 'in' | 'out' | 'neutral') => dir === 'in' ? '+' : dir === 'out' ? '-' : ''
export const fmtCrypto = (n: number, sym: string) =>
  n.toLocaleString('en-US', { maximumFractionDigits: sym === 'BTC' ? 6 : sym === 'ETH' ? 5 : 2 }) + ' ' + sym
/** Newest first, stable tiebreak on id (owner rule: every transaction /
 * history list shows the newest at the top). */
export const byNewest = <T extends { createdAt?: string; id?: string }>(arr: T[]): T[] =>
  [...arr].sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')) || String(b.id ?? '').localeCompare(String(a.id ?? '')))
export const fmtDate = (iso: string) =>
  new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
export const fmtDateTime = (iso: string) =>
  new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
export const timeAgo = (iso: string) => {
  const s = (Date.now() - new Date(iso).getTime()) / 1000
  if (s < 60) return 'just now'
  if (s < 3600) return Math.floor(s / 60) + 'm ago'
  if (s < 86400) return Math.floor(s / 3600) + 'h ago'
  return Math.floor(s / 86400) + 'd ago'
}
export const emiCalc = (principal: number, annualRatePct: number, months: number) => {
  const r = annualRatePct / 100 / 12
  if (r === 0) return { emi: principal / months, total: principal, interest: 0 }
  const emi = (principal * r * Math.pow(1 + r, months)) / (Math.pow(1 + r, months) - 1)
  const total = emi * months
  return { emi, total, interest: total - principal }
}
export function downloadFile(name: string, content: string, type = 'text/plain') {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([content], { type }))
  a.download = name; a.click(); URL.revokeObjectURL(a.href)
}
export const AVATAR_GRADIENTS = [
  'from-violet-500 to-indigo-600', 'from-cyan-500 to-blue-600', 'from-fuchsia-500 to-purple-600',
  'from-emerald-500 to-teal-600', 'from-amber-500 to-orange-600', 'from-rose-500 to-pink-600',
]
export const gradientFor = (seed: string) => {
  let h = 0; for (const c of seed) h = (h * 31 + c.charCodeAt(0)) >>> 0
  return AVATAR_GRADIENTS[h % AVATAR_GRADIENTS.length]
}
export const initials = (name: string) => name.split(' ').map(w => w[0]).slice(0, 2).join('').toUpperCase()

/** Raster images only — SVG uploads are rejected (stored-XSS vector when a
 * receipt/avatar is later rendered). Use as the file input `accept` too. */
export const RASTER_IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif'
export const isRasterImage = (file: File): boolean =>
  ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type.toLowerCase()) &&
  !/\.svg$/i.test(file.name)

/** Read an image file and recompress it to a JPEG data URL that fits
 * `maxBytes` (default 900KB): progressive downscale + quality steps, so a
 * tall screenshot is shrunk to fit instead of being rejected/dropped. */
export function fileToScaledDataUrl(file: File, maxW = 720, maxBytes = 900_000): Promise<string> {
  if (!isRasterImage(file)) return Promise.reject(new Error('Please choose a PNG, JPG, WebP or GIF image — SVG files are not accepted.'))
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      try {
        // Cap both axes first (tall screenshots), then shrink until it fits.
        const base = Math.min(1, maxW / img.width, (maxW * 3) / img.height)
        let best = ''
        for (const f of [1, 0.85, 0.7, 0.55, 0.42, 0.32, 0.24, 0.18]) {
          const canvas = document.createElement('canvas')
          canvas.width = Math.max(1, Math.round(img.width * base * f))
          canvas.height = Math.max(1, Math.round(img.height * base * f))
          const ctx = canvas.getContext('2d')!
          ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, canvas.width, canvas.height)
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
          for (const q of [0.72, 0.6, 0.48, 0.38]) {
            best = canvas.toDataURL('image/jpeg', q)
            if (best.length <= maxBytes) { URL.revokeObjectURL(url); resolve(best); return }
          }
        }
        URL.revokeObjectURL(url)
        resolve(best) // smallest attempt — caller may still check the size
      } catch (e) { URL.revokeObjectURL(url); reject(e) }
    }
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read that image. Please try a different screenshot.')) }
    img.src = url
  })
}
