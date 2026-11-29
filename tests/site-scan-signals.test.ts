/**
 * tests/site-scan-signals.test.ts — lib/site-scan/signals.ts on fixture HTML, no network.
 *
 * Run: node --conditions=react-server --import tsx tests/site-scan-signals.test.ts
 */
import assert from "node:assert/strict";
import { extractSignals, tidyName } from "../lib/site-scan/signals";
import { decodeEntities, isLegalPage, pagesToRead, runSiteChecks, type PageSnapshot } from "../lib/ai-audit/site-checks";

function page(url: string, html: string, status = 200): PageSnapshot {
  return { url, finalUrl: url, status, contentType: "text/html", html, bytes: html.length, ms: 300, truncated: false };
}

const HOME = `<!doctype html><html lang="en-CA"><head>
<title>JW Plumbing &amp; Heating | Emergency plumber in Montreal</title>
<meta name="description" content="Plumbing, heating and drain repairs across Montreal and Laval since 1985.">
<meta property="og:site_name" content="JW Plumbing &amp; Heating">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Plumber","name":"JW Plumbing & Heating","address":{"@type":"PostalAddress","addressLocality":"Montréal","addressRegion":"QC"},"makesOffer":[{"@type":"Offer","itemOffered":{"@type":"Service","name":"Drain cleaning"}}]}</script>
<script src="https://www.googletagmanager.com/gtag/js?id=G-ABCDEF1234"></script>
</head><body>
<nav><a href="/services">Services</a><a href="/pricing">Pricing</a><a href="/contact">Contact</a><a href="/blog">Blog</a></nav>
<h1>Licensed plumbers, 24/7 emergency service</h1>
<p>Call us now at (514) 555-0123 or email help@jwph.example. Get a free quote today.</p>
<img src="/a.jpg" alt="Van"><img src="/b.jpg"><img src="/c.jpg">
<a href="https://www.facebook.com/jwph">Facebook</a><a href="https://instagram.com/jwph">Instagram</a>
<a href="https://calendly.com/jwph/visit">Book online</a>
<form action="/contact"><input name="email"></form>
<footer>© 2019-2024 JW Plumbing &amp; Heating. Serving Montreal and Laval.</footer>
</body></html>`;

const SERVICES = `<html><head><title>Services | JW</title></head><body><h1>Our services</h1>
<ul><li><a href="/services/water-heaters">Water heater installation</a></li><li><a href="/services/heating">Heating repair</a></li></ul>
<p>Prices start at $120 per visit.</p><script src="https://static.hotjar.com/c/hotjar-1.js"></script></body></html>`;

const BLOG = `<html><head><title>Blog</title></head><body><article><time>2026-03-04</time><h2>Frozen pipes</h2></article><article><time>2025-11-20</time></article></body></html>`;

const s = extractSignals({
  domain: "jwph.example",
  pages: [page("https://jwph.example/", HOME), page("https://jwph.example/services", SERVICES), page("https://jwph.example/blog", BLOG), page("https://jwph.example/404", "<html></html>", 404)],
});

