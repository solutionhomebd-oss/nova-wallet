import { useEffect } from 'react'
import { Link, Navigate, useParams } from 'react-router-dom'
import { Logo } from '../components/Layout'
import seo from '../lib/seoContent.json'

/**
 * Public SEO pages (feature landings + blog). Content lives in
 * src/lib/seoContent.json; scripts/generate-seo-pages.mjs renders the same
 * content to static HTML under public/ so crawlers that don't run JS
 * (Bing, social scrapers) still see full text, meta and schema.
 * These components cover in-app navigation to the same URLs.
 */

type Section = { h2: string; paras?: string[]; bullets?: string[] }
type Faq = { q: string; a: string }
type Page = { slug: string; title: string; description: string; h1: string; intro: string; sections: Section[]; faqs?: Faq[]; cta?: string }
type Post = Page & { date: string; readMins: number }

const pages = seo.pages as Page[]
const posts = seo.posts as Post[]
const SITE = 'https://novawallet.pp.ua'

/** Per-route title/meta/canonical/OG + JSON-LD, restored on unmount. */
function usePageMeta(path: string, title: string, description: string, schema: object) {
  useEffect(() => {
    const prevTitle = document.title
    document.title = title
    const set = (sel: string, attr: string, val: string) => {
      const el = document.head.querySelector(sel) as HTMLElement | null
      const old = el?.getAttribute(attr) ?? null
      el?.setAttribute(attr, val)
      return () => { if (el && old !== null) el.setAttribute(attr, old) }
    }
    const undo = [
      set('meta[name="description"]', 'content', description),
      set('link[rel="canonical"]', 'href', SITE + path),
      set('meta[property="og:url"]', 'content', SITE + path),
      set('meta[property="og:title"]', 'content', title),
      set('meta[property="og:description"]', 'content', description),
      set('meta[name="twitter:title"]', 'content', title),
      set('meta[name="twitter:description"]', 'content', description),
    ]
    const ld = document.createElement('script')
    ld.type = 'application/ld+json'
    ld.textContent = JSON.stringify(schema)
    document.head.appendChild(ld)
    return () => { document.title = prevTitle; undo.forEach((u) => u()); ld.remove() }
  }, [path, title, description, schema])
}

