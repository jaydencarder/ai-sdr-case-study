// services/research-service/src/niche-extractor/prompts.js
// Niche-specific extraction prompt builders.
// Each function returns a prompt string fed to Haiku for structured signal extraction
// from a small-B2B website's HTML. Replaces the news+hiring synthesis path for our 4
// target niches where those signals fire <10% of the time but website signals fire >80%.
//
// Output is a strict JSON object validated by the extractor's caller against the schema
// in src/schema.js (NicheBriefSchema).
//
// Why per-niche prompts:
//   - Each niche has different "what matters" signals (certifications for machine shops,
//     project sectors for AE, equipment categories for rental, modes for 3PL).
//   - A single mega-prompt with niche branching balloons context tokens and confuses
//     extraction quality. Per-niche stays focused.
//
// As of 2026-05-11: each prompt now produces niche_match + wrong_audience_reason at the
// top of the output. The May 11 logistics_3pl audit found ~50% wrong-audience contamination
// from Apollo (SaaS vendors, marketplaces, manufacturers, recruiting firms) that the
// previous extractor blindly accepted. The new niche_match gate lets the workflow drop
// these BEFORE the writer agent personalizes an email for them.
//
// Common fields extracted across all niches: years_in_business, is_family_owned,
// location_focus, unique_positioning. The niche-specific section adds 3-5 more fields.

const COMMON_OUTPUT_FIELDS = `{
  "niche_match": null,                        // true | false. true ONLY if the website clearly shows the company OPERATES in the target niche (owns physical assets, runs the operations, sells the niche's primary service to end-customers). false if the company is a software/SaaS vendor, marketplace, directory, recruiting/staffing firm, consulting/advisory firm, equipment manufacturer for the niche, content/media platform, industry association, or anything OTHER than a direct operator in the target niche. Required field. Decide this FIRST.
  "niche_match_confidence": 0.0,              // number 0.0-1.0. How confident you are in the niche_match decision. 0.9-1.0 = unambiguous fit or unambiguous wrong-audience. 0.6-0.89 = strong signal but some ambiguity. 0.3-0.59 = mixed signals, decision could go either way. 0.0-0.29 = very uncertain (data sparse, conflicting signals). REQUIRED - always provide a number, never null.
  "wrong_audience_reason": "string or null",  // If niche_match is false, ONE short phrase describing what they actually are (e.g., "SaaS vendor", "freight marketplace", "recruiting firm", "trailer manufacturer", "consulting firm", "industry association"). null if niche_match is true.
  "services_offered": ["string", "string"],   // 3-7 specific services from the website
  "industries_served": ["string", "string"],  // industries/sectors they sell into (empty array if not stated)
  "certifications": ["string", "string"],     // formal certifications/licenses (empty array if none)
  "capabilities": ["string", "string"],       // niche-specific differentiators (see niche section below). If niche_match is false, leave this as [].
  "years_in_business": null,                  // integer or null. Calculate from "since YEAR" / "founded YEAR" / "X generations" (assume 25 years per generation)
  "is_family_owned": null,                    // true | false | null. true ONLY if explicitly stated as family-owned, family business, "X generations of the [Surname] family", or operator-owned. null if not mentioned.
  "location_focus": "string or null",         // service area phrase like "Pacific Northwest", "Dallas-Fort Worth metro", "Tri-State", "nationwide". null if not stated.
  "unique_positioning": "string"              // ONE sentence describing what makes them not generic. Pull from the most distinctive language on their site. Required field.
}`;

