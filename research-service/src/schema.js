// services/research-service/src/schema.js
// Zod runtime validation for request body + research brief shape + response envelope.
// Enforces NO_SIGNAL sentinel at the type boundary (RESEARCH-04).
//
// v0.3.0 (2026-05-07): Added niche-specific extraction fields + Apollo passthrough.
//   - Niche fields populate when industry IN ('machine_shop','ae_firm','logistics_3pl','equipment_rental')
//   - Apollo passthrough fields populate when n8n workflow forwards them (founded_year, employee_count, etc.)
//   - Legacy news/hiring fields remain for non-target industries.
//   - All new fields are optional in the schema so legacy callers keep working.

const { z } = require('zod');

const ResearchBriefSchema = z.object({
  // RESEARCH-01 (news) - legacy path, populated for non-target niches OR if news fires
  recent_news: z.string(),
  news_date: z.string(),
  news_url: z.string(),

  // RESEARCH-02 (tech stack - always pre-computed, overwritten before validation)
  tech_stack: z.array(z.string()),

  // RESEARCH-03 (hiring) - legacy path, populated for non-target niches OR if hiring fires
  hiring_signals: z.string(),
  hiring_roles: z.array(z.string()),

  // RESEARCH-04 (synthesized narrative, strict max length)
  brief_text: z.string().max(900), // bumped from 600 to fit niche signals

  // === v0.3.0 niche-specific signals (target niches only) ===
  // Optional in schema so non-target paths still validate.
  niche: z.string().optional(),                              // e.g. "machine_shop"
  services_offered: z.array(z.string()).optional(),
  industries_served: z.array(z.string()).optional(),
  certifications: z.array(z.string()).optional(),
  capabilities: z.array(z.string()).optional(),
  years_in_business: z.number().int().nullable().optional(),
  is_family_owned: z.boolean().nullable().optional(),
  location_focus: z.string().nullable().optional(),
  unique_positioning: z.string().optional(),
  niche_match: z.boolean().nullable().optional(),
  niche_match_confidence: z.number().min(0).max(1).nullable().optional(),  // v0.6.0
  wrong_audience_reason: z.string().nullable().optional(),

  // === v0.3.0 Apollo passthrough (best-effort, only if n8n forwards them) ===
  apollo_founded_year: z.number().int().nullable().optional(),
  apollo_employee_count: z.number().int().nullable().optional(),
  apollo_keywords: z.array(z.string()).optional(),
  apollo_description: z.string().nullable().optional(),

  // Metadata
  generated_at: z.string(),
  cost_usd: z.number(),
  model_used: z.string(),
});

const RequestBodySchema = z.object({
  company: z.string().min(1),
  domain: z.string().min(1),
  firstName: z.string().optional(),
  title: z.string().optional(),
  industry: z.string().optional(),
  html: z.string().max(500_000).optional(),

  // === v0.3.0 Apollo passthrough fields (optional) ===
  // n8n workflow forwards these from the Apollo enrichment step. Loosely typed
  // because Apollo data quality varies. Service treats them as best-effort.
  apolloFoundedYear: z.union([z.number(), z.string()]).nullable().optional(),
  apolloEmployeeCount: z.union([z.number(), z.string()]).nullable().optional(),
  apolloKeywords: z.array(z.string()).optional(),
  apolloDescription: z.string().nullable().optional(),
});

const ResearchBriefResponseSchema = z.object({
  status: z.enum(['ok', 'error', 'partial']),
  version: z.string(),
  brief: ResearchBriefSchema.nullable(),
  error: z.string().optional(),
});

module.exports = { ResearchBriefSchema, RequestBodySchema, ResearchBriefResponseSchema };