const faqSchema = (faqs: Faq[]) => ({
  '@type': 'FAQPage',
  mainEntity: faqs.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })),
})

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-dvh bg-slate-50 dark:bg-slate-950">
      <header className="sticky top-0 z-40 bg-white/90 dark:bg-slate-950/90 backdrop-blur border-b border-slate-200/70 dark:border-slate-800">
        <div className="mx-auto max-w-4xl px-4 sm:px-5">
          <div className="flex items-center gap-3 sm:gap-5 py-3">
            <Link to="/" aria-label="NovaWallet home" className="shrink-0"><Logo size={30} /></Link>
            <nav className="hidden md:flex items-center gap-5 text-sm font-semibold text-slate-600 dark:text-slate-300">
              <Link className="hover:text-violet-600 whitespace-nowrap" to="/earn-usdt">Earn USDT</Link>
              <Link className="hover:text-violet-600 whitespace-nowrap" to="/usdt-staking">Staking</Link>
              <Link className="hover:text-violet-600 whitespace-nowrap" to="/crypto-card">Crypto Card</Link>
              <Link className="hover:text-violet-600 whitespace-nowrap" to="/blog">Blog</Link>
            </nav>
            <span className="flex-1" />
            <Link className="text-sm font-semibold text-slate-600 dark:text-slate-300 whitespace-nowrap shrink-0" to="/login">Log in</Link>
            <Link className="rounded-xl bg-gradient-to-br from-violet-700 to-indigo-700 text-white text-sm font-bold px-3.5 sm:px-4 py-2.5 whitespace-nowrap shrink-0" to="/register">Create free account</Link>
          </div>
          <nav className="md:hidden flex items-center gap-1 overflow-x-auto no-scrollbar -mx-1 px-1 pb-2.5 text-sm font-semibold text-slate-600 dark:text-slate-300" aria-label="Explore">
            <Link className="whitespace-nowrap rounded-full bg-slate-100 dark:bg-slate-900 px-3.5 py-1.5" to="/earn-usdt">Earn USDT</Link>
            <Link className="whitespace-nowrap rounded-full bg-slate-100 dark:bg-slate-900 px-3.5 py-1.5" to="/usdt-staking">Staking</Link>
            <Link className="whitespace-nowrap rounded-full bg-slate-100 dark:bg-slate-900 px-3.5 py-1.5" to="/crypto-card">Crypto Card</Link>
            <Link className="whitespace-nowrap rounded-full bg-slate-100 dark:bg-slate-900 px-3.5 py-1.5" to="/blog">Blog</Link>
          </nav>
        </div>
      </header>
      {children}
      <footer className="border-t border-slate-200/70 dark:border-slate-800">
        <div className="mx-auto max-w-4xl px-5 py-10 grid grid-cols-2 sm:grid-cols-4 gap-8 text-sm">
          <div className="col-span-2 sm:col-span-1">
            <p className="font-extrabold text-slate-900 dark:text-white">NovaWallet</p>
            <p className="mt-2 text-slate-500 dark:text-slate-400 leading-relaxed">Your money &amp; crypto, one global wallet.</p>
            <p className="mt-3 text-slate-500 dark:text-slate-400">Support:<br /><a className="font-semibold text-violet-600 dark:text-violet-400" href="mailto:support@novawallet.pp.ua">support@novawallet.pp.ua</a></p>
          </div>
          <nav aria-label="Product">
            <p className="font-bold text-slate-900 dark:text-white">Product</p>
            <ul className="mt-3 space-y-2.5 font-semibold text-slate-500 dark:text-slate-400">
              <li><Link className="hover:text-violet-600" to="/earn-usdt">Earn USDT</Link></li>
              <li><Link className="hover:text-violet-600" to="/usdt-staking">USDT Staking</Link></li>
              <li><Link className="hover:text-violet-600" to="/crypto-card">Crypto Card</Link></li>
            </ul>
          </nav>
          <nav aria-label="Company">
            <p className="font-bold text-slate-900 dark:text-white">Company</p>
            <ul className="mt-3 space-y-2.5 font-semibold text-slate-500 dark:text-slate-400">
              <li><Link className="hover:text-violet-600" to="/blog">Blog</Link></li>
              <li><Link className="hover:text-violet-600" to="/terms">Terms</Link></li>
              <li><Link className="hover:text-violet-600" to="/privacy">Privacy</Link></li>
            </ul>
          </nav>
          <nav aria-label="Account">
            <p className="font-bold text-slate-900 dark:text-white">Account</p>
            <ul className="mt-3 space-y-2.5 font-semibold text-slate-500 dark:text-slate-400">
              <li><Link className="hover:text-violet-600" to="/register">Register</Link></li>
              <li><Link className="hover:text-violet-600" to="/login">Log in</Link></li>
            </ul>
          </nav>
        </div>
        <div className="border-t border-slate-200/70 dark:border-slate-800">
          <p className="mx-auto max-w-4xl px-5 py-4 text-xs text-slate-400 dark:text-slate-500 leading-relaxed">Crypto involves risk. Rewards and staking rates can change; check current terms in the app.</p>
        </div>
      </footer>
    </div>
  )
}

function Sections({ sections }: { sections: Section[] }) {
  return <>{sections.map((s) => (
    <section key={s.h2}>
      <h2 className="mt-10 text-2xl font-extrabold text-slate-900 dark:text-white">{s.h2}</h2>
      {(s.paras ?? []).map((p, i) => <p key={i} className="mt-3 leading-relaxed text-slate-600 dark:text-slate-300">{p}</p>)}
      {s.bullets?.length ? (
        <ul className="mt-3 list-disc pl-6 space-y-1.5 text-slate-600 dark:text-slate-300">
          {s.bullets.map((b) => <li key={b}>{b}</li>)}
        </ul>) : null}
    </section>))}</>
}

