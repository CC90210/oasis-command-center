/**
 * Content of /resources/going-digital-ontario. Every program and replacement link was read on its
 * official page on GUIDE.checked; research notes: CEO-Agent research_notes/Reels/2026-11-28 Free
 * government backlinks/guide_research.md. When a program changes, change it here, re-check the rest and
 * move GUIDE.checked and app/sitemap.ts's lastmod together (tests/resources-guide.test.ts pins both).
 *
 * Rules for this file: official pages only (no blogs, no vendors) except Google and Microsoft's own tools
 * and the one tool we make, which says it is ours; amounts and dates only as the official page states them;
 * no program we could not confirm.
 */

export type ProgramStatus = "open" | "ongoing" | "rounds" | "closed";

export const STATUS_LABEL: Readonly<Record<ProgramStatus, string>> = {
  open: "Open now",
  ongoing: "Always available",
  rounds: "Opens in rounds",
  closed: "Closed",
};

export type Program = {
  name: string;
  /** Who runs it, in a few words. */
  by: string;
  /** What a business gets from it. */
  what: string;
  /** Who it is for. */
  who: string;
  status: ProgramStatus;
  statusNote?: string;
  /** The official page (a path on this site only for a tool we make). */
  url: string;
  /** A tool OASIS makes: shown as ours. */
  ours?: boolean;
};

export type ProgramGroup = { id: string; title: string; intro: string; programs: Program[] };

export type OldLink = {
  /** The dead address as it appears on resource pages, without the scheme. */
  old: string;
  was: string;
  now: { label: string; url: string } | null;
  note?: string;
};

export const GUIDE = {
  path: "/resources/going-digital-ontario",
  title: "Going digital in Ontario after CDAP",
  description:
    "The Canada Digital Adoption Program ended in 2025. The free advice, training, tools and funding an Ontario small business can still use in 2026 to get online or start with AI, each with its official link.",
  lede:
    "The Canada Digital Adoption Program (CDAP) took its last applications in 2024 and closed on March 31, 2025. Nothing replaced it one for one, but an Ontario small business can still get free advice, training and assessments, and some funding, to get online or start using AI. This is what is available now, who it is for, and where to apply.",
  /** First published. */
  published: "2026-11-29",
  /** The day every program and link below was last read on its official page. */
  checked: "2026-11-29",
} as const;

export const CDAP_STORY: readonly string[] = [
  "CDAP ran from March 2022 to March 31, 2025, and its two grants closed before that. Boost Your Business Technology, which paid up to $15,000 toward a digital adoption plan, was fully subscribed in February 2024. Grow Your Business Online, with micro-grants of up to $2,400, took its last applications on September 30, 2024.",
  "The federal government has not named a successor. Its 2026 AI strategy points small businesses to BDC's LIFT program and to more money for the Regional Artificial Intelligence Initiative, both listed below, and promises a free online AI readiness assessment that has not launched yet. In Ontario, the program closest to CDAP's planning grant is the Ontario Centre of Innovation's Digital Modernization and Adoption Plan.",
  "If a page you look after still links CDAP: its original address (ic.gc.ca/eic/site/152.nsf) now shows a page-not-found error, and its newer one quietly sends visitors to the home page of Innovation, Science and Economic Development Canada. The table near the end of this guide lists what to link instead.",
];

const OCI_DCC = "https://www.oc-innovation.ca/programs/digital-competence-centre/";