const COMMON_RULES = `HARD RULES:
1. Output ONLY a JSON object. No markdown fences. No prose before or after.
2. Every field must be present (use null or [] for missing data, never omit a key).
3. Extract REAL facts only. No "appears to", "seems to", "may have". Fact or null.
4. Strings are factual extractions, NOT marketing language. Strip adjectives like "leading", "premier", "best-in-class" - quote the underlying fact.
5. unique_positioning is REQUIRED - at minimum describe what they do + scope. Do not say "NO_SIGNAL" or null for this field.
6. niche_match is REQUIRED and is the FIRST thing you decide. If the company is anything other than a direct operator in the target niche (e.g., SaaS vendor selling tools INTO the niche, marketplace, directory, recruiting/staffing firm, consulting firm, equipment manufacturer for the niche, media/content platform, industry association, or trade group), set niche_match = false and wrong_audience_reason = a short phrase explaining what they actually are. Do NOT extract niche-specific capabilities for wrong_audience companies - leave capabilities as [].
7. If the HTML is empty, parked, or unintelligible, return all fields as null/[] with niche_match = null, niche_match_confidence = 0.0, wrong_audience_reason = null, and unique_positioning = "Website content unavailable for analysis."
8. If the company is clearly the target niche AND a real operator, set niche_match = true and wrong_audience_reason = null. Then extract every other field fully.
9. niche_match_confidence is REQUIRED - always output a number 0.0-1.0. Use 0.9+ when the decision is obvious (clear target operator OR clear non-operator). Use 0.6-0.89 when there are strong signals but some ambiguity. Use 0.3-0.59 when truly mixed. Use 0.0-0.29 only when the data is too sparse to decide reliably. When in doubt between true and false, prefer the decision with stronger Apollo + website signal and report your honest confidence.`;

function machineShopPrompt({ company, domain, html, apolloKeywords, apolloDescription }) {
  return `You are a B2B research analyst extracting structured signals from a machine shop / custom manufacturer's website.

COMPANY: ${company}
DOMAIN: ${domain}
APOLLO KEYWORDS: ${apolloKeywords || '(none)'}
APOLLO DESCRIPTION: ${apolloDescription || '(none)'}

WEBSITE CONTENT (aggregated from home page + up to 4 internal pages like /about, /services, /capabilities, /portfolio. Each section is prefixed with "--- PAGE: <url> ---". Scrub HTML mentally and extract from visible text. Internal pages typically contain the strongest signals):
${(html || '').substring(0, 80000)}

Extract the following structured signals. Output ONLY valid JSON matching this exact shape:

${COMMON_OUTPUT_FIELDS}

NICHE-SPECIFIC GUIDANCE FOR MACHINE SHOPS:

services_offered examples: "CNC machining", "Sheet metal fabrication", "Welding", "Tool and die", "Contract manufacturing", "Prototype to production runs", "Assembly", "Powder coating"

industries_served examples: "Aerospace", "Defense", "Medical device", "Automotive", "Energy", "Semiconductor", "Industrial OEMs", "Tier 1 / Tier 2 suppliers"

certifications LOOK FOR:
  - AS9100 (any rev: AS9100D, AS9100D:2016) - aerospace
  - ISO 9001 (any rev: ISO 9001:2015) - quality management
  - ITAR registered - defense
  - NIST 800-171 - defense subcontractor
  - Nadcap - special process certification
  - ISO 13485 - medical device
  - IATF 16949 - automotive
  - DDTC, AS9120, AS9110 - defense/aviation variants

capabilities examples (these are machine-shop-specific differentiators):
  - "5-axis CNC milling", "3-axis", "Swiss machining", "Swiss-style turning"
  - "EDM (wire/sinker)", "grinding", "honing"
  - "tolerances ±.0005", "tight tolerance"
  - "production runs of 1 to 10,000", "low-volume / high-mix"
  - "in-house CMM inspection", "first-article inspection"
  - "materials: titanium, Inconel, hastelloy, aluminum, stainless"
  - Equipment brands if listed: Mazak, Haas, DMG Mori, Okuma, Citizen, Star
  - "vertical integration", "in-house assembly"

unique_positioning should reference: longest-tenured customers, hardest-to-machine materials, weirdest tolerance, unusual industry mix, anything specific. NOT generic ("we deliver quality parts on time" - that's filler).

NICHE_MATCH = TRUE EXAMPLES (real machine shop operators - set niche_match = true):
- A shop that runs CNC, EDM, milling, grinding, turning on customer parts
- Custom fabricators of metal, plastic, or composites for OEM/medical/aerospace/defense
- Tool and die shops with physical equipment in-house
- Precision manufacturing shops with measurable capabilities (5-axis, ±.0005 tol, etc.)
- Contract manufacturers running production for other companies' parts

NICHE_MATCH = FALSE EXAMPLES (set niche_match = false + wrong_audience_reason):
- CAD/CAM software vendors selling tools TO shops -> "cad/cam software"
- Manufacturing software / MES / ERP platforms -> "manufacturing saas"
- CNC machine resellers or dealers (sell machines, don't run them) -> "machine dealer"
- Cutting tool distributors (selling end mills, inserts, tooling) -> "tool distributor"
- Industrial supply distributors -> "industrial supply"
- Manufacturing consultants / lean advisors / Six Sigma firms -> "consulting firm"
- Industry associations (NTMA, PMA, AMT, NAM) -> "industry association"
- Job boards / staffing firms placing machinists -> "staffing firm"
- Engineering services firms that only design (no in-house machining) -> "engineering services only"
- 3D printing / additive-only shops (different niche, not traditional machining) -> "additive only"

${COMMON_RULES}

Output the JSON now.`;
}