function Faqs({ faqs }: { faqs?: Faq[] }) {
  if (!faqs?.length) return null
  return (
    <>
      <h2 className="mt-12 text-2xl font-extrabold text-slate-900 dark:text-white">Frequently asked questions</h2>
      <div className="mt-4 space-y-3">
        {faqs.map((f) => (
          <details key={f.q} className="group rounded-3xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 px-5 py-4">
            <summary className="cursor-pointer list-none font-bold text-slate-900 dark:text-white flex items-center justify-between gap-3">
              {f.q}<span className="text-violet-600 transition-transform group-open:rotate-45" aria-hidden="true">+</span>
            </summary>
            <p className="mt-2.5 text-sm text-slate-500 dark:text-slate-400 leading-relaxed">{f.a}</p>
          </details>))}
      </div>
    </>
  )
}

function Cta({ text }: { text?: string }) {
  return (
    <div className="mt-14 rounded-[2rem] bg-gradient-to-br from-violet-700 via-purple-700 to-indigo-800 text-white p-8 sm:p-10 text-center shadow-2xl shadow-violet-700/25">
      <h2 className="text-2xl sm:text-3xl font-extrabold">{text || 'Start with NovaWallet today'}</h2>
      <p className="mt-2 text-white/80 max-w-md mx-auto leading-relaxed">Create a free account and explore deposits, staking, earn rewards and more.</p>
      <Link to="/register" className="mt-6 inline-flex items-center justify-center rounded-2xl bg-white px-8 py-4 text-base font-extrabold text-violet-700 hover:bg-violet-50 transition">Create free account</Link>
    </div>
  )
}

function Related({ current }: { current: string }) {
  const links: [string, string][] = [
    ['/earn-usdt', 'Earn USDT rewards'], ['/usdt-staking', 'USDT staking plans'],
    ['/crypto-card', 'NovaWallet crypto card'], ['/blog', 'Guides and blog'],
  ]
  return (
    <>
      <h2 className="mt-12 text-2xl font-extrabold text-slate-900 dark:text-white">Explore NovaWallet</h2>
      <ul className="mt-3 list-disc pl-6 space-y-1.5">
        {links.filter(([href]) => href !== current).map(([href, label]) => (
          <li key={href}><Link className="text-violet-600 dark:text-violet-400 font-semibold hover:underline" to={href}>{label}</Link></li>))}
      </ul>
    </>
  )
}

export function PublicLandingPage() {
  const { slug } = useParams()
  const page = pages.find((p) => p.slug === slug)
  const schema = page ? {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'WebPage', '@id': SITE + '/' + page.slug, url: SITE + '/' + page.slug, name: page.title, description: page.description },
      ...(page.faqs?.length ? [faqSchema(page.faqs)] : []),
    ],
  } : {}
  usePageMeta('/' + (slug ?? ''), page?.title ?? 'NovaWallet', page?.description ?? '', schema)
  if (!page) return <Navigate to="/" replace />
  return (
    <Shell>
      <section className="bg-gradient-to-br from-violet-700 via-purple-700 to-indigo-800 text-white">
        <div className="mx-auto max-w-4xl px-5 py-14">
          <h1 className="text-3xl sm:text-5xl font-extrabold leading-tight">{page.h1}</h1>
          <p className="mt-4 text-lg text-violet-100 max-w-2xl leading-relaxed">{page.intro}</p>
          <Link to="/register" className="mt-7 inline-flex rounded-2xl bg-white px-7 py-3.5 font-extrabold text-violet-700 hover:bg-violet-50 transition">Create free account</Link>
        </div>
      </section>
      <main className="mx-auto max-w-4xl px-5 pb-16">
        <Sections sections={page.sections} />
        <Faqs faqs={page.faqs} />
        <Cta text={page.cta} />
        <Related current={'/' + page.slug} />
      </main>
    </Shell>
  )
}