assert.equal(s.business_name, "JW Plumbing & Heating", "og:site_name wins as the business name");
assert.equal(s.title, "JW Plumbing & Heating | Emergency plumber in Montreal");
assert.equal(s.meta_description, "Plumbing, heating and drain repairs across Montreal and Laval since 1985.");
assert.deepEqual(s.h1.slice(0, 2), ["Licensed plumbers, 24/7 emergency service", "Our services"]);
assert.equal(s.tagline, "Licensed plumbers, 24/7 emergency service");
assert.equal(s.language, "en-CA");
assert.deepEqual(s.phones, ["(514) 555-0123"]);
assert.deepEqual(s.emails, ["help@jwph.example"]);
assert.ok(s.localities.includes("Montreal") && s.localities.includes("Laval"), `localities: ${s.localities.join(",")}`);
assert.ok(s.localities.includes("Montréal") || s.localities.includes("Quebec") || s.localities.includes("QC") || s.localities.length >= 2, "schema address adds a locality");
assert.ok(s.services.includes("Drain cleaning"), "schema.org offers are services");
assert.ok(s.services.some((x) => /Water heater/i.test(x)), "services-page links are services");
assert.equal(s.pricing_mentioned, true, "a pricing page with $ amounts counts");
assert.deepEqual(s.booking_tools, ["Calendly"]);
assert.equal(s.forms_count, 1);
assert.deepEqual(s.analytics.sort(), ["Google Analytics", "Hotjar"]);
assert.deepEqual(Object.keys(s.socials).sort(), ["facebook", "instagram"]);
assert.ok(s.schema_types.includes("Plumber") && s.schema_types.includes("PostalAddress"));
assert.equal(s.copyright_year, 2024);
assert.equal(s.blog.found, true);
assert.equal(s.blog.latest_date, "2026-03-04");
assert.equal(s.images_total, 3);
assert.equal(s.images_missing_alt, 2);
assert.ok(s.internal_links >= 6, `internal ${s.internal_links}`);
assert.ok(s.external_links >= 3, `external ${s.external_links}`);
assert.ok(s.cta_phrases.includes("get a free quote") || s.cta_phrases.includes("free quote"), `ctas: ${s.cta_phrases.join("|")}`);
assert.ok(s.keywords.length > 0 && s.keywords.every((k) => k.term.length >= 4));
assert.ok(s.word_count > 30);
assert.ok(s.text_excerpt.includes("Licensed plumbers") && !s.text_excerpt.includes("<"));

// A site with no loaded pages yields the empty shape, never a throw.
const empty = extractSignals({ domain: "x.example", pages: [page("https://x.example/", "", 503)] });
assert.equal(empty.business_name, "x.example");
assert.deepEqual(empty.h1, []);
assert.equal(empty.forms_count, 0);

// A title without og:site_name: the brand after the separator when it reads as a name, else the first part.
const t = extractSignals({ domain: "y.example", pages: [page("https://y.example/", `<html><head><title>Emergency drains - Acme Plumbing Inc</title></head><body><h1>Hi</h1></body></html>`)] });
assert.equal(t.business_name, "Acme Plumbing Inc");
const t2 = extractSignals({ domain: "z.example", pages: [page("https://z.example/", `<html><head><title>Chez Lune | Brunch all day</title></head><body></body></html>`)] });
assert.equal(t2.business_name, "Chez Lune");

// Live scan 2026-11-12 (a Squarespace site): og:site_name was the whole title with a numeric
// entity, and a dropdown heading "Folder: Services" was listed as a service.
const sq = extractSignals({
  domain: "harpers.example",
  pages: [page("https://harpers.example/", `<html><head><title>Harper&#39;s Garden Centre | Hamilton, Ontario</title>
<meta property="og:site_name" content="Harper&#39;s Garden Centre &#124; Hamilton, Ontario"></head><body>
<nav><a href="/services">Folder: Services</a><a href="/services/design">Folder: Landscape design</a><a href="/products">Our products</a></nav>
<h1>Your local garden centre</h1></body></html>`)],
});
assert.equal(sq.og_site_name, "Harper's Garden Centre | Hamilton, Ontario", "numeric entities decode");
assert.equal(sq.business_name, "Harper's Garden Centre", "the name is what comes before the pipe");
assert.deepEqual(sq.services, ["Landscape design"], `a heading label is not a service: ${sq.services.join("|")}`);
// The site-health "Page title" row read the same title raw ("Harper&#39;s").
const sqTitle = runSiteChecks({ pages: [page("https://harpers.example/", `<html><head><title>Harper&#39;s Garden Centre &#124; Hamilton</title></head><body><h1>Hi</h1></body></html>`)], https: { served: true, httpRedirects: null }, sitemap: null }).find((ch) => ch.key === "title");
assert.equal(sqTitle?.detail, `The home page title is "Harper's Garden Centre | Hamilton".`);
const dash = extractSignals({ domain: "sj.example", pages: [page("https://sj.example/", `<html><head><meta property="og:site_name" content="Smith - Jones Law"></head><body></body></html>`)] });
assert.equal(dash.business_name, "Smith - Jones Law", "a hyphen is part of a name");
assert.ok(!s.services.includes("Services"), "the fixture's bare Services nav link is a heading");

