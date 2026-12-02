import { describe, expect, it } from 'vitest';
import { buildHaccpAssistantContext } from './haccpAiAssistantContext.js';
import { validAiResult } from './aiResultValidation.js';

const plan = {
  id: 'private-plan-id',
  tenant_id: 'private-tenant-id',
  product_description: 'Produit prêt à consommer',
  team_members: [{ name: 'Nom confidentiel', role: 'Qualité', competencies: 'HACCP', is_responsible: true }],
  product_composition: 'Composition documentée',
  intended_use: 'Consommation après préparation',
  flow_diagram_confirmed_at: '2026-01-15',
};
const steps = [{
  name: 'Cuisson',
  description: 'Traitement thermique',
  hazards: [{
    hazard_type: 'biological',
    description: 'Danger microbiologique',
    existing_controls: 'Mesure existante',
    likelihood: 2,
    severity: 4,
    is_significant: true,
    justification: 'Risque à analyser',
    control_type: 'ccp',
    decision_justification: 'Décision humaine',
    ccp: {
      critical_limits: 'Limite à valider',
      validation_evidence: 'Preuve de validation',
      monitoring_procedure: 'Surveillance',
      monitoring_frequency: 'Chaque lot',
      corrective_action_procedure: 'Correction',
      verification_procedure: 'Vérification',
      verification_frequency: 'Chaque semaine',
    },
  }],
}];

describe('Contexte de l’assistante HACCP', () => {
  it('n’envoie que des données utiles aux étapes déjà atteintes et omet les noms personnels', () => {
    const step6 = buildHaccpAssistantContext(plan, steps, 6);
    expect(step6.team.members[0]).toEqual({ role: 'Qualité', competencies: 'HACCP', responsible: true });
    expect(JSON.stringify(step6)).not.toContain('Nom confidentiel');
    expect(JSON.stringify(step6)).not.toContain('private-tenant-id');
    expect(step6.process.steps[0].hazards[0]).not.toHaveProperty('control_type');
    expect(step6.process.steps[0].hazards[0]).not.toHaveProperty('ccp');

    const step7 = buildHaccpAssistantContext(plan, steps, 7);
    expect(step7.process.steps[0].hazards[0].control_type).toBe('ccp');
    expect(step7.process.steps[0].hazards[0]).not.toHaveProperty('ccp');

    const step8 = buildHaccpAssistantContext(plan, steps, 8);
    expect(step8.process.steps[0].hazards[0].ccp).toMatchObject({
      critical_limits: 'Limite à valider',
      validation_evidence: 'Preuve de validation',
    });
    expect(step8.process.steps[0].hazards[0].ccp).not.toHaveProperty('monitoring_procedure');
  });

  it('ajoute seulement les champs de surveillance, correction et vérification au bon jalon', () => {
    expect(buildHaccpAssistantContext(plan, steps, 9).process.steps[0].hazards[0].ccp)
      .toHaveProperty('monitoring_procedure');
    expect(buildHaccpAssistantContext(plan, steps, 9).process.steps[0].hazards[0].ccp)
      .not.toHaveProperty('corrective_action');
    expect(buildHaccpAssistantContext(plan, steps, 10).process.steps[0].hazards[0].ccp)
      .toHaveProperty('corrective_action');
    expect(buildHaccpAssistantContext(plan, steps, 10).process.steps[0].hazards[0].ccp)
      .not.toHaveProperty('verification_procedure');
    expect(buildHaccpAssistantContext(plan, steps, 11).process.steps[0].hazards[0].ccp)
      .toHaveProperty('verification_procedure');
  });

  it('valide le contrat de réponse et exige le prompt versionné et l’incertitude', () => {
    const result = {
      prompt_version: 'haccp-step-8-v1',
      answer: 'Réponse contextualisée.',
      uncertainty: 'Une source reste à vérifier.',
      suggestions: [{
        title: 'Vérifier la source',
        text: 'Consulter une source vérifiable.',
        rationale: 'La donnée doit être confirmée.',
        uncertainty: 'La source n’a pas été vérifiée.',
        source_guidance: 'Aucune source externe n’a été vérifiée.',
      }],
    };
    expect(validAiResult('/api/haccp/plans/example/assistant/8', result)).toBe(true);
    expect(validAiResult('/api/haccp/plans/example/assistant/8', { ...result, prompt_version: 'haccp-step-7-v1' })).toBe(false);
    expect(validAiResult('/api/haccp/plans/example/assistant/8', { ...result, uncertainty: '' })).toBe(false);
  });
});
