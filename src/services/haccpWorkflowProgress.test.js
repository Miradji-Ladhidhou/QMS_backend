import { describe, expect, it } from 'vitest';
import { buildHaccpWorkflowProgress, getHaccpStepReadiness } from './haccpWorkflowProgress.js';

const progress = (methodology_step, status = 'validated') => ({ methodology_step, status });

describe('Progression chronologique HACCP', () => {
  it('calcule les statuts de principe et la progression à partir des 12 étapes', () => {
    const result = buildHaccpWorkflowProgress({
      progressRows: [progress(1), progress(2, 'completed'), progress(7)],
      overrideRows: [],
    });

    expect(result.progress_percent).toBe(8);
    expect(result.steps[6].locked).toBe(true);
    expect(result.principles).toEqual([
      { principle_number: 1, status: 'in_progress' },
      { principle_number: 2, status: 'in_progress' },
      { principle_number: 3, status: 'not_started' },
      { principle_number: 4, status: 'not_started' },
      { principle_number: 5, status: 'not_started' },
      { principle_number: 6, status: 'not_started' },
      { principle_number: 7, status: 'not_started' },
    ]);
  });

  it('ne déverrouille que l’étape couverte par une exception tracée', () => {
    const result = buildHaccpWorkflowProgress({
      progressRows: [],
      overrideRows: [{ methodology_step: 4 }],
    });

    expect(result.steps[2].locked).toBe(true);
    expect(result.steps[3]).toMatchObject({ locked: false, unlocked_by_override: true });
    expect(result.steps[4].locked).toBe(true);
  });

  it('retire une validation lorsque les données requises ne sont plus prêtes', () => {
    const progressRows = Array.from({ length: 8 }, (_, index) => progress(index + 1));
    const readinessByStep = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [index + 1, { ready: true, missing: [] }])
    );
    readinessByStep[8] = { ready: false, missing: ['no_ccp_justification'] };

    const result = buildHaccpWorkflowProgress({ progressRows, readinessByStep });

    expect(result.steps[7]).toMatchObject({
      status: 'in_progress',
      ready: false,
      missing: ['no_ccp_justification'],
    });
  });

  it('calcule la complétude d’après les données historiques sans les valider automatiquement', () => {
    const plan = {
      team: 'Équipe HACCP',
      product_description: 'Produit décrit',
      product_characteristics: 'Produit frais réfrigéré',
    };

    expect(getHaccpStepReadiness(plan, [], 1)).toEqual({ ready: true, missing: [] });
    expect(getHaccpStepReadiness(plan, [], 2)).toEqual({ ready: true, missing: [] });
    expect(buildHaccpWorkflowProgress({ readinessByStep: { 1: { ready: true, missing: [] } } }).steps[0].status).toBe('not_started');
  });

  it('accepte les données structurées du produit, de l’équipe et de la confirmation', () => {
    const teamPlan = {
      team_members: [{ name: 'A. Martin', role: 'Responsable qualité', competencies: 'HACCP', is_responsible: true }],
    };
    const productPlan = {
      product_description: 'Produit frais',
      product_composition: 'Ingrédients documentés',
      product_packaging: 'Conditionnement fermé',
      product_shelf_life: 'DLC indiquée',
      product_storage_conditions: 'Conservation réfrigérée',
    };
    const confirmationPlan = {
      flow_diagram_confirmed_at: '2026-02-01',
      flow_diagram_confirmation_participants: 'Équipe HACCP',
      flow_diagram_deviations: 'Aucun écart observé',
    };

    expect(getHaccpStepReadiness(teamPlan, [], 1)).toEqual({ ready: true, missing: [] });
    expect(getHaccpStepReadiness(productPlan, [], 2)).toEqual({ ready: true, missing: [] });
    expect(getHaccpStepReadiness({ ...productPlan, product_storage_conditions: '' }, [], 2).ready).toBe(false);
    expect(getHaccpStepReadiness(confirmationPlan, [], 5)).toEqual({ ready: true, missing: [] });
    expect(getHaccpStepReadiness({ flow_diagram_confirmed_at: '2026-02-01' }, [], 5).ready).toBe(false);
  });

  it('exige une justification lorsqu’aucun CCP n’est retenu', () => {
    const plan = { no_ccp_justification: '' };
    const steps = [{ step_number: 1, hazards: [{ control_type: 'prp' }] }];

    expect(getHaccpStepReadiness(plan, steps, 8)).toEqual({ ready: false, missing: ['no_ccp_justification'] });
    const justifiedPlan = { no_ccp_justification: 'Décision justifiée par l’équipe' };
    expect(getHaccpStepReadiness(justifiedPlan, steps, 8)).toEqual({ ready: true, missing: [] });
    expect(getHaccpStepReadiness(justifiedPlan, steps, 9)).toEqual({ ready: true, missing: [] });
    expect(getHaccpStepReadiness(justifiedPlan, steps, 10)).toEqual({ ready: true, missing: [] });
  });
});