export function BlogIndexPage() {
  usePageMeta('/blog', 'NovaWallet Blog — USDT Guides, Staking & Wallet Safety',
    'Practical guides from NovaWallet: how to earn USDT online, how USDT staking works, crypto wallet safety, and sending USDT worldwide.',
    { '@context': 'https://schema.org', '@type': 'Blog', '@id': SITE + '/blog', url: SITE + '/blog', name: 'NovaWallet Blog' })
  return (
    <Shell>
      <section className="bg-gradient-to-br from-violet-700 via-purple-700 to-indigo-800 text-white">
        <div className="mx-auto max-w-4xl px-5 py-14">
          <h1 className="text-3xl sm:text-5xl font-extrabold">NovaWallet Blog</h1>
          <p className="mt-4 text-lg text-violet-100 max-w-2xl leading-relaxed">Practical guides on earning USDT, staking, wallet safety and sending money worldwide.</p>
        </div>
      </section>
      <main className="mx-auto max-w-4xl px-5 pb-16 pt-8 space-y-4">
        {posts.map((p) => (
          <Link key={p.slug} to={'/blog/' + p.slug} className="block rounded-3xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 p-6 hover:border-violet-400 transition">
            <p className="text-xs font-bold text-violet-600 dark:text-violet-400">{p.date} · {p.readMins} min read</p>
            <h2 className="mt-1.5 text-xl font-extrabold text-slate-900 dark:text-white">{p.h1}</h2>
            <p className="mt-2 text-slate-500 dark:text-slate-400 leading-relaxed">{p.description}</p>
          </Link>))}
        <Cta />
        <Related current="/blog" />
      </main>
    </Shell>
  )
}

export function BlogPostPage() {
  const { slug } = useParams()
  const post = posts.find((p) => p.slug === slug)
  const schema = post ? {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'Article', '@id': SITE + '/blog/' + post.slug, headline: post.title, description: post.description,
        datePublished: post.date, dateModified: post.date, author: { '@type': 'Organization', name: 'NovaWallet' },
        publisher: { '@type': 'Organization', name: 'NovaWallet' }, mainEntityOfPage: SITE + '/blog/' + post.slug },
      ...(post.faqs?.length ? [faqSchema(post.faqs)] : []),
    ],
  } : {}
  usePageMeta('/blog/' + (slug ?? ''), post?.title ?? 'NovaWallet Blog', post?.description ?? '', schema)
  if (!post) return <Navigate to="/blog" replace />
  return (
    <Shell>
      <section className="bg-gradient-to-br from-violet-700 via-purple-700 to-indigo-800 text-white">
        <div className="mx-auto max-w-4xl px-5 py-14">
          <p className="text-sm font-bold text-violet-200">{post.date} · {post.readMins} min read · NovaWallet Blog</p>
          <h1 className="mt-2 text-3xl sm:text-5xl font-extrabold leading-tight">{post.h1}</h1>
          <p className="mt-4 text-lg text-violet-100 max-w-2xl leading-relaxed">{post.intro}</p>
        </div>
      </section>
      <main className="mx-auto max-w-4xl px-5 pb-16">
        <Sections sections={post.sections} />
        <Faqs faqs={post.faqs} />
        <Cta />
        <h2 className="mt-12 text-2xl font-extrabold text-slate-900 dark:text-white">More guides</h2>
        <ul className="mt-3 list-disc pl-6 space-y-1.5">
          {posts.filter((p) => p.slug !== post.slug).map((p) => (
            <li key={p.slug}><Link className="text-violet-600 dark:text-violet-400 font-semibold hover:underline" to={'/blog/' + p.slug}>{p.h1}</Link></li>))}
        </ul>
        <Related current={'/blog/' + post.slug} />
      </main>
    </Shell>
  )
}