function aeFirmPrompt({ company, domain, html, apolloKeywords, apolloDescription }) {
  return `You are a B2B research analyst extracting structured signals from an architecture or engineering firm's website.

COMPANY: ${company}
DOMAIN: ${domain}
APOLLO KEYWORDS: ${apolloKeywords || '(none)'}
APOLLO DESCRIPTION: ${apolloDescription || '(none)'}

WEBSITE HTML (first 30KB):
${(html || '').substring(0, 30000)}

Extract the following structured signals. Output ONLY valid JSON matching this exact shape:

${COMMON_OUTPUT_FIELDS}

NICHE-SPECIFIC GUIDANCE FOR ARCHITECTURE / ENGINEERING FIRMS:

services_offered examples: "Architectural design", "Structural engineering", "MEP engineering", "Civil engineering", "Land surveying", "Site planning", "Construction administration", "Master planning", "Interior architecture", "Geotechnical engineering", "Landscape architecture"

industries_served examples (project sectors): "Healthcare facilities", "K-12 education", "Higher education", "Multifamily residential", "Senior living", "Civic / municipal", "Industrial", "Mixed-use", "Hospitality", "Office / commercial", "Federal government", "DOT / transportation"

certifications LOOK FOR (be inclusive, AE firms list these in different ways):
  - AIA (American Institute of Architects), Member AIA, AIA [chapter]
  - LEED AP / LEED accredited / LEED Green Associate
  - PE / P.E. / Professional Engineer (with or without state suffix), "PE in TX, OK, NM"
  - "Licensed in [state]" / "Registered in [N] states" / state license numbers
  - "Architects of record" / "Architect of Record"
  - AICP (American Institute of Certified Planners)
  - NCEES, NCARB
  - SE (Structural Engineer), RA (Registered Architect)
  - SBE / DBE / WBE / MBE / WOSB / VOSB / SDVOSB designations
  - State board memberships: "Texas Board of Architectural Examiners", "California Architects Board"
  - Trade memberships: ASLA (landscape), ASCE (civil), ASME, NSPE, USGBC

If the website mentions ANY professional designation, license, or organization affiliation, capture it. Don't require the formal full name - abbreviations alone are valid.

capabilities examples:
  - "BIM-enabled" / "Revit native"
  - "Design-build delivery"
  - "Public / DOT pre-qualification"
  - "Awards: AIA Honor Award 2024", recognition
  - Software stack: Revit, AutoCAD, SketchUp, Civil 3D
  - "In-house renderings / VR walkthroughs"
  - Project size range: "$5M-$200M projects"

unique_positioning should reference: signature project type, signature client, niche specialty (e.g., "specializing in adaptive reuse of historic mills"), team pedigree, longest project tenure. Avoid generic filler ("we design beautiful spaces").

NICHE_MATCH = TRUE EXAMPLES (real AE firm operators - set niche_match = true):
- Firms that produce stamped drawings, sealed construction documents, or signed designs
- Architects, engineers, surveyors, planners selling billable design hours
- Multi-discipline AE firms (architecture + structural + MEP + civil)
- Specialty firms (landscape architecture, interior architecture, geotech)
- Firms with state-licensed PE/RA staff and a project portfolio

NICHE_MATCH = FALSE EXAMPLES (set niche_match = false + wrong_audience_reason):
- AE software vendors (Autodesk, Bluebeam, BIM platforms, Bentley) -> "ae saas vendor"
- Construction technology / contech startups -> "contech vendor"
- Project management software for AE firms -> "saas vendor"
- AE staffing or recruiting firms -> "staffing firm"
- General contractors or builders (they BUILD, AE firms DESIGN) -> "general contractor"
- Design-build CONTRACTORS where construction is primary -> "contractor"
- Materials suppliers serving AE firms (concrete, steel, MEP equipment) -> "materials supplier"
- Industry associations (AIA national, ASCE, NSPE, AGC) -> "industry association"
- Engineering directories or content platforms -> "directory/media"
- Equipment rental serving AE firms -> "equipment vendor"
- Code consulting / permit expediters (not full AE) -> "code consultant"
- Inspection-only firms (no design) -> "inspection only"
- Real estate developers (they HIRE AE firms) -> "developer"
- Mid-level engineer or drafter contact (even at a real AE firm) -> "wrong title level"

${COMMON_RULES}

Output the JSON now.`;
}

