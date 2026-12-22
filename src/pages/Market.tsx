import { useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Search, Star, TrendingDown, TrendingUp } from 'lucide-react'
import { Area, AreaChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { useApp } from '../lib/store'
import { COIN_META, useMarket, type Coin } from '../lib/market'
import { Badge, Btn, Card, Input, Modal, SkeletonRows , MaxBtn } from '../components/ui'
import { fmtPrice, fmtUSDT } from '../lib/utils'
import { PageHead, ResultModal, SuccessModal } from './Services'

export default function Market() {
  const { user, db, walletOf, buyCrypto, sellCrypto, toggleWatch, t } = useApp()
  const { coins, loading, isLive } = useMarket()
  const [params] = useSearchParams()
  const [q, setQ] = useState(''); const [onlyWatch, setOnlyWatch] = useState(false)
  const [selected, setSelected] = useState<Coin | null>(null)
  const [mode, setMode] = useState<'buy' | 'sell'>(params.get('mode') === 'sell' ? 'sell' : 'buy')
  const [amount, setAmount] = useState(''); const [coinAmt, setCoinAmt] = useState(''); const [usdtVal, setUsdtVal] = useState(''); const [okModal, setOkModal] = useState<{ title: string; rows: [string, string][] } | null>(null); const [errMsg, setErrMsg] = useState('')
  const watch = db.watchlist[user?.id ?? ''] ?? []
  const w = user ? walletOf(user.id) : null
  const spendableUSDT = (w?.holdings.USDT ?? 0) + (w?.available ?? 0) / db.settings.bdtPerUsd
  const livePrice = selected ? (coins.find(c => c.symbol === selected.symbol)?.priceUsd ?? selected.priceUsd) : 0
  const setUsdt = (v: string) => { setAmount(v); setCoinAmt(v && livePrice ? String(Math.round(Number(v) / livePrice * 1e6) / 1e6) : '') }
  const setCoin = (v: string) => { setCoinAmt(v); setAmount(v ? String(Math.round(Number(v) * livePrice * 100) / 100) : '') }
  const setCoinSell = (v: string) => { setAmount(v); setUsdtVal(v ? String(Math.round(Number(v) * livePrice * 100) / 100) : '') }
  const setUsdtSell = (v: string) => { setUsdtVal(v); setAmount(v && livePrice ? String(Math.round(Number(v) / livePrice * 1e6) / 1e6) : '') }
  const list = useMemo(() => coins.filter(c => (!onlyWatch || watch.includes(c.symbol)) && (c.name.toLowerCase().includes(q.toLowerCase()) || c.symbol.toLowerCase().includes(q.toLowerCase()))), [coins, q, onlyWatch, watch])
  const open = (c: Coin, m: 'buy' | 'sell') => { setSelected(c); setMode(m); setAmount(''); setCoinAmt(''); setUsdtVal('') }
  const trade = async () => {
    if (!selected) return
    const live = coins.find(c => c.symbol === selected.symbol) ?? selected
    const sym = selected.symbol
    if (mode === 'buy') {
      const got = buyPreview
      const err = await buyCrypto(sym, sym === 'USDT' ? Math.round(Number(amount) * db.settings.bdtPerUsd) : Number(amount), live.priceUsd)
      if (err) return setErrMsg(err)
      setOkModal({ title: 'Bought ' + sym + ' ✓', rows: [['Paid', fmtUSDT(Number(amount))], ['You received', got.toFixed(sym === 'USDT' ? 2 : 6) + ' ' + sym], ['Price', fmtPrice(live.priceUsd)], ['Status', 'Completed']] })
    } else {
      const got = sellPreview
      const err = await sellCrypto(sym, Number(amount), live.priceUsd)
      if (err) return setErrMsg(err)
      setOkModal({ title: 'Sold ' + sym + ' ✓', rows: [['You sold', Number(amount) + ' ' + sym], ['You received', fmtUSDT(got)], ['Price', fmtPrice(live.priceUsd)], ['Status', 'Completed']] })
    }
    setSelected(null)
  }
  const buyPreview = selected && mode === 'buy' && Number(amount) ? (selected.symbol === 'USDT' ? Number(amount) : Number(amount) / selected.priceUsd) : 0
  const sellPreview = selected && mode === 'sell' && Number(amount) ? Number(amount) * selected.priceUsd : 0
  return (
    <div>
      <PageHead title={t('market_title')} sub={isLive ? t('live_prices') : t('cached_prices')} />
      <div className="flex gap-2 mb-4">
        <div className="relative flex-1">
          <Search size={17} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
          <input value={q} onChange={e => setQ(e.target.value)} placeholder={t('search_coins')} className="w-full rounded-2xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800/70 pl-10 pr-4 py-3 text-[15px] outline-none focus:ring-2 focus:ring-violet-500" />
        </div>
        <button onClick={() => setOnlyWatch(v => !v)} className={`px-4 rounded-2xl font-bold text-sm flex items-center gap-1.5 ${onlyWatch ? 'bg-amber-500 text-white' : 'bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700'}`}><Star size={16} /> Watchlist</button>
      </div>
      {loading ? <SkeletonRows n={6} /> : list.length === 0 ? <Card className="p-6 text-center text-slate-500">No coins match.</Card> : (
        <div className="space-y-3">
          {list.map(c => {
            const data = c.spark.filter((_, i) => i % Math.max(1, Math.floor(c.spark.length / 24)) === 0).map((v, i) => ({ i, v }))
            const held = w?.holdings[c.symbol] ?? 0
            const up = c.change24h >= 0
            return (
              <Card key={c.symbol} className="p-4">
                <div className="flex items-center gap-3">
                  <span className="w-11 h-11 rounded-full flex items-center justify-center text-white font-extrabold" style={{ background: COIN_META[c.symbol].color }}>{c.symbol[0]}</span>
                  <div className="flex-1 min-w-0">
                    <p className="font-extrabold flex items-center gap-1.5">{c.name}
                      <button onClick={() => toggleWatch(c.symbol)}><Star size={15} className={watch.includes(c.symbol) ? 'fill-amber-400 text-amber-400' : 'text-slate-300'} /></button>
                    </p>
                    <p className="text-xs text-slate-400">{c.symbol} · MCap {fmtUSDT(c.marketCap, 0)}{held > 0 ? ` · You hold ${held}` : ''}</p>
                  </div>
                  <div className="w-20 h-10 hidden sm:block">
                    <ResponsiveContainer><AreaChart data={data}><Area type="monotone" dataKey="v" stroke={up ? '#10b981' : '#f43f5e'} fill={up ? '#10b98133' : '#f43f5e33'} strokeWidth={2} /></AreaChart></ResponsiveContainer>
                  </div>
                  <div className="text-right">
                    <p className="font-extrabold">{fmtPrice(c.priceUsd)}</p>
                    <p className={`text-xs font-bold flex items-center justify-end gap-0.5 ${up ? 'text-emerald-500' : 'text-rose-500'}`}>{up ? <TrendingUp size={12} /> : <TrendingDown size={12} />}{up ? '+' : ''}{c.change24h.toFixed(2)}% · 24h</p>
                    <p className="text-[11px] text-slate-400">{fmtPrice(c.priceUsd)}</p>
                  </div>
                </div>
                <div className="flex gap-2 mt-3">
                  <Btn className="flex-1 !py-2" onClick={() => open(c, 'buy')}>Buy</Btn>
                  <Btn variant="ghost" className="flex-1 !py-2" onClick={() => open(c, 'sell')}>Sell</Btn>
                  <Btn variant="outline" className="flex-1 !py-2" onClick={() => open(c, 'buy')}>Details</Btn>
                </div>
              </Card>
            )
          })}
        </div>
      )}
      <Modal open={!!selected} onClose={() => setSelected(null)} title={selected ? `${mode === 'buy' ? t('buy') : t('sell')} ${selected.name}` : ''}>
        {selected && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-1 p-1 rounded-2xl bg-slate-100 dark:bg-slate-800">
              {(['buy', 'sell'] as const).map(m => <button key={m} onClick={() => { setMode(m); setAmount(''); setCoinAmt(''); setUsdtVal('') }} className={`py-2 rounded-xl text-sm font-bold capitalize ${mode === m ? (m === 'buy' ? 'bg-emerald-600 text-white' : 'bg-rose-600 text-white') : 'text-slate-500'}`}>{m}</button>)}
            </div>
            <div className="rounded-2xl bg-slate-50 dark:bg-slate-800/70 p-4 text-sm space-y-1.5">
              <div className="flex justify-between"><span className="text-slate-500">Market price</span><span className="font-bold">{fmtPrice(selected.priceUsd)} <Badge tone={selected.live ? 'green' : 'amber'}>{selected.live ? 'Live' : 'Cached'}</Badge></span></div>
              <div className="flex justify-between"><span className="text-slate-500">24h change</span><span className={`font-bold ${selected.change24h >= 0 ? 'text-emerald-500' : 'text-rose-500'}`}>{selected.change24h.toFixed(2)}%</span></div>
              <div className="flex justify-between"><span className="text-slate-500">Your balance</span><span className="font-bold">{mode === 'buy' ? (selected.symbol === 'USDT' ? fmtUSDT((w?.available ?? 0) / db.settings.bdtPerUsd) : fmtUSDT(spendableUSDT)) : `${w?.holdings[selected.symbol] ?? 0} ${selected.symbol}`}</span></div>
            </div>
            <div className="h-28">
              <ResponsiveContainer>
                <AreaChart data={selected.spark.filter((_, i) => i % Math.max(1, Math.floor(selected.spark.length / 30)) === 0).map((v, i) => ({ i, v }))}>
                  <XAxis dataKey="i" hide /><YAxis hide domain={['dataMin', 'dataMax']} />
                  <Tooltip formatter={(v: any) => fmtPrice(Number(v))} labelFormatter={() => '7d trend'} />
                  <Area type="monotone" dataKey="v" stroke="#8b5cf6" fill="#8b5cf633" strokeWidth={2} />
                </AreaChart>
              </ResponsiveContainer>
            </div>
            {mode === 'buy' && selected.symbol !== 'USDT' ? (
              <>
                <div className="relative">
                  <Input label="Amount in USDT" type="number" placeholder="e.g. 100" value={amount} onChange={e => setUsdt(e.target.value)} />
                  <MaxBtn onClick={() => setUsdt(String(Math.round(spendableUSDT * 100) / 100))} />
                </div>
                <Input label={`Amount in ${selected.symbol}`} type="number" placeholder="e.g. 0.01" value={coinAmt} onChange={e => setCoin(e.target.value)} />
              </>
            ) : mode === 'sell' && selected.symbol !== 'USDT' ? (
              <>
                <div className="relative">
                  <Input label={`Amount in ${selected.symbol}`} type="number" placeholder="e.g. 0.01" value={amount} onChange={e => setCoinSell(e.target.value)} />
                  <MaxBtn onClick={() => setCoinSell(String(w?.holdings[selected.symbol] ?? 0))} />
                </div>
                <Input label="Value in USDT" type="number" placeholder="e.g. 100" value={usdtVal} onChange={e => setUsdtSell(e.target.value)} />
              </>
            ) : (
              <div className="relative">
                <Input label={mode === 'buy' ? 'Amount in USDT' : `Amount in ${selected.symbol}`} type="number" placeholder={mode === 'buy' ? 'e.g. 50' : 'e.g. 0.01'} value={amount} onChange={e => setAmount(e.target.value)} />
                <MaxBtn onClick={() => setAmount(String(mode === 'buy' ? Math.round((w?.available ?? 0) / db.settings.bdtPerUsd * 100) / 100 : (w?.holdings[selected.symbol] ?? 0)))} />
              </div>
            )}
            {Number(amount) > 0 && <p className="text-sm text-slate-500">You {mode === 'buy' ? `receive ≈ ${buyPreview.toFixed(selected.symbol === 'USDT' ? 2 : 6)} ${selected.symbol}` : `receive ≈ ${fmtUSDT(sellPreview)}`}. Final executable price is confirmed at execution.</p>}
            <Btn className="w-full py-3.5" variant={mode === 'buy' ? 'primary' : 'danger'} disabled={!Number(amount)} onClick={trade}>{mode === 'buy' ? 'Buy' : 'Sell'} {selected.symbol}</Btn>
          </div>
        )}
      </Modal>
      <SuccessModal open={!!okModal} onClose={() => setOkModal(null)} title={okModal?.title ?? ''} rows={okModal?.rows ?? []} />
      <ResultModal open={!!errMsg} onClose={() => setErrMsg('')} kind="error" title="Trade failed" body={errMsg} />
    </div>
  )
}
