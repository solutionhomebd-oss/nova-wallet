// Generates static, crawler-readable HTML for the public SEO pages from
// src/lib/seoContent.json (single source of truth; the React app renders
// the same content for in-app navigation via src/pages/PublicPages.tsx).
// Run after editing seoContent.json:  node scripts/generate-seo-pages.mjs
// Output is committed under public/ so Vercel serves it directly.
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const data = JSON.parse(readFileSync(join(root, 'src/lib/seoContent.json'), 'utf8'))
const SITE = 'https://novawallet.pp.ua'
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const CSS = `
:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#020617;color:#e2e8f0;line-height:1.65}
a{color:#a78bfa}header{position:sticky;top:0;background:rgba(2,6,23,.92);backdrop-filter:blur(8px);border-bottom:1px solid #1e293b}
.wrap{max-width:52rem;margin:0 auto;padding:0 1.25rem}
nav{display:flex;align-items:center;gap:1.25rem;padding:.9rem 0;flex-wrap:wrap}nav .brand{font-weight:800;color:#fff;text-decoration:none;font-size:1.15rem}
nav a{color:#cbd5e1;text-decoration:none;font-size:.95rem}nav a:hover{color:#fff}nav .sp{flex:1}
.btn{display:inline-block;background:linear-gradient(135deg,#7c3aed,#4f46e5);color:#fff!important;padding:.7rem 1.4rem;border-radius:.9rem;font-weight:700;text-decoration:none}
.hero{background:linear-gradient(135deg,#6d28d9,#7e22ce 55%,#3730a3);padding:3.5rem 0 3rem;color:#fff}
h1{font-size:clamp(1.9rem,5vw,2.9rem);line-height:1.15;margin:0 0 1rem}h2{color:#fff;font-size:1.45rem;margin:2.4rem 0 .7rem}h3{color:#f1f5f9}
.lead{font-size:1.12rem;color:#ede9fe;max-width:42rem}p{color:#cbd5e1}li{color:#cbd5e1;margin:.35rem 0}
main{padding-bottom:3rem}.card{background:#0f172a;border:1px solid #1e293b;border-radius:1.25rem;padding:1.4rem;margin:1rem 0}
details{background:#0f172a;border:1px solid #1e293b;border-radius:1rem;padding:1rem 1.25rem;margin:.6rem 0}summary{cursor:pointer;font-weight:700;color:#f1f5f9}
.cta{background:linear-gradient(135deg,#6d28d9,#3730a3);border-radius:1.5rem;padding:2rem;text-align:center;margin:3rem 0;color:#fff}
.cta .btn{background:#fff;color:#6d28d9!important}footer{border-top:1px solid #1e293b;padding:2rem 0;color:#94a3b8;font-size:.9rem}
footer a{color:#94a3b8;margin-right:1.1rem}.meta{color:#a5b4fc;font-size:.9rem;font-weight:600}
.post{display:block;text-decoration:none}.post h2{margin:.2rem 0}.post:hover{border-color:#7c3aed}
`