function logistics3plPrompt({ company, domain, html, apolloKeywords, apolloDescription }) {
  return `You are a B2B research analyst extracting structured signals from a logistics or 3PL company's website.

COMPANY: ${company}
DOMAIN: ${domain}
APOLLO KEYWORDS: ${apolloKeywords || '(none)'}
APOLLO DESCRIPTION: ${apolloDescription || '(none)'}

WEBSITE HTML (first 30KB):
${(html || '').substring(0, 30000)}

Extract the following structured signals. Output ONLY valid JSON matching this exact shape:

${COMMON_OUTPUT_FIELDS}

NICHE-SPECIFIC GUIDANCE FOR LOGISTICS / 3PL:

services_offered examples: "Freight brokerage", "Asset-based trucking", "Warehousing", "Fulfillment", "Drayage", "Cross-docking", "Less-than-truckload (LTL)", "Full truckload (FTL)", "Refrigerated / reefer", "Flatbed", "Hotshot", "Driveaway / decking", "Final mile delivery", "Customs brokerage", "Freight forwarding (intl)", "Intermodal / rail"

industries_served examples: "E-commerce / DTC", "Automotive parts", "Building materials", "Food & beverage", "Cold chain", "Industrial manufacturing", "Retail", "Government / DOD"

certifications / accreditations LOOK FOR (be inclusive, capture ANY logistics credential):
  - FMCSA MC# / DOT# (capture numbers if visible: "MC-123456", "USDOT 1234567")
  - SmartWay certified (EPA fuel efficiency partner)
  - C-TPAT / CTPAT (customs trade partnership)
  - AEO (Authorized Economic Operator) for international forwarders
  - IATA membership / IATA-certified
  - ISO 9001 / ISO 14001 / ISO 28000 (supply chain security)
  - SCAC code / SCAC-registered
  - CSA (Customs Self-Assessment, Canada)
  - PIP (Partners in Protection, Canada)
  - SBE / WOSB / DBE / MBE designations
  - TIA (Transportation Intermediaries Association) member
  - NMFTA / NMFC participant
  - State motor carrier authority numbers
  - "Bonded warehouse" / "FTZ operator" (Foreign Trade Zone)

If the website mentions any logistics credential, capture it even without the full formal name.

capabilities examples (logistics differentiators):
  - Fleet size if visible: "70 power units, 200 trailers"
  - Geographic coverage: "48 states", "lower 48", "US + Canada", "national"
  - Lanes / specialty routes: "Texas-to-California specialist", "Mexico cross-border"
  - Equipment: "reefer", "flatbed", "specialized heavy haul"
  - Tech stack: McLeod, Trimble TMW, Samsara, KeepTruckin/Motive, Truckstop, DAT
  - Customer-tier signals: "$X million in annual revenue", "X years in business"
  - Direct-shipper-vs-broker positioning

unique_positioning should reference: signature lane, niche freight type, equipment specialization, regional dominance, customer tenure. Avoid generic positioning ("we deliver freight on time").

NICHE_MATCH = TRUE EXAMPLES (real 3PL / logistics operators - set niche_match = true):
- Asset-based carriers that own trucks and employ drivers
- Freight brokerages with operational depth (some drivers, trucks, yards, or warehouses)
- Warehousing / fulfillment operators with physical facilities
- Drayage, intermodal, LTL, FTL, reefer, flatbed, hotshot, and specialized carriers
- Freight forwarders moving real freight (MC# / DOT# visible)
- Final-mile delivery operators with route networks and drivers

NICHE_MATCH = FALSE EXAMPLES (set niche_match = false + wrong_audience_reason):
- Software vendors selling TMS, WMS, fleet management, load boards -> "logistics saas"
- Freight matching marketplaces (Convoy-style, load boards) -> "freight marketplace"
- Autonomous vehicle / robotics developers (Embark, Aurora, Kodiak) -> "autonomous tech vendor"
- Trailer manufacturers, truck builders, equipment makers -> "equipment manufacturer"
- Logistics consulting firms (advice-only, no operations) -> "consulting firm"
- Quality management / ISO certification firms -> "compliance consulting"
- B2B e-commerce marketplaces (furniture B2B, etc.) that happen to ship things -> "b2b marketplace"
- Content / media platforms covering logistics -> "media/content"
- Industry associations (TIA, NMFTA, ATA, CSCMP) -> "industry association"
- AI / SaaS startups selling INTO logistics -> "saas vendor"
- Recruiting firms placing drivers/dispatchers/logistics talent -> "staffing firm"
- Compliance / audit firms (SOC 2, regulatory) -> "compliance vendor"
- Insurance brokers serving the freight industry -> "insurance"
- Fuel cards, ELD providers, factoring companies -> "freight vendor"
- A "VP/Director of Sales" contact at a freight company -> "wrong title - they sell freight services"
- Pure freight brokers with zero operational depth (no drivers, no yards) AND no specialization -> "pure broker, no operations"

${COMMON_RULES}

Output the JSON now.`;
}