export const PROGRAM_GROUPS: readonly ProgramGroup[] = [
  {
    id: "advice",
    title: "Free advice and training",
    intro: "Start here if you are not sure what you need. None of these cost anything.",
    programs: [
      {
        name: "Ontario Small Business Advisory Centres",
        by: "Government of Ontario, through local centres",
        what: "Free consultations with a business adviser, business plan reviews, workshops, and help with licences and permits. Known until 2026 as Small Business Enterprise Centres; in Simcoe County they include the South Georgian Bay centre in Collingwood and the Small Business Centre of Barrie, Simcoe County and Orillia.",
        who: "Anyone starting or growing a business in Ontario.",
        status: "ongoing",
        url: "https://www.ontario.ca/page/ontario-small-business-advisory-centre-locations",
      },
      {
        name: "DMS Academy",
        by: "Digital Main Street, an Employment Ontario program funded by the Government of Ontario",
        what: "Free courses of four to five weeks, online and in person, with a certificate: Future Proofing Businesses with AI, Grow Your Business with AI, The Small Business Guide to Local and Global Markets, and CyberSecure Your Business. Digital Main Street's free online assessment and training modules are still open too.",
        who: "Owners, managers and staff of small and medium businesses in Ontario, and people training to work for one.",
        status: "ongoing",
        url: "https://digitalmainstreet.ca/smb-academy/",
      },
      {
        name: "Community Futures offices",
        by: "Community Futures Development Corporations, funded by FedDev Ontario",
        what: "Local business loans, coaching and mentoring outside the big cities. Offices near Georgian Bay include Community Futures South Georgian Bay in Collingwood, Nottawasaga Futures in Alliston, the North Simcoe Business Centre in Midland and the Orillia Area Community Development Corporation.",
        who: "Businesses in each office's area. Loan sizes vary by office.",
        status: "ongoing",
        url: "https://www.cfontario.ca/directory/",
      },
      {
        name: "Small Business Services guides",
        by: "FedDev Ontario",
        what: "Free guides to starting and running a business in Ontario, from business plans and structures to taxes, financing and regulations, in English, French and 13 other languages. The old Canada Business Ontario guides now live here.",
        who: "Anyone starting or running a business in Ontario.",
        status: "ongoing",
        url: "https://sbs-spe.feddevontario.canada.ca/en",
      },
      {
        name: "Business Benefits Finder",
        by: "Innovation Canada, Government of Canada",
        what: "Answer a few questions and it lists the government programs that fit your business, out of more than 1,500 federal, provincial and territorial supports.",
        who: "Any business in Canada.",
        status: "ongoing",
        url: "https://ised-isde.canada.ca/site/innovation-canada/en",
      },
    ],
  },
  {
    id: "funding",
    title: "Money to go digital or adopt AI",
    intro: "No program pays small micro-grants like CDAP's right now. These fund digital and AI projects, from the smallest to the largest.",
    programs: [
      {
        name: "Digital Modernization and Adoption Plan",
        by: "Ontario Centre of Innovation, Digital Competence Centre (formerly the Digitalization Competence Centre)",
        what: "Up to $15,000 of support to have a digital adoption consultant write a plan for your business: the closest thing to CDAP's planning grant.",
        who: "Ontario-based for-profit businesses with 1 to 499 employees. You can apply for this or the retail grant below, not both.",
        status: "open",
        statusNote: "while funds last",
        url: OCI_DCC,
      },
      {
        name: "Retail Modernization Project Grant",
        by: "Ontario Centre of Innovation, Digital Competence Centre",
        what: "Up to $5,000, not repayable, toward point-of-sale, inventory, customer-management and similar systems.",
        who: "Ontario shops open to the public in a commercial location (not home-based), selling directly to consumers, with 1 to 50 full-time staff, at least a year in business and at least $100,000 in yearly revenue.",
        status: "open",
        statusNote: "while funds last",
        url: OCI_DCC,
      },
      {
        name: "Starter Company Plus",
        by: "Government of Ontario, through the advisory centres",
        what: "Training, mentoring and a grant of up to $5,000 to start, grow or buy a small business. You put in at least a quarter of the grant amount yourself, in cash or in kind.",
        who: "Ontario residents aged 18 or older who are Canadian citizens or permanent residents and not in school full time.",
        status: "rounds",
        statusNote: "each centre sets its own intake",
        url: "https://www.ontario.ca/page/starter-company-plus",
      },
      {
        name: "BDC small business loan",
        by: "Business Development Bank of Canada",
        what: "Apply online for up to $350,000. Loans of up to $100,000 are approved in under 10 days, with no application or prepayment fees.",
        who: "Canadian businesses. BDC says you are more likely to qualify with at least $100,000 in revenue, two years in business and a personal credit score of 600 or more.",
        status: "ongoing",
        url: "https://www.bdc.ca/en/financing/small-business-loan",
      },
      {
        name: "Canada Small Business Financing Program",
        by: "Government of Canada, through your own bank or credit union",
        what: "Term loans of up to $1 million, which can pay for computer and telecommunications equipment and software, and lines of credit of up to $150,000. The government shares the risk with the lender.",
        who: "Small businesses and start-ups in Canada with yearly revenue of $10 million or less. Farms are not eligible.",
        status: "ongoing",
        url: "https://ised-isde.canada.ca/site/canada-small-business-financing-program/en",
      },
      {
        name: "LIFT",
        by: "Business Development Bank of Canada",
        what: "A digital or AI plan built with BDC's advisers, then financing at preferential rates to carry it out: data, systems such as ERP and CRM, AI and cybersecurity.",
        who: "Canadian businesses with at least $1 million in yearly revenue. A second path, for automated equipment, needs $5 million and one of the listed sectors.",
        status: "ongoing",
        url: "https://www.bdc.ca/en/solutions/lift",
      },
      {
        name: "Regional Artificial Intelligence Initiative",
        by: "FedDev Ontario",
        what: "Interest-free, repayable funding of $125,000 to $5 million, for up to half of a project's costs, to adopt AI beyond commonly available tools or to bring a Canadian AI product to market.",
        who: "Businesses in southern Ontario, which includes Simcoe, Grey, Bruce and Dufferin. To adopt AI: at least 3 years in business and 5 to 499 employees.",
        status: "open",
        statusNote: "until January 19, 2027",
        url: "https://feddev-ontario.canada.ca/en/funding-southern-ontario/regional-artificial-intelligence-initiative-southern-ontario",
      },
    ],
  },
  {
    id: "check",
    title: "Free tools to check your own website and listings",
    intro: "Each takes a few minutes and shows what a customer, or a search engine, sees.",
    programs: [
      {
        name: "Free business assessments",
        by: "Business Development Bank of Canada",
        what: "Free online self-assessments of your digital maturity, your website, your readiness for AI and your cybersecurity (the CyberDiagnostic), among others.",
        who: "Any business.",
        status: "ongoing",
        url: "https://www.bdc.ca/en/articles-tools/entrepreneur-toolkit/business-assessments",
      },
      {
        name: "Google Business Profile",
        by: "Google",
        what: "Claim and keep up to date the listing that shows your business on Google Search and Maps: hours, phone number, photos and reviews.",
        who: "Any business that meets customers or serves an area.",
        status: "ongoing",
        url: "https://www.google.com/business/",
      },
      {
        name: "Bing Places for Business",
        by: "Microsoft",
        what: "The same kind of listing for Bing and Microsoft's maps.",
        who: "Any business that meets customers or serves an area.",
        status: "ongoing",
        url: "https://www.bing.com/forbusiness",
      },
      {
        name: "Google Search Console",
        by: "Google",
        what: "Shows which searches bring people to your website, and any pages Google cannot read.",
        who: "Anyone who can edit their website or its domain settings.",
        status: "ongoing",
        url: "https://search.google.com/search-console/about",
      },
      {
        name: "PageSpeed Insights",
        by: "Google",
        what: "Tests how fast a page loads on a phone and lists what slows it down.",
        who: "Any website.",
        status: "ongoing",
        url: "https://pagespeed.web.dev/",
      },
      {
        name: "Free website scan",
        by: "OASIS AI Solutions, the authors of this guide",
        what: "Reads your website the way a visitor and a search engine do, in a minute or two, and lists what is missing, such as a tap-to-call number or a contact form, with the fixes worth the most first.",
        who: "Any business website. No account needed.",
        status: "ongoing",
        url: "/scan",
        ours: true,
      },
    ],
  },
  {
    id: "secure",
    title: "Staying safe online",
    intro: "Selling and working online brings fraud and data risks. These free government guides cover the basics for a business without IT staff.",
    programs: [
      {
        name: "Baseline cyber security controls for small and medium organizations",
        by: "Canadian Centre for Cyber Security",
        what: "Thirteen controls that stop most attacks, from automatic updates, backups and strong sign-in to staff training and an incident plan.",
        who: "Small and medium organizations.",
        status: "ongoing",
        url: "https://www.cyber.gc.ca/en/guidance/baseline-cyber-security-controls-small-and-medium-organizations",
      },
      {
        name: "Get Cyber Safe Guide for Small Businesses",
        by: "Get Cyber Safe, Government of Canada",
        what: "Ten steps, templates for a security plan and an incident response plan, and a 10-question check-up.",
        who: "Businesses without IT staff, especially those that sell online or use social media.",
        status: "ongoing",
        url: "https://www.getcybersafe.gc.ca/en/resources/get-cyber-safe-guide-small-businesses",
      },
    ],
  },
];

