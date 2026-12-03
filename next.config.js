/* eslint-disable @typescript-eslint/no-require-imports -- next.config.js
   is a CommonJS module by convention; `import` would require renaming
   the file to .mjs which breaks the Vercel + standalone-build pipeline. */
const path = require("path");

// The browser client checks NEXT_PUBLIC_* env vars. If the operator only sets
// the BRAVO_* names (matching server-side conventions), mirror them here so
// the public client still resolves.
process.env.NEXT_PUBLIC_SUPABASE_URL ||= process.env.BRAVO_SUPABASE_URL || "";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= process.env.BRAVO_SUPABASE_ANON_KEY || "";

// The Cloudflare Worker build (OpenNext): CF_MIGRATION_BUILD=1, set by
// deploy-cloudflare.yml, ci.yml and wrangler_tool.py builds. Every Worker-only
// setting below reads this one value.
const WORKER_BUILD = process.env.CF_MIGRATION_BUILD === "1";

// The browser features the app turns off (Permissions-Policy, in headers() below). Built from one list, so the
// one exception (Oasis Meet rooms may use the camera and microphone) can never drift from the rest of the policy.
const PERMISSIONS = { camera: "()", microphone: "()", geolocation: "(self)", payment: "()" };
const permissionsPolicy = (allow = {}) =>
  Object.entries({ ...PERMISSIONS, ...allow })
    .map(([feature, origins]) => `${feature}=${origins}`)
    .join(", ");

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Metadata always goes in <head>, for every user agent. Next 15.2+ otherwise
  // streams it into the body for any UA outside a short bot list whenever
  // generateMetadata is dynamic, as the marketing layout's is (it reads
  // headers() for the canonical). Measured 2026-10-16: Googlebot, GPTBot and
  // Chrome got title, description and canonical after </head> on 7 pages.
  // Google honours rel=canonical only in <head>; AI crawlers run no script to
  // hoist it, and on-demand AI fetchers often send a plain browser UA, which a
  // crawler-only regex would miss.
  // Cost, APP-WIDE (Codex review 2026-10-16): every route's shell waits for its
  // generateMetadata. Today that is a header read (marketing layout), a constant
  // lookup (funnel) and the form lookup the two /f pages await anyway. A new
  // generateMetadata fails tests/marketing-canonical.test.ts until it is listed
  // there, so a slow one is a decision, not an accident.
  htmlLimitedBots: /.*/,
  // @napi-rs/canvas ships a platform-native .node binary (used by
  // lib/forms/signature-crop.ts on the autofill-application route).
  // Webpack can't parse a native binary, so it must stay an external
  // server-side require instead of being bundled — otherwise the Vercel
  // Linux build fails with "Module parse failed: Unexpected character".
  // @napi-rs/canvas ships a native .node binary webpack can't parse → external.
  // pdfjs-dist added 2026-06-28: bundling it into a chunk broke its worker
  // module lookup + its require("@napi-rs/canvas") (stale /vercel/path0 build
  // path → "fake worker failed" / "Cannot find module" on Vercel). Keeping it
  // external makes it run from node_modules with normal resolution — and copies
  // its wasm/fonts/cmaps/worker subdirs into the function alongside it.
  // @libsql/client + libsql added 2026-08-06: the Turso data-plane hybrid makes
  // supabase-server.ts import @libsql/client on every route, so its native
  // bindings now get traced — they must stay external or the build fails
  // (seen on nostalgic-requests' first Turso deploy).
  serverExternalPackages: ["@napi-rs/canvas", "pdfjs-dist", "@libsql/client", "libsql"],
  // 2026-08-14: preview builds started dying with SIGKILL / out_of_memory on
  // Vercel's 8 GB build container while the same commit built fine locally and
  // in production. Nothing was leaking — the app has simply grown to sit right
  // at the ceiling, so which side of it a given build lands on is luck. Two
  // preview builds OOM'd, one production build of the identical tree passed.
  //
  // webpackMemoryOptimizations trades a little build time for a materially
  // lower peak: webpack stops retaining module sources and caches it only
  // needs for incremental rebuilds, which a one-shot CI build never does.
  // Verified present in the installed Next's config schema (15.5.18) rather
  // than assumed from the docs.
  //
  // If this stops being enough, the next lever is Vercel's Enhanced Builds
  // (bigger machine, costs money — CC's call, not an agent's).
  experimental: {
    // Vercel builds this on 4 cores / 8 GB and kept OOM-killing a build worker.
    // Three passes, and the middle one was mine being wrong:
    //
    // 1. webpackMemoryOptimizations — real, kept. Webpack stops retaining module
    //    sources and caches only useful for incremental rebuilds, which a
    //    one-shot CI build never does. Lowered the peak; not below the ceiling.
    //
    // 2. memoryBasedWorkersCount — REMOVED, it was a no-op. A reviewer said it
    //    enforces a floor of four workers and I checked the installed source
    //    rather than argue (node_modules/next/dist/build/index.js:307):
    //
    //      return Math.max(Math.min(cpus || 1, Math.floor(os.freemem() / 1e9)),
    //        4);   // enforce a minimum of 4 workers
    //
    //    The default with no config is also 4, so on this box it changed
    //    nothing. I had shipped it as a fix.
    //
    // 3. cpus — the actual lever. It is checked FIRST in getNumberOfWorkers and
    //    returns directly, with no floor applied:
    //
    //      if (config.experimental.cpus && cpus !== defaultConfig...cpus)
    //        return config.experimental.cpus;
    //
    //    Two workers instead of four halves the concurrent build memory. It
    //    costs build time, which is the right thing to spend when the scarce
    //    resource is RAM and the failure mode is a SIGKILL.
    //
    // 4. THE ACTUAL CAUSE, found 2026-08-16 by measuring instead of reasoning.
    //    The build does not need 8 GB and never did. Capping V8's heap and
    //    rebuilding from a cold .next:
    //
    //      --max-old-space-size=3072  -> Compiled successfully in 39.8s, 40/40
    //      --max-old-space-size=2048  -> Compiled successfully in 38.8s, 40/40
    //
    //    Real per-worker demand is under 2 GB. What kills the Vercel build is
    //    that V8 with NO cap sizes its heap against the CONTAINER, so each
    //    worker grows toward 8 GB whether or not it needs to. Two of them do it
    //    at once, the container runs out, and one gets SIGKILLed. That is why
    //    the failures burn 38-46 minutes first — a GC death spiral at the
    //    ceiling, making no progress — and why the identical tree passes as
    //    often as it fails. It was never a leak or a size problem; it was an
    //    unbounded heap on a bounded machine.
    //
    //    Fixed in vercel.json, not here: Next has no config knob for the heap,
    //    so the cap rides on the buildCommand as
    //    `NODE_OPTIONS='--max-old-space-size=5120' next build`.
    //
    // 5. WHY ONE WORKER AND 5 GB RATHER THAN TWO AND 3 GB. The first attempt was
    //    3072 x 2, sized from the local measurement above. Vercel rejected the
    //    premise: a worker hit that ceiling and aborted in 36 SECONDS.
    //
    //      FATAL ERROR: Reached heap limit Allocation failed
    //      Next.js build worker exited with code: null and signal: SIGABRT
    //
    //    The local number was measured on a build with no cache, because the
    //    test did `rm -rf .next` first. Vercel restores one — "Restored build
    //    cache from previous deployment" — and deserializing that cache lives
    //    in the same heap, so the real ceiling there is higher than anything a
    //    cold local build can show. Measuring the wrong machine measured the
    //    wrong number.
    //
    //    So: cpus 1 instead of 2, and the freed budget goes to the one worker.
    //
    // 6. 5 GB WAS STILL TOO MUCH, and the reason is a property of NODE_OPTIONS I
    //    had not accounted for: it applies to EVERY node process in the build,
    //    not just the compile worker. Parent and worker were each entitled to
    //    5 GB — a ~10 GB ceiling against an 8 GB container. It held for a dozen
    //    builds and then production died at 72 seconds with a container SIGKILL
    //    (not V8's own heap error, which is the tell: the worker was still under
    //    its cap when the CONTAINER ran out).
    //
    //    "Fits with room" in note 5 was arithmetic on one process. The cap has to
    //    be sized for the SUM. 4 GB keeps the worker above its measured need
    //    (>3 GB with Vercel's restored build cache — 3072 failed in 36s) while
    //    leaving the parent and install room inside 8 GB.
    //
    //    Build time is the cost of a low cpus count, and it is the right thing to
    //    spend when the scarce resource is RAM and the failure mode is a
    //    production deploy that errors while the old build keeps serving — which
    //    is exactly how this went unnoticed until someone checked the deploy
    //    state rather than the HTTP status.
    //
    //    NODE_OPTIONS reaches the workers, which is the half worth checking
    //    rather than assuming — jest-worker children inherit the parent env.
    //    Verified by setting an absurd 180 MB cap and watching the failure land
    //    where it should: "Next.js build worker exited with code: 134", V8's own
    //    heap error inside the WORKER, not a container SIGKILL.
    //
    //    Bonus: a capped build that genuinely runs out now fails in seconds with
    //    "JavaScript heap out of memory" instead of thrashing for 46 minutes and
    //    dying to an opaque signal.
    //
    // Enhanced Builds (a bigger machine, costs money) is therefore NOT needed,
    // and was the wrong lever to reach for — it would have paid to accommodate
    // an unbounded heap rather than bounding it.
    webpackMemoryOptimizations: true,
    // 1, not 2 — see note 5 above. Two workers each entitled to a multi-GB heap
    // is what exhausted the container; one worker cannot race itself.
    cpus: 1,
    // NOT staleTimes.dynamic > 0 (considered 2026-09-29 for tab switching).
    // Many client components save with fetch() and update their own state
    // without router.refresh(); with a client router cache, clicking away and
    // back would show the page as it was BEFORE the save. Wrong data is worse
    // than a slow tab. Speed comes from loading.tsx boundaries, warm-on-intent
    // prefetch and faster server renders instead.
    //
    // Stated explicitly because of the `webpack` function below: when a config
    // has a webpack function and this flag is unset, Next turns the build
    // worker OFF (next/dist/build/index.js, useBuildWorker). The build has
    // always run in the build worker; this keeps it there.
    webpackBuildWorker: true,
  },
  // ONE COPY OF EACH SERVER MODULE IN THE WORKER (2026-10-02).
  //
  // Next splits the Node server compile with webpack's production defaults
  // plus { chunks: "all", minChunks: 2 } (next/dist/build/webpack-config.js).
  // Two of those defaults are tuned for browser downloads: a shared chunk is
  // only made when it holds at least 20 KB (minSize), and one entry may be
  // split into at most 30 chunks (maxInitialRequests, maxAsyncRequests). The
  // server has ~540 route entries, so every module that a set of routes shares
  // and that misses either limit was COPIED into each of those routes instead
  // of shared. OpenNext puts every entry and chunk into the one Cloudflare
  // Worker, and those copies counted against its 64 MiB upload limit.
  //
  // For the Worker build only, lift both limits: webpack then emits each
  // shared module once, in a chunk the routes that use it load. The modules
  // and their code are unchanged, and each still runs once per isolate, as
  // before: webpack's module cache is keyed by module id, so a copied factory
  // never ran twice. The split chunks stay unnamed, so their files keep the
  // numeric names that OpenNext's webpack-runtime patch inlines (/^\d+\.js$/,
  // @opennextjs/cloudflare patches/ast/webpack-runtime.js). A named cache
  // group would be skipped by that patch and fail at runtime with
  // "Unknown chunk", so do not add one here.
  webpack(config, { dev, isServer, nextRuntime }) {
    const split = config.optimization && config.optimization.splitChunks;
    if (!dev && isServer && nextRuntime === "nodejs" && WORKER_BUILD && split) {
      config.optimization.splitChunks = {
        ...split,
        minSize: 0,
        maxInitialRequests: Infinity,
        maxAsyncRequests: Infinity,
      };
    }
    return config;
  },
  outputFileTracingRoot: path.join(__dirname),
  // lib/prompts/index.ts reads the .txt + .json prompt files at module init
  // via fs.readFileSync. Next.js's static tracer doesn't follow runtime paths,
  // so without an explicit include the prompts don't ship and the AI scoring
  // routes 500 on cold start with "ENOENT".
  outputFileTracingIncludes: {
    // 2026-08-29 (Cloudflare migration): the OpenNext bundle step needs the
    // COMPLETE @libsql/client family in the traced tree — the default trace
    // copies it partially ("lib-esm/web.js not found") and hrana's ws shim
    // not at all. Gated on CF_MIGRATION_BUILD (set by wrangler_tool.py builds
    // only): a global include participates in VERCEL function packaging too
    // and would bloat every function there (codex audit 2026-08-30).
    ...(WORKER_BUILD
      ? {
          "/**/*": [
            "./node_modules/@libsql/client/**/*",
            "./node_modules/@libsql/core/**/*",
            "./node_modules/@libsql/hrana-client/**/*",
            "./node_modules/@libsql/isomorphic-ws/**/*",
            "./node_modules/@libsql/isomorphic-fetch/**/*",
            "./node_modules/js-base64/**/*",
          ],
        }
      : {}),
    "/api/leads/*/score": ["./lib/prompts/**/*"],
    "/api/leads/*/next-action": ["./lib/prompts/**/*"],
    // Added 2026-06-07 after Playwright UI sweep caught the new
    // compose-checkin route 500'ing in production with ENOENT on
    // oasis-lead-scoring.txt — same root cause as the prior two
    // routes: lib/prompts/index.ts loads the .txt files at module
    // init via fs.readFileSync, which Next.js's static tracer doesn't
    // follow. Explicit include solves it.
    "/api/leads/*/compose-checkin": ["./lib/prompts/**/*"],
    // 2026-06-28: the bank-statement watermarker (lib/forms/watermark.ts) loads
    // pdfjs-dist's image-decoder WASM + JS fallbacks + fonts/cmaps at RUNTIME by
    // path (process.cwd()/node_modules/pdfjs-dist/...). Next's static tracer
    // can't follow runtime paths, so without these includes the assets don't
    // ship and real (scanned/encrypted) statements fail to rasterize on Vercel.
    // Bundle them into every route that can trigger watermarking.
    //
    // KEEP THIS LIST IN SYNC with the routes that import the watermark chain
    // (setLeadDocumentVariant / watermarkAttachmentsForShopOut /
    // ensureApplicationThreadsWatermarked / watermarkStoredBankStatement /
    // watermarkBankStatement). To re-derive it:
    //   grep -rl "setLeadDocumentVariant\|watermarkAttachmentsForShopOut\|\
    //     ensureApplicationThreadsWatermarked\|watermarkBankStatement" app --include=route.ts
    // A route that watermarks but is MISSING here still "works" for simple PDFs
    // (the pdf-lib overlay is pure JS) but silently degrades and then fails:
    //   - public/brand/sunbiz-logo.png absent -> the mark falls back to a tiled
    //     TEXT wordmark, so the same statement gets a DIFFERENT brand depending
    //     on which route branded it;
    //   - pdfjs wasm/fonts/cmaps/worker absent -> the raster fallback dies, and
    //     the raster fallback is the ONLY path for permission-encrypted bank
    //     PDFs (a large share of real statements, which pdf-lib cannot decrypt).
    //     Net effect: "can't watermark it" on exactly the files that need it.
    ...Object.fromEntries(
      [
        "/api/bridge/exec-tool",
        "/api/applications/*/shop-out",
        "/api/applications/*/shop-out/run",
        "/api/applications/*/lender-threads/retry-all",
        "/api/applications/*/lender-threads/*/retry",
        // 2026-08-03: MISSING since the 2026-06-29 variant-toggle shipped. This
        // is the operator's "Clean | WM" switch in the lead drawer + documents
        // viewer, so the one surface whose entire job is watermarking was the
        // one surface without the watermark assets.
        "/api/lead-documents/*/watermark-variant",
        // Retained: these two no longer watermark (statements have been stored
        // CLEAN since 2026-06-29) but they still read/serve statement bytes, and
        // the includes are cheap insurance if branding is ever re-added there.
        "/api/leads/*/documents",
        "/api/forms/submit",
        // 2026-08-30: signature-crop consumer (extract-signature flow).
        "/api/internal/apply-extraction",
      ].map((route) => [
        route,
        [
          "./node_modules/pdfjs-dist/wasm/**",
          "./node_modules/pdfjs-dist/standard_fonts/**",
          "./node_modules/pdfjs-dist/cmaps/**",
          "./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs",
          // The watermark tiles this logo + registers LiberationSans-Bold (above)
          // so canvas text renders on Vercel (no system fonts there).
          "./public/brand/sunbiz-logo.png",
          // 2026-08-30 (codex audit): lib/forms/native-raster.ts now loads the
          // native raster stack via a bundler-opaque dynamic import, which
          // hides the dependency edge from output tracing too — without these
          // the packaged Vercel functions would lack the packages entirely and
          // watermark/signature-crop would silently regress to ok:false.
          // Excluded from CF builds (unreachable there; @napi-rs store entries
          // also EPERM on the Windows OpenNext copy step).
          ...(WORKER_BUILD
            ? []
            : [
                "./node_modules/@napi-rs/**",
                "./node_modules/sharp/**",
                "./node_modules/@img/**",
                "./node_modules/pdfjs-dist/legacy/**",
                "./node_modules/pdfjs-dist/package.json",
              ]),
        ],
      ]),
    ),
  },
  // Standalone output for Docker — produces .next/standalone with a
  // self-contained server.js + trimmed node_modules. No effect on Vercel
  // (Vercel uses its own builder).
  output: "standalone",
  // Public URLs stay stable. Internally these pages share the allow-listed
  // funnel route so Cloudflare does not carry duplicate App Router manifests.
  async rewrites() {
    return [
      { source: "/audit", destination: "/funnel/audit" },
      { source: "/command-center", destination: "/funnel/command-center" },
      { source: "/pricing", destination: "/funnel/pricing" },
      { source: "/onboarding", destination: "/funnel/onboarding" },
      { source: "/checkout/success", destination: "/funnel/checkout-success" },
    ];
  },
  // Cached / external links to retired routes land cleanly on a live page
  // instead of bouncing through middleware (which would return 307→/login
  // for unauthenticated visitors because the path is no longer in
  // PUBLIC_PATH_PREFIXES). 308 = permanent redirect so search engines
  // update the canonical URL.
  async redirects() {
    return [
      // The OASIS offer pages' short links (CC, 2026-10-16): one address per
      // offer, the one the Offers card copies. Temporary (307) on purpose, so a
      // later change of slug is not stuck in browsers' caches. Same list as
      // lib/offers/short-links.ts OASIS_OFFER_SHORT_PATHS (a JS config cannot
      // import TypeScript); tests/offer-short-links.test.ts fails on drift.
      // /fleet is the marketing page, so FLEET's offer is /fleet-audit;
      // /ai-audit and /vsl already have their own rules below and in app/vsl.
      { source: "/protocol", destination: "/f/oasis-ai-cc/protocol", permanent: false },
      { source: "/command", destination: "/f/oasis-ai-cc/command", permanent: false },
      { source: "/community", destination: "/f/oasis-ai-cc/community", permanent: false },
      { source: "/fleet-audit", destination: "/f/oasis-ai-cc/fleet", permanent: false },
      // The free scan's offer form (lib/site-scan/offer.ts) has no page of its own: its address is
      // the scan itself (lib/offers/short-links.ts OASIS_OFFER_SITE_PAGES), never a second form page.
      { source: "/f/oasis-ai-cc/free-scan", destination: "/scan", permanent: false },
      // The "Start here" offer's form slug is `vsl` and its address is /vsl (app/vsl/route.ts). Maven's
      // explainer films and personal-brand funnel printed /f/oasis-ai-cc/start, which never existed
      // (agent inbox, 2026-11-13: "returns 404"); a printed address stays printed, so it lands on /vsl.
      { source: "/f/oasis-ai-cc/start", destination: "/vsl", permanent: false },
      {
        // The short campaign URL is public and permanent. Next preserves the
        // query string, so UTM/source attribution reaches the canonical form.
        source: "/ai-audit",
        destination: "/f/oasis-ai-cc/ai-audit",
        permanent: true,
      },
      {
        // The entry-path page moved off the brand apex when the marketing
        // site took over "/" (2026-07-31). /welcome had been shared
        // directly, so the old URL has to keep resolving. It pointed at
        // /start until 2026-09-29, when /start was retired (F0 containment);
        // "/" is where /start itself sent a signed-in visitor, and it is the
        // marketing home for everyone else.
        source: "/welcome",
        destination: "/",
        permanent: true,
      },
      {
        source: "/command-centre-explained",
        destination: "/",
        permanent: true,
      },
      // Inbound links from the previous marketing site
      // (oasis-ai-platform-iota.vercel.app). /pricing is a first-class
      // checkout route again; only the retired /services URL consolidates
      // into /work.
      {
        source: "/services",
        destination: "/work",
        permanent: true,
      },
      // The marketing share card moved from a route that drew it on every
      // request (/opengraph-image-pwu6ef) to Next's static image file, served
      // at /opengraph-image-pwu6ef.png with a hash of the PNG's bytes in the
      // og:image URL (2026-10-02, Worker bundle diet). Pages already link the
      // new URL; this sends any old copy of the link, such as a crawler
      // re-fetching an image it cached, to the same card.
      {
        source: "/opengraph-image-pwu6ef",
        destination: "/opengraph-image-pwu6ef.png",
        permanent: true,
      },
      // The Schedule lives at /schedule. The booking brief, a few chat replies and a
      // founder's muscle memory say /team/schedule, which is where the departments
      // live (/team/sales, ...) and answered 404. Temporary on purpose (an
      // authenticated page; nothing to teach search engines).
      {
        source: "/team/schedule",
        destination: "/schedule",
        permanent: false,
      },
    ];
  },
  // Production security headers — applied to every response (including
  // static assets and 404s). Added 2026-06-06 alongside the oasisai.work
  // migration to harden the dashboard surface now that it sits at the
  // OASIS AI brand apex. CSP intentionally omitted — Next.js inlines
  // bootstrap script tags + RSC payloads, and a too-strict policy
  // breaks the App Router. Add CSP via report-only mode in a follow-up
  // if XSS becomes a real concern.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          // Lock browser into MIME-correct interpretation — defends
          // against attacker-uploaded files being interpreted as
          // scripts.
          { key: "X-Content-Type-Options", value: "nosniff" },
          // Prevent the dashboard from being framed by any other site.
          // SAMEORIGIN over DENY so the desktop Electron wrapper (which
          // loads the dashboard in a BrowserView pointed at oasisai.work)
          // keeps working.
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          // Don't send full referrer cross-origin. strict-origin-when-cross-origin
          // matches what most modern browsers default to but pins it.
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          // Disable browser features the dashboard doesn't need —
          // prevents an XSS-able vulnerability in a sub-component from
          // turning into a microphone/camera/geolocation hijack.
          { key: "Permissions-Policy", value: permissionsPolicy() },
          // HTTPS-only for the next 2 years across every subdomain
          // (oasisai.work + bridge.oasisai.work + www.oasisai.work).
          // Safe to enable because the migration today established all
          // surfaces over HTTPS — the marketing-site fallback that used
          // to risk an HTTP downgrade is gone.
          { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
        ],
      },
      {
        // Oasis Meet rooms (app/meet/[code]) are the one page that uses the camera and microphone: a call.
        // With the rule above alone, getUserMedia answers NotAllowedError on /meet and nobody can be seen or
        // heard. Later rules override earlier ones for the same header key (Next.js headers(); OpenNext's
        // getNextConfigHeaders keeps that order), so every other page keeps camera=() and microphone=().
        source: "/meet/:path*",
        headers: [{ key: "Permissions-Policy", value: permissionsPolicy({ camera: "(self)", microphone: "(self)" }) }],
      },
      // A client's private Free AI Audit (app/your-audit/[token]), its PDF print
      // view (app/audit-print) and their API: never indexed, never cached, and
      // the token in the address never leaves this site as a referrer. Later
      // rules win for the same key (see /meet above).
      //
      // The pages say "same-origin", NOT "no-referrer": under no-referrer a
      // browser sends `Origin: null` on the Pay form's POST, and the pay route's
      // same-origin check refuses every real client (review of PR #732, seen in
      // Chromium). same-origin still sends nothing to any other site. The API
      // keeps no-referrer, so the 303 from Pay to Stripe carries no address.
      ...[
        ["/your-audit/:path*", "same-origin"],
        ["/audit-print/:path*", "same-origin"],
        ["/api/your-audit/:path*", "no-referrer"],
      ].map(([source, referrer]) => ({
        source,
        headers: [
          { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" },
          { key: "Referrer-Policy", value: referrer },
          { key: "Cache-Control", value: "no-store, max-age=0" },
        ],
      })),
    ];
  },
};

module.exports = nextConfig;
