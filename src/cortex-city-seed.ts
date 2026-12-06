// Curated public-source paraphrases, not a copy of source documents. ARN-255.
// Source_checked denotes desk verification; independent PR review and runtime acceptance remain separate.
import type { KnowledgeRecord } from "./cortex-knowledge.ts";
export const CITY_KNOWLEDGE: readonly KnowledgeRecord[] = [
  {
    "id": "etsy-listing-fees",
    "title": "Etsy listing and transaction fees",
    "domain": "commerce",
    "source": "https://www.etsy.com/legal/fees/",
    "checkedOn": "2026-12-06",
    "reviewBy": "2026-12-20",
    "scope": "city-public",
    "status": "source_checked",
    "summary": "Etsy charges $0.20 to list or renew an item and a 6.5% transaction fee on listing price plus shipping and gift wrapping. Listing fees can be incurred without sales.",
    "caveat": "US digital-download planning; setup, ads, payment processing, currency conversion and tax may add costs.",
    "tags": [
      "etsy",
      "fees",
      "pricing",
      "listing",
      "margin",
      "spreadsheet"
    ]
  },
  {
    "id": "etsy-offsite-ads",
    "title": "Etsy offsite advertising fees",
    "domain": "commerce",
    "source": "https://www.etsy.com/legal/fees/",
    "checkedOn": "2026-12-06",
    "reviewBy": "2026-12-20",
    "scope": "city-public",
    "status": "source_checked",
    "summary": "Attributed orders generally incur 15% before qualification, with opt-out available below the $10,000 prior-365-day threshold. Once qualified, the shop remains subject to 12% on attributed orders even if sales later fall below the threshold; capped at $100 per order.",
    "caveat": "Attribution and eligibility conditions apply; confirm current account-specific rules.",
    "tags": [
      "etsy",
      "ads",
      "advertising",
      "fees",
      "margin",
      "marketing"
    ]
  },
  {
    "id": "etsy-us-processing",
    "title": "Etsy Payments US processing fees",
    "domain": "finance",
    "source": "https://help.etsy.com/hc/en-us/articles/115015628847-What-are-Payment-Processing-Fees-for-Selling-on-Etsy",
    "checkedOn": "2026-12-06",
    "reviewBy": "2026-12-20",
    "scope": "city-public",
    "status": "source_checked",
    "summary": "For a US bank account, Etsy Payments charges 3% plus $0.25 per order, separate from the transaction fee.",
    "caveat": "Processing base may include applicable sales tax; other countries differ.",
    "tags": [
      "etsy",
      "payments",
      "fees",
      "pricing",
      "margin",
      "spreadsheet"
    ]
  },
  {
    "id": "etsy-originality-ai",
    "title": "Etsy originality and AI disclosure",
    "domain": "compliance",
    "source": "https://www.etsy.com/legal/creativity/",
    "checkedOn": "2026-12-06",
    "reviewBy": "2026-12-20",
    "scope": "city-public",
    "status": "source_checked",
    "summary": "Seller-designed digital products must be original. Seller-prompted AI creations are permitted in the specified category with disclosure; prompt bundles and collections of someone else's work are excluded.",
    "caveat": "Review product-specific eligibility and intellectual-property rights before launch.",
    "tags": [
      "etsy",
      "ai",
      "originality",
      "copyright",
      "disclosure",
      "digital",
      "spreadsheet"
    ]
  },
  {
    "id": "etsy-delivery",
    "title": "Etsy digital listing file packaging",
    "domain": "commerce",
    "source": "https://help.etsy.com/hc/en-us/articles/115015628347-How-to-Manage-Your-Digital-Listings",
    "checkedOn": "2026-12-06",
    "reviewBy": "2026-12-20",
    "scope": "city-public",
    "status": "source_checked",
    "summary": "Instant digital listings accept up to five files, each no more than 20 MB. ZIP is listed as supported; XLSX is not listed. Digital listings do not support variations.",
    "caveat": "Test a ZIP containing the original workbook and instructions; verify current upload behavior before sale.",
    "tags": [
      "etsy",
      "spreadsheet",
      "xlsx",
      "zip",
      "digital",
      "delivery",
      "file",
      "upload"
    ]
  },
  {
    "id": "etsy-seller-rules",
    "title": "Etsy seller listing requirements",
    "domain": "compliance",
    "source": "https://www.etsy.com/legal/sellers/",
    "checkedOn": "2026-12-06",
    "reviewBy": "2026-12-20",
    "scope": "city-public",
    "status": "source_checked",
    "summary": "The seller policy requires accurate representation, seller-created listing media subject to stated exceptions, and disclosure of AI-created items.",
    "caveat": "Use current policy and listing-image rules, not archived policy; no automatic permission to publish.",
    "tags": [
      "etsy",
      "listing",
      "ai",
      "disclosure",
      "images",
      "policy"
    ]
  },
  {
    "id": "gumroad-pricing",
    "title": "Gumroad direct and Discover sales pricing",
    "domain": "commerce",
    "source": "https://gumroad.com/pricing",
    "checkedOn": "2026-12-06",
    "reviewBy": "2026-12-20",
    "scope": "city-public",
    "status": "source_checked",
    "summary": "The pricing page lists 10% plus $0.50 for direct sales and 30% for Discover sales, without a monthly subscription charge. The fee help page clarifies that Discover includes processing.",
    "caveat": "Direct payment processing may add cost; distinguish traffic acquisition from marketplace discovery.",
    "tags": [
      "gumroad",
      "fees",
      "pricing",
      "marketplace",
      "margin",
      "digital"
    ]
  },
  {
    "id": "gumroad-processing",
    "title": "Gumroad direct card processing",
    "domain": "finance",
    "source": "https://gumroad.com/help/article/66-gumroads-fees",
    "checkedOn": "2026-12-06",
    "reviewBy": "2026-12-20",
    "scope": "city-public",
    "status": "source_checked",
    "summary": "The fee help page describes additional credit-card processing of 2.9% plus $0.30 alongside the direct-sale fee.",
    "caveat": "Confirm payment method, tax, affiliate and refund treatment before comparing net proceeds. A conditional high-volume discount is documented; do not assume eligibility.",
    "tags": [
      "gumroad",
      "fees",
      "payments",
      "margin",
      "pricing"
    ]
  },
  {
    "id": "payhip-pricing",
    "title": "Payhip plan and payment fees",
    "domain": "commerce",
    "source": "https://payhip.com/pricing",
    "checkedOn": "2026-12-06",
    "reviewBy": "2026-12-20",
    "scope": "city-public",
    "status": "source_checked",
    "summary": "Free plan charges 5% per transaction; Plus is $29 monthly plus 2%; Pro is $99 monthly with no Payhip transaction fee. Payment processors charge separately.",
    "caveat": "No paid plan approved; platform pricing does not establish customer demand or traffic.",
    "tags": [
      "payhip",
      "fees",
      "pricing",
      "margin",
      "marketplace",
      "digital"
    ]
  },
  {
    "id": "sba-market",
    "title": "SBA market and competitive research",
    "domain": "strategy",
    "source": "https://www.sba.gov/counseling/plan-your-business/",
    "checkedOn": "2026-12-06",
    "reviewBy": "2027-03-05",
    "scope": "city-public",
    "status": "source_checked",
    "summary": "Qualify demand, reachable market size, saturation, alternatives, pricing and barriers before committing resources. Combine market research with competitor analysis.",
    "caveat": "Listing counts and ratings are not verified sales or search volume. Separate observations from estimates.",
    "tags": [
      "market",
      "demand",
      "competition",
      "pricing",
      "validation",
      "research",
      "opportunity"
    ]
  },
  {
    "id": "sba-break-even",
    "title": "SBA break-even calculation",
    "domain": "finance",
    "source": "https://www.sba.gov/counseling/plan-your-business/",
    "checkedOn": "2026-12-06",
    "reviewBy": "2027-03-05",
    "scope": "city-public",
    "status": "source_checked",
    "summary": "For one product, break-even units equal fixed costs divided by selling price less variable cost per unit, provided the contribution is positive.",
    "caveat": "Round up to whole units. Include fees, expected refunds, support and acquisition costs; contribution is not net profit.",
    "tags": [
      "break",
      "even",
      "margin",
      "profit",
      "cost",
      "finance",
      "unit",
      "economics",
      "sales"
    ]
  },
  {
    "id": "ftc-claims",
    "title": "FTC truthful advertising and evidence",
    "domain": "compliance",
    "source": "https://www.ftc.gov/business-guidance/advertising-marketing",
    "checkedOn": "2026-12-06",
    "reviewBy": "2027-02-05",
    "scope": "city-public",
    "status": "source_checked",
    "summary": "Advertising claims must be truthful, nondeceptive and supported by evidence. Reviews and endorsements are subject to additional rules.",
    "caveat": "Never fabricate reviews, sales or income claims; check applicable product-specific rules.",
    "tags": [
      "ftc",
      "marketing",
      "advertising",
      "reviews",
      "claims",
      "compliance",
      "sales"
    ]
  },
  {
    "id": "copyright-original",
    "title": "US Copyright Office protection boundaries",
    "domain": "compliance",
    "source": "https://www.copyright.gov/help/faq/faq-protect.html",
    "checkedOn": "2026-12-06",
    "reviewBy": "2027-02-05",
    "scope": "city-public",
    "status": "source_checked",
    "summary": "Copyright protects original expression rather than underlying facts, ideas, systems or methods.",
    "caveat": "Independent creation and asset-license checks still matter; trademark and other rights are separate.",
    "tags": [
      "copyright",
      "license",
      "intellectual",
      "property",
      "original",
      "template",
      "spreadsheet"
    ]
  },
  {
    "id": "google-seo",
    "title": "Google Search Central SEO fundamentals",
    "domain": "marketing",
    "source": "https://developers.google.com/search/docs/fundamentals/seo-starter-guide",
    "checkedOn": "2026-12-06",
    "reviewBy": "2027-02-05",
    "scope": "city-public",
    "status": "source_checked",
    "summary": "Useful content designed for people helps search engines understand a site and users decide whether to visit.",
    "caveat": "SEO advice is not a guarantee of ranking or Etsy marketplace demand.",
    "tags": [
      "seo",
      "search",
      "marketing",
      "traffic",
      "website",
      "content"
    ]
  },
  {
    "id": "postgres-search",
    "title": "PostgreSQL full-text search",
    "domain": "engineering",
    "source": "https://www.postgresql.org/docs/18/textsearch-indexes.html",
    "checkedOn": "2026-12-06",
    "reviewBy": "2027-03-05",
    "scope": "city-public",
    "status": "source_checked",
    "summary": "PostgreSQL supports indexed full-text retrieval; GIN is the preferred text-search index type.",
    "caveat": "First prove lexical retrieval with a small corpus; no new database or migration is authorized.",
    "tags": [
      "postgres",
      "database",
      "index",
      "knowledge",
      "retrieval",
      "search",
      "cortex"
    ]
  },
  {
    "id": "supabase-hybrid",
    "title": "Supabase hybrid search",
    "domain": "engineering",
    "source": "https://supabase.com/docs/guides/ai/hybrid-search",
    "checkedOn": "2026-12-06",
    "reviewBy": "2027-03-05",
    "scope": "city-public",
    "status": "source_checked",
    "summary": "Supabase documents combining keyword retrieval with vector similarity using Postgres full-text search and pgvector.",
    "caveat": "Benchmark relevance before introducing embeddings; no embedding service or spend approved.",
    "tags": [
      "supabase",
      "pgvector",
      "semantic",
      "hybrid",
      "retrieval",
      "knowledge",
      "cortex"
    ]
  }
];