export const OLD_LINKS: readonly OldLink[] = [
  {
    old: "www.ic.gc.ca/eic/site/152.nsf/eng/home",
    was: "Canada Digital Adoption Program (CDAP), closed March 31, 2025",
    now: { label: "OCI Digital Competence Centre", url: OCI_DCC },
    note: "No direct successor; this guide covers what is open instead.",
  },
  {
    old: "ised-isde.canada.ca/site/canada-digital-adoption-program/en",
    was: "CDAP's newer address, now sent to ISED's home page",
    now: { label: "OCI Digital Competence Centre", url: OCI_DCC },
  },
  {
    old: "obiaa.com/projects/digital-main-street-2/",
    was: "Digital Main Street grants, ended March 31, 2024",
    now: { label: "DMS Academy (free training)", url: "https://digitalmainstreet.ca/smb-academy/" },
  },
  {
    old: "www.oc-innovation.ca/programs/digitalization-competence-centre/oci-tools-and-resources/",
    was: "OCI's digital tools page, under the program's old name",
    now: { label: "Digital Competence Centre tools and resources", url: `${OCI_DCC}oci-tools-and-resources/` },
  },
  {
    old: "www.canadabusiness.ca/eng/…",
    was: "Canada Business Network guides, retired",
    now: { label: "FedDev Ontario Small Business Services", url: "https://sbs-spe.feddevontario.canada.ca/en" },
    note: "The same topics: business plans, structures, taxes, financing, regulations.",
  },
  {
    old: "www.cra-arc.gc.ca/tx/bsnss/…",
    was: "Canada Revenue Agency's old small business pages",
    now: {
      label: "CRA: small businesses and self-employed income",
      url: "https://www.canada.ca/en/revenue-agency/services/tax/businesses/small-businesses-self-employed-income.html",
    },
  },
  {
    old: "www.ontariocanada.com/ontcan/1medt/smallbiz/…",
    was: "Ontario's old small business site",
    now: { label: "Ontario: small business", url: "https://www.ontario.ca/page/small-business" },
  },
  {
    old: "www.canada.ca/en/revenue-agency/services/subsidy/…",
    was: "COVID-19 wage and rent subsidies, all closed",
    now: { label: "CRA: closed COVID-19 wage and rent subsidies", url: "https://www.canada.ca/en/revenue-agency/services/wage-rent-subsidies.html" },
  },
];

export const STARTER_STEPS: ReadonlyArray<{ title: string; body: string }> = [
  {
    title: "Claim your free listings",
    body: "Set up Google Business Profile and Bing Places with the same name, address, phone number and hours as your website. Many local customers find a business there before they ever see its site.",
  },
  {
    title: "Check your website",
    body: "Run a free check, such as BDC's website assessment, PageSpeed Insights or our scan, and fix whatever stops a visitor from reaching you: a phone number they cannot tap, no contact form, a page that is slow on a phone.",
  },
  {
    title: "Book a free consultation",
    body: "Your Ontario Small Business Advisory Centre or Community Futures office can look at your plans and point you to the programs that fit.",
  },
  {
    title: "Learn the basics of AI and security",
    body: "DMS Academy's free courses and the Get Cyber Safe guide cover everyday AI tools and the cyber security basics.",
  },
  {
    title: "Plan before you spend",
    body: "With 1 to 499 employees, OCI's Digital Modernization and Adoption Plan pays up to $15,000 for a consultant to write one. Larger AI projects can then look at BDC's LIFT or FedDev's Regional Artificial Intelligence Initiative.",
  },
];