// Live scan 2026-11-13 (cuisina.ca, Magento): the title "Home page | Cuisina" headed the report as
// "Home page". A page's own label is never the name, wherever it appears.
const home = extractSignals({ domain: "cuisina.example", pages: [page("https://cuisina.example/", `<html><head><title>Home page | Cuisina</title></head><body></body></html>`)] });
assert.equal(home.business_name, "Cuisina");
const accueil = extractSignals({ domain: "lune.example", pages: [page("https://lune.example/", `<html><head><title>Accueil - Fleuriste Lune</title></head><body></body></html>`)] });
assert.equal(accueil.business_name, "Fleuriste Lune");
const ogHome = extractSignals({ domain: "og.example", pages: [page("https://og.example/", `<html><head><title>Bakery Nord | Fresh bread</title><meta property="og:site_name" content="Home"></head><body></body></html>`)] });
assert.equal(ogHome.business_name, "Bakery Nord", "a generic og:site_name falls through to the title");
const onlyHome = extractSignals({ domain: "bare.example", pages: [page("https://bare.example/", `<html><head><title>Homepage</title></head><body></body></html>`)] });
assert.equal(onlyHome.business_name, "bare.example", "nothing but a page label: the domain");

// Live 2026-11-13: "Mandy Management Home" headed a report; a greeting is not part of a name either.
assert.equal(tidyName("Mandy Management Home"), "Mandy Management");
assert.equal(tidyName("Welcome to Joe's Pizza"), "Joe's Pizza");
assert.equal(tidyName("Bienvenue chez Fleuriste Lune"), "Fleuriste Lune");
assert.equal(tidyName("Sweet Home"), "Sweet Home", "a trailing label leaves at least two words, or stays");
assert.equal(tidyName("Home Depot"), "Home Depot", "only a trailing label goes");
const greeted = extractSignals({ domain: "mm.example", pages: [page("https://mm.example/", `<html><head><title>Mandy Management Home</title></head><body></body></html>`)] });
assert.equal(greeted.business_name, "Mandy Management");
// CodeRabbit on #819: a generic first part of og:site_name gives way to its next part; a candidate that is
// only a label once tidied ("Welcome to the Homepage") gives way to the schema's name.
const ogLater = extractSignals({ domain: "c.example", pages: [page("https://c.example/", `<html><head><title>Home</title><meta property="og:site_name" content="Home | Cuisina"></head><body></body></html>`)] });
assert.equal(ogLater.business_name, "Cuisina");
const tidiedLabel = extractSignals({
  domain: "w.example",
  pages: [page("https://w.example/", `<html><head><title>Welcome to the Homepage</title><meta property="og:site_name" content="Welcome to the Homepage">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"LocalBusiness","name":"Westside Dental"}</script></head><body></body></html>`)],
});
assert.equal(tidiedLabel.business_name, "Westside Dental");

// ---- Live 2026-11-28, blyssofficial.com (a Shopify store) -----------------------------------------------
// 1. Named entities: "Contact &ndash; blyss" was shown raw in the feed and the browser frame.
assert.equal(decodeEntities("Contact &ndash; blyss"), "Contact – blyss");
assert.equal(decodeEntities("Caf&eacute; &Eacute;t&eacute; &hellip; &rsquo;"), "Café Été … ’");
assert.equal(decodeEntities("&amp;ndash;"), "&ndash;", "an escaped ampersand stays text, as before");
assert.equal(decodeEntities("Fish &chips; &bogus;"), "Fish &chips; &bogus;", "an unknown name is left as written");
assert.equal(decodeEntities("&toString; &valueOf;"), "&toString; &valueOf;", "an object's own methods are not entities");

// Store engines are named, so a store is judged as one (lib/site-scan/score.ts sellsOnline).
const WOO = `<html><head><title>Fleur Shop</title><link rel="stylesheet" href="/wp-content/plugins/woocommerce/assets/css/woocommerce.css"><script src="/wp-includes/js/jquery/jquery.min.js"></script></head><body class="home woocommerce-page"><a href="/shop">Shop</a></body></html>`;
const wooChecks = runSiteChecks({ pages: [page("https://fleur.example/", WOO)], https: { served: true, httpRedirects: true }, sitemap: null });
assert.match(wooChecks.find((c) => c.key === "platform")?.detail ?? "", /is built on WordPress and WooCommerce/);
const platformOf = (url: string, html: string) =>
  runSiteChecks({ pages: [page(url, html)], https: { served: true, httpRedirects: true }, sitemap: null }).find((c) => c.key === "platform")?.detail ?? "";