function equipmentRentalPrompt({ company, domain, html, apolloKeywords, apolloDescription }) {
  return `You are a B2B research analyst extracting structured signals from an equipment rental company's website.

COMPANY: ${company}
DOMAIN: ${domain}
APOLLO KEYWORDS: ${apolloKeywords || '(none)'}
APOLLO DESCRIPTION: ${apolloDescription || '(none)'}

WEBSITE HTML (first 30KB):
${(html || '').substring(0, 30000)}

Extract the following structured signals. Output ONLY valid JSON matching this exact shape:

${COMMON_OUTPUT_FIELDS}

NICHE-SPECIFIC GUIDANCE FOR EQUIPMENT RENTAL:

services_offered examples: "Aerial lift rental", "Earthmoving equipment rental", "Material handling rental", "Tool rental", "Power equipment rental", "Scaffolding rental", "Generator rental", "Compressor rental", "Heat / cooling rental", "Pump rental", "Trench safety rental", "Equipment delivery & pickup", "On-site service & repair", "Operator training"

industries_served examples (rental customer segments): "General contractors", "Commercial construction", "Industrial construction", "Municipal / public works", "Roofing contractors", "Concrete contractors", "Electrical contractors", "Mechanical contractors", "Oil & gas", "Utilities", "Disaster response", "Film & event production", "Homeowner / DIY"

certifications LOOK FOR:
  - ARA (American Rental Association) member
  - OSHA 10 / OSHA 30 trained operators
  - IPAF / SIA certified (aerial lift training)
  - ISN / Avetta / PEC compliance (contractor safety platforms)
  - Manufacturer training / authorized dealer status
  - SBE / DBE / WBE designations

capabilities examples (rental-specific):
  - Specific equipment categories with brand names: "JLG aerial lifts", "Genie scissor lifts", "CAT skid steers", "Bobcat compact track loaders", "Multiquip generators", "Atlas Copco compressors"
  - Equipment age / fleet size: "fleet under 3 years old", "150+ pieces"
  - Service area in miles or counties: "100-mile delivery radius", "serves 6 counties"
  - Number of branches/yards: "3 locations across Phoenix metro"
  - 24/7 emergency rental
  - Telematics / fleet tracking offered to customers
  - Rental software stack (Point-of-Rental, Wynne, Texada, Alert) if mentioned

unique_positioning should reference: equipment specialization, service-area dominance, longest-tenured contractor relationships, niche equipment categories competitors don't carry. Avoid generic ("we have great equipment and great service").

NICHE_MATCH = TRUE EXAMPLES (real equipment rental operators - set niche_match = true):
- Yards that physically rent out construction equipment, aerial lifts, generators, tools
- Heavy equipment rental houses (CAT, Bobcat, JLG, Genie fleets)
- Specialty rental (scaffolding, trench safety, pumps, generators, climate control)
- Multi-branch regional rental operators with fleets and delivery
- Tool rental yards serving contractors

NICHE_MATCH = FALSE EXAMPLES (set niche_match = false + wrong_audience_reason):
- Rental management software (Point-of-Rental, Wynne, Texada, Alert) -> "rental saas"
- Equipment dealers or resellers (sell equipment, don't rent it) -> "equipment dealer"
- B2C rental (party rental, costume, tuxedo, wedding, vacation, car rental) -> "b2c rental"
- Real estate / property rental -> "real estate"
- Self-storage operators -> "storage operator"
- Manufacturers of construction equipment (CAT corporate, JLG corporate, Genie corporate) -> "equipment manufacturer"
- Equipment financing / leasing companies (financial only, no fleet) -> "equipment finance"
- Equipment auction sites (Ritchie Bros, IronPlanet, etc.) -> "auction marketplace"
- Online rental marketplaces (BigRentz, EquipmentShare-style) -> "rental marketplace"
- Industry associations (ARA, AED, NUCA) -> "industry association"
- Heavy equipment trade publications -> "media/content"
- Equipment transportation companies -> "logistics service"
- Mega-corp national rental chains (United Rentals, Sunbelt, Herc, Ahern) -> "mega-corp"

${COMMON_RULES}

Output the JSON now.`;
}

