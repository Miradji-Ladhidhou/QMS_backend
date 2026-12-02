export const AI_MODULES = ['capas', 'qqoqccp', 'pdca', 'risks', 'haccp', 'audits', 'management_reviews', 'kpis', 'problem_guide'];

const ACTIONS = [
  ['problem_guide', /^\/api\/ai\/problem-guide-search$/],
  ['capas', /^\/api\/ai\/capa-suggestion$/],
  ['risks', /^\/api\/(?:ai\/risk-treatment-suggestion|risks\/service-suggestion)$/],
  ['haccp', /^\/api\/(?:ai\/haccp-(?:surveillance|significance|ccp)-suggestion|haccp\/steps\/[^/]+\/hazard-suggestion|haccp\/plans\/[^/]+\/assistant\/[1-9]|haccp\/plans\/[^/]+\/assistant\/1[0-2])$/],
  ['qqoqccp', /^\/api\/qqoqccp\/[^/]+\/generate$/],
  ['pdca', /^\/api\/pdca\/[^/]+\/generate$/],
  ['audits', /^\/api\/audits\/[^/]+\/checklist\/generate$/],
  ['management_reviews', /^\/api\/management-reviews\/[^/]+\/ai-draft$/],
  ['kpis', /^\/api\/kpi-imports\/[^/]+\/ai-suggestion$/],
];

export function aiModuleForRequest(req) {
  if (req.method !== 'POST') return null;
  const path = `${req.baseUrl}${req.path}`.replace(/\/$/, '');
  return ACTIONS.find(([, pattern]) => pattern.test(path))?.[0] || null;
}

export function effectiveAiModules(settings) {
  return Object.fromEntries(AI_MODULES.map((key) => [key, settings?.[key] !== false]));
}