// Review round 2 (2026-11-29). WooCommerce marks every page of a site it is active on: a studio selling a
// few passes is not a store until its page shows a shop (products, a cart, a link into the store).
const WOO_STUDIO = `<html><head><title>Flow Yoga</title><link rel="stylesheet" href="/wp-content/plugins/woocommerce/assets/css/woocommerce-layout.css"><script src="/wp-includes/js/jquery/jquery.min.js"></script><script>var wc_add_to_cart_params = {"ajax_url":"/wp-admin/admin-ajax.php"};</script></head><body class="home woocommerce-no-js"><a href="/classes">Classes</a><a href="/book">Book a class</a></body></html>`;
assert.match(platformOf("https://flow.example/", WOO_STUDIO), /is built on WordPress, and shows signs of WooCommerce/, "the plugin alone is a sign, not a store");
const WOO_LOOP = `<html><head><title>Fleur</title><link rel="stylesheet" href="/wp-content/plugins/woocommerce/assets/css/woocommerce.css"><script src="/wp-includes/js/jquery/jquery.min.js"></script></head><body class="home woocommerce-no-js"><ul class="products"><li class="product"><a href="https://fleur.example/product/peony-bunch/"><h2 class="woocommerce-loop-product__title">Peony bunch</h2></a><a href="?add-to-cart=12" class="button add_to_cart_button">Add to cart</a></li></ul></body></html>`;
assert.match(platformOf("https://fleur.example/", WOO_LOOP), /is built on WordPress and WooCommerce/, "products on the page make it a store");
const WOO_CART = `<html><head><link rel="stylesheet" href="/wp-content/plugins/woocommerce/assets/css/woocommerce.css"><script src="/wp-includes/js/wp-embed.min.js"></script></head><body class="home woocommerce-no-js"><a class="cart-contents" href="https://fleur.example/cart/">Cart</a></body></html>`;
assert.match(platformOf("https://fleur.example/", WOO_CART), /is built on WordPress and WooCommerce/, "a header cart makes it a store");
// BigCommerce: its CDN's files and its Stencil template (both on every storefront checked 2026-11-29:
// mountaincrestgardens.com, acinfinity.com, garrettpopcorn.com ...). BigCommerce's own site has the CDN only.
const BC_STORE = `<html><head><title>Succulents</title><meta name='platform' content='bigcommerce.stencil' /><link href="https://cdn11.bigcommerce.com/s-a1b2c3/stencil/9f/css/theme-9f.css" rel="stylesheet"></head><body><script>var BCData = {};</script></body></html>`;
assert.match(platformOf("https://garden.example/", BC_STORE), /is built on BigCommerce/);
const BC_VENDOR = `<html><head><title>BigCommerce</title><link rel="preconnect" href="https://cdn11.bigcommerce.com"><script src="/_next/static/chunks/main.js"></script></head><body><h1>Commerce, made simple</h1></body></html>`;
assert.match(platformOf("https://www.bigcommerce.example/", BC_VENDOR), /shows signs of[^.]*BigCommerce/);
assert.doesNotMatch(platformOf("https://www.bigcommerce.example/", BC_VENDOR), /built on[^.]*BigCommerce/);

