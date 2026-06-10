// services/research-service/src/tech-stack/detect.js
// Deterministic tech-stack detection. Pure function, zero network, zero tokens.
// Runs in <10ms against 200KB HTML. Called by the research-brief handler BEFORE
// the parent agent spawns subagents - the result is injected as a pre-computed fact.

const patterns = require('./patterns');

function detectTechStack(html) {
  if (!html || typeof html !== 'string' || html.length === 0) return [];
  const found = new Set();
  for (const pattern of patterns) {
    if (pattern.regex.test(html)) {
      found.add(pattern.name);
    }
  }
  return Array.from(found);
}

module.exports = { detectTechStack };