function shell({ path, title, description, type = 'website', schema, body }) {
  const url = SITE + path
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}" />
<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1" />
<meta name="theme-color" content="#020617" />
<link rel="icon" type="image/png" href="/favicon.png" />
<link rel="canonical" href="${url}" />
<meta property="og:type" content="${type}" />
<meta property="og:site_name" content="NovaWallet" />
<meta property="og:url" content="${url}" />
<meta property="og:title" content="${esc(title)}" />
<meta property="og:description" content="${esc(description)}" />
<meta property="og:image" content="${SITE}/icons/icon-512.png" />
<meta property="og:locale" content="en_US" />
<meta name="twitter:card" content="summary" />
<meta name="twitter:title" content="${esc(title)}" />
<meta name="twitter:description" content="${esc(description)}" />
<meta name="twitter:image" content="${SITE}/icons/icon-512.png" />
<script type="application/ld+json">${JSON.stringify(schema)}</script>
<style>${CSS}</style>
</head>
<body>
<header><div class="wrap"><nav>
<a class="brand" href="/">NovaWallet</a>
<a href="/earn-usdt">Earn USDT</a><a href="/usdt-staking">Staking</a><a href="/crypto-card">Crypto Card</a><a href="/blog">Blog</a>
<span class="sp"></span><a href="/login">Log in</a><a class="btn" href="/register">Create free account</a>
</nav></div></header>
${body}
<footer><div class="wrap">
<p><strong style="color:#fff">NovaWallet</strong> — your money &amp; crypto, one global wallet.</p>
<p><a href="/earn-usdt">Earn USDT</a><a href="/usdt-staking">USDT Staking</a><a href="/crypto-card">Crypto Card</a><a href="/blog">Blog</a><a href="/register">Register</a><a href="/login">Log in</a><a href="/terms">Terms</a><a href="/privacy">Privacy</a></p>
<p>Support: support@novawallet.pp.ua · Crypto involves risk. Rewards and staking rates can change; check current terms in the app.</p>
</div></footer>
</body>
</html>
`
}

const org = { '@type': 'Organization', '@id': SITE + '/#organization', name: 'NovaWallet', url: SITE + '/', logo: SITE + '/icons/icon-512.png' }
const faqSchema = (faqs) => ({
  '@type': 'FAQPage',
  mainEntity: faqs.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })),
})
const sectionsHtml = (sections) => sections.map((s) => `
<h2>${esc(s.h2)}</h2>
${(s.paras || []).map((p) => `<p>${esc(p)}</p>`).join('\n')}
${s.bullets?.length ? `<ul>${s.bullets.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>` : ''}`).join('\n')
const faqsHtml = (faqs) => faqs?.length ? `<h2>Frequently asked questions</h2>${faqs.map((f) => `<details><summary>${esc(f.q)}</summary><p>${esc(f.a)}</p></details>`).join('\n')}` : ''
const ctaHtml = (text) => `<div class="cta"><h2 style="margin-top:0">${esc(text || 'Start with NovaWallet today')}</h2><p style="color:#ede9fe">Create a free account and explore deposits, staking, earn rewards and more.</p><a class="btn" href="/register">Create free account</a></div>`
const relatedHtml = (current) => {
  const links = [
    ['/earn-usdt', 'Earn USDT rewards'], ['/usdt-staking', 'USDT staking plans'],
    ['/crypto-card', 'NovaWallet crypto card'], ['/blog', 'Guides and blog'],
  ].filter(([href]) => href !== current)
  return `<h2>Explore NovaWallet</h2><ul>${links.map(([href, label]) => `<li><a href="${href}">${label}</a></li>`).join('')}</ul>`
}

let count = 0
const write = (rel, html) => {
  const file = join(root, 'public', rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, html)
  count++
  console.log('wrote public/' + rel)
}

for (const page of data.pages) {
  const path = '/' + page.slug
  const schema = { '@context': 'https://schema.org', '@graph': [org,
    { '@type': 'WebPage', '@id': SITE + path, url: SITE + path, name: page.title, description: page.description, isPartOf: { '@id': SITE + '/#website' } },
    ...(page.faqs?.length ? [faqSchema(page.faqs)] : [])] }
  write(page.slug + '/index.html', shell({ path, title: page.title, description: page.description, schema, body: `
<section class="hero"><div class="wrap"><h1>${esc(page.h1)}</h1><p class="lead">${esc(page.intro)}</p><p><a class="btn" href="/register">Create free account</a></p></div></section>
<main><div class="wrap">${sectionsHtml(page.sections)}${faqsHtml(page.faqs)}${ctaHtml(page.cta)}${relatedHtml(path)}</div></main>` }))
}

write('blog/index.html', shell({
  path: '/blog', title: 'NovaWallet Blog — USDT Guides, Staking & Wallet Safety',
  description: 'Practical guides from NovaWallet: how to earn USDT online, how USDT staking works, crypto wallet safety, and sending USDT worldwide.',
  schema: { '@context': 'https://schema.org', '@graph': [org, { '@type': 'Blog', '@id': SITE + '/blog', url: SITE + '/blog', name: 'NovaWallet Blog',
    blogPost: data.posts.map((p) => ({ '@type': 'BlogPosting', headline: p.title, url: `${SITE}/blog/${p.slug}`, datePublished: p.date })) }] },
  body: `<section class="hero"><div class="wrap"><h1>NovaWallet Blog</h1><p class="lead">Practical guides on earning USDT, staking, wallet safety and sending money worldwide.</p></div></section>
<main><div class="wrap">${data.posts.map((p) => `<a class="card post" href="/blog/${p.slug}"><p class="meta">${esc(p.date)} · ${p.readMins} min read</p><h2>${esc(p.h1)}</h2><p>${esc(p.description)}</p></a>`).join('\n')}${ctaHtml()}${relatedHtml('/blog')}</div></main>`,
}))

for (const post of data.posts) {
  const path = '/blog/' + post.slug
  const schema = { '@context': 'https://schema.org', '@graph': [org,
    { '@type': 'Article', '@id': SITE + path, headline: post.title, description: post.description, datePublished: post.date, dateModified: post.date,
      author: { '@id': SITE + '/#organization' }, publisher: { '@id': SITE + '/#organization' }, mainEntityOfPage: SITE + path, image: SITE + '/icons/icon-512.png' },
    ...(post.faqs?.length ? [faqSchema(post.faqs)] : [])] }
  write('blog/' + post.slug + '/index.html', shell({ path, title: post.title, description: post.description, type: 'article', schema, body: `
<section class="hero"><div class="wrap"><p class="meta">${esc(post.date)} · ${post.readMins} min read · NovaWallet Blog</p><h1>${esc(post.h1)}</h1><p class="lead">${esc(post.intro)}</p></div></section>
<main><div class="wrap">${sectionsHtml(post.sections)}${faqsHtml(post.faqs)}${ctaHtml()}${relatedHtml(path)}
<h2>More guides</h2><ul>${data.posts.filter((p) => p.slug !== post.slug).map((p) => `<li><a href="/blog/${p.slug}">${esc(p.h1)}</a></li>`).join('')}</ul></div></main>` }))
}
console.log(count + ' pages generated')