// 2. "terms-of-service" matched "service" and was read as the services page: its H1 became the headline
// and the California consumer-affairs number in its fine print became the business's phone.
const SHOP_HOME = `<html><head><title>Blyss | Natural Mop Soap That Smells Like Luxury &ndash; blyss</title>
<meta name="description" content="Plant-based mop soap that cleans floors and leaves the whole home smelling like luxury."></head><body>
<nav><a href="/pages/contact">Contact</a><a href="/pages/terms-of-service">Terms of Service</a><a href="/policies/refund-policy">Refund policy</a>
<a href="/pages/privacy">Privacy</a><a href="/collections/shop-all">Shop all</a><a href="/pages/about-us">About Us</a></nav>
<div class="logo">blyss</div></body></html>`;
const picked = pagesToRead(page("https://blyssofficial.com/", SHOP_HOME), () => true);
assert.deepEqual(
  picked.map((p) => [p.kind, new URL(p.url).pathname]),
  [["contact", "/pages/contact"], ["services", "/collections/shop-all"], ["about", "/pages/about-us"]],
  "no policy page is read; a shop's catalogue is its services page",
);
for (const legal of ["/pages/terms-of-service", "/policies/refund-policy", "/privacy-policy", "/terms", "/pages/shipping-policy", "/privacy", "/legal/terms-and-conditions", "/cookie-policy"]) {
  assert.ok(isLegalPage(legal, "x"), `${legal} is a legal page`);
}
for (const [text] of [["Privacy Policy"], ["Terms of Service"], ["Refund policy"], ["Terms & Conditions"]]) {
  assert.ok(isLegalPage("/pages/x", text), `"${text}" is a legal link`);
}
// Real pages that only share a word with a legal one (review, 2026-11-29): a fence company, a bakery, a broker.
for (const service of ["/legal-services", "/services/tax-returns", "/practice-areas", "/our-services", "/workshop-classes", "/privacy-fences", "/products/privacy-glass", "/cookies", "/insurance-policies", "/policies"]) {
  assert.ok(!isLegalPage(service, "Our services"), `${service} is not a legal page`);
}
assert.ok(!isLegalPage("/cookies", "Cookies"), "a bakery's cookies are not a cookie notice");
const shopAll = pagesToRead(page("https://shop.ca/", `<html><body><a href="/collections">All products</a></body></html>`), () => true);
assert.deepEqual(shopAll.map((p) => [p.kind, new URL(p.url).pathname]), [["services", "/collections"]], "a bare /collections link is the catalogue");
const lawFirm = pagesToRead(page("https://law.example/", `<html><body><a href="/legal-services">Legal services</a><a href="/terms">Terms</a></body></html>`), () => true);
assert.deepEqual(lawFirm.map((p) => new URL(p.url).pathname), ["/legal-services"], "a law firm's services page is still read");
// Review round 2: a legal phrase inside a longer name, or before a file extension, is still a legal page.
for (const legal of ["/website-terms-of-service", "/booking-terms-and-conditions", "/terms-of-service.html", "/privacy-policy.php", "/en/legal-notice.aspx", "/store-refund-policy"]) {
  assert.ok(isLegalPage(legal, "x"), `${legal} is a legal page`);
}
assert.ok(isLegalPage("/pages/x", "Terms of Service & Privacy"), "a link naming two legal pages is legal");
assert.ok(isLegalPage("/pages/x", "Privacy policy and cookies"), "a legal phrase can lead a longer link");
assert.ok(!isLegalPage("/pages/x", "Privacy fences and gates"), "one legal word leading a link is not enough");
const studioTerms = pagesToRead(page("https://studio.example/", `<html><body><a href="/website-terms-of-service">Website Terms of Service</a><a href="/our-services">Services</a></body></html>`), () => true);
assert.deepEqual(studioTerms.map((p) => new URL(p.url).pathname), ["/our-services"], "a terms page with a longer name is never the services page");

// 3. The headline is the home page's own: another page's H1 is that page's title, and a home H1 that
// only repeats the name gives way to the description.
const TERMS = `<html><head><title>Terms of Service &ndash; blyss</title></head><body><h1>Terms of Service</h1>
<p>Complaint Assistance Unit, California Department of Consumer Affairs, (916) 445-1254.</p></body></html>`;
const shop = extractSignals({
  domain: "blyssofficial.com",
  pages: [page("https://blyssofficial.com/", SHOP_HOME.replace('<div class="logo">blyss</div>', "<h1>blyss</h1>")), page("https://blyssofficial.com/pages/terms-of-service", TERMS)],
});
assert.equal(shop.tagline, "Plant-based mop soap that cleans floors and leaves the whole home smelling like luxury.", "never another page's H1, never the name again");
assert.equal(shop.title, "Blyss | Natural Mop Soap That Smells Like Luxury – blyss", "the title is decoded");

console.log("site-scan-signals: ok");