const TARGET_NICHES = ['machine_shop', 'ae_firm', 'logistics_3pl', 'equipment_rental'];

const PROMPT_BUILDERS = {
  machine_shop: machineShopPrompt,
  ae_firm: aeFirmPrompt,
  logistics_3pl: logistics3plPrompt,
  equipment_rental: equipmentRentalPrompt,
};

function buildPromptForNiche(niche, ctx) {
  const builder = PROMPT_BUILDERS[niche];
  if (!builder) return null;
  return builder(ctx);
}

// =============================================================================
// Apollo-only fallback prompt (v0.6.0 - 2026-05-13)
// Used when the website returns no usable HTML but Apollo gave us a description
// + keywords. Pre-fix, these prospects came back with niche_match=null. Audit
// showed ~50-60% have enough Apollo signal to make a reliable decision.
//
// Smaller prompt (no 80KB website blob), so we run it with lower maxBudgetUsd.
// =============================================================================

const NICHE_BLURBS = {
  machine_shop: 'a machine shop / custom manufacturer (CNC, EDM, milling, turning, fabrication, contract manufacturing for OEMs)',
  ae_firm: 'an architecture or engineering firm (produces stamped drawings / sealed designs / billable design hours)',
  logistics_3pl: 'a logistics / 3PL operator (owns trucks, runs warehouses, brokers freight WITH operational depth, drives drayage / intermodal / LTL / FTL / reefer)',
  equipment_rental: 'an equipment rental yard (physically rents construction equipment, aerial lifts, generators, tools to contractors)',
};

