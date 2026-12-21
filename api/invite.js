// Referral invite landing: /r/CODE
// Link-preview crawlers (WhatsApp, Facebook, Telegram...) read the Open
// Graph tags below and show the $5 signup-bonus banner; real visitors are
// redirected instantly to registration with the code pre-applied.
export default function handler(req, res) {
  const code = String(req.query.code || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 32)
  const target = 'https://novawallet.pp.ua/register' + (code ? '?ref=' + encodeURIComponent(code) : '')
  const title = 'Get a $5 Sign-up Bonus — NovaWallet'
  const desc = 'Join NovaWallet with a referral code and complete KYC — $5 credited instantly to your wallet. Send money, trade crypto, stake and earn.'
  const img = 'https://novawallet.pp.ua/og-referral.png'
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title}</title>
<meta name="description" content="${desc}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="NovaWallet">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${desc}">
<meta property="og:image" content="${img}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:url" content="https://novawallet.pp.ua/r/${code}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${title}">
<meta name="twitter:description" content="${desc}">
<meta name="twitter:image" content="${img}">
<meta http-equiv="refresh" content="0;url=${target}">
<script>location.replace(${JSON.stringify(target)})</script>
</head>
<body style="font-family:system-ui,sans-serif;background:#0a0d24;color:#fff;text-align:center;padding:48px 20px">
<p>Opening NovaWallet… <a href="${target}" style="color:#22d3ee">Tap here if nothing happens</a></p>
</body>
</html>`
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.setHeader('Cache-Control', 'public, max-age=3600')
  res.status(200).send(html)
}