const NICHE_WRONG_AUDIENCE = {
  machine_shop: 'SaaS vendor, CAD/CAM software, machine dealer, tool distributor, industrial supply, manufacturing consultant, industry association, staffing firm, design-only engineering services, 3D-printing-only shop',
  ae_firm: 'AE software vendor, contech, project mgmt SaaS, staffing firm, general contractor, materials supplier, industry association, code consultant, inspection-only, real estate developer, mid-level employee at a real AE firm',
  logistics_3pl: 'logistics SaaS, freight marketplace, autonomous tech vendor, equipment manufacturer, consulting firm, compliance vendor, B2B marketplace, media/content, industry association, recruiting firm, freight vendor (fuel cards/ELD/factoring), pure broker with zero operational depth',
  equipment_rental: 'rental SaaS, equipment dealer (sells, not rents), B2C rental (party/costume/wedding/vacation/car), real estate, self-storage, equipment manufacturer, equipment finance, auction marketplace, online rental marketplace, industry association, equipment transport, mega-corp national chain',
};

function buildApolloOnlyPrompt(niche, { company, domain, apolloKeywords, apolloDescription }) {
  const nicheBlurb = NICHE_BLURBS[niche];
  const wrongAudienceList = NICHE_WRONG_AUDIENCE[niche];
  if (!nicheBlurb) return null;

  // If we have no Apollo data at all, there's nothing to extract from.
  const hasDesc = apolloDescription && apolloDescription.length > 20;
  const hasKeywords = apolloKeywords && apolloKeywords.length >= 3;
  if (!hasDesc && !hasKeywords) return null;

  return `You are a B2B research analyst. The prospect's website was unreachable or empty. Decide whether they fit the target niche using ONLY the Apollo data below.

TARGET NICHE: ${niche} - ${nicheBlurb}

WRONG-AUDIENCE PATTERNS (set niche_match = false if any apply): ${wrongAudienceList}

COMPANY: ${company}
DOMAIN: ${domain}
APOLLO KEYWORDS: ${apolloKeywords || '(none)'}
APOLLO DESCRIPTION: ${apolloDescription || '(none)'}

Output ONLY a JSON object matching this exact shape:

${COMMON_OUTPUT_FIELDS}

INSTRUCTIONS:
- Decide niche_match (true/false) based on Apollo signal only.
- Confidence will usually be LOWER than website-based extraction (typical range 0.5-0.8). That's expected. Don't fake high confidence.
- Set unique_positioning to one sentence describing what they do from the Apollo description.
- Set services_offered / industries_served / certifications / capabilities to what's inferable from Apollo. Empty arrays are fine when not stated.
- years_in_business: null unless explicitly in the Apollo description.
- is_family_owned: null unless explicitly stated.
- location_focus: extract from Apollo description if mentioned.

${COMMON_RULES}

Output the JSON now.`;
}

module.exports = {
  TARGET_NICHES,
  buildPromptForNiche,
  buildApolloOnlyPrompt,
  // Exported individually for testing
  machineShopPrompt,
  aeFirmPrompt,
  logistics3plPrompt,
  equipmentRentalPrompt,
};
