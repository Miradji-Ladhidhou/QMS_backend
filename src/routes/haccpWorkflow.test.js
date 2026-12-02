import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import app from '../app.js';
import { createTenant } from '../test-utils/tenant.js';

vi.setConfig({ testTimeout: 30000 });

let tenant;

afterEach(async () => {
  if (tenant) {
    await tenant.cleanup();
    tenant = undefined;
  }
});

async function createPlan(token, overrides = {}) {
  return request(app)
    .post('/api/haccp/plans')
    .set('Authorization', `Bearer ${token}`)
    .send({ title: 'Plan de test', team: 'Équipe HACCP', ...overrides });
}

describe('Workflow méthodologique HACCP', () => {
  it('impose la validation chronologique et recalcule la progression', async () => {
    tenant = await createTenant();
    const plan = await createPlan(tenant.admin.token, {
      product_description: 'Produit décrit',
      product_characteristics: 'Produit frais réfrigéré',
    });

    const initial = await request(app)
      .get(`/api/haccp/plans/${plan.body.id}/workflow`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .expect(200);
    expect(initial.body).toMatchObject({ validated_steps: 0, total_steps: 12, progress_percent: 0 });
    expect(initial.body.steps[1].locked).toBe(true);

    const lockedAttempt = await request(app)
      .post(`/api/haccp/plans/${plan.body.id}/workflow/2/status`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ status: 'validated' })
      .expect(409);
    expect(lockedAttempt.body.error).toMatch(/étapes précédentes/i);

    await request(app)
      .post(`/api/haccp/plans/${plan.body.id}/workflow/1/status`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ status: 'validated' })
      .expect(200);

    const secondStep = await request(app)
      .post(`/api/haccp/plans/${plan.body.id}/workflow/2/status`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ status: 'validated' })
      .expect(200);
    expect(secondStep.body.validated_steps).toBe(2);
    expect(secondStep.body.principles[0].status).toBe('in_progress');
  });

  it('réserve le déverrouillage à admin, trace sa justification et invalide une étape après modification', async () => {
    tenant = await createTenant({ extraUsers: [{ role: 'manager' }] });
    const manager = tenant.users[0];
    const plan = await createPlan(tenant.admin.token);

    await request(app)
      .post(`/api/haccp/plans/${plan.body.id}/workflow/4/unlock`)
      .set('Authorization', `Bearer ${manager.token}`)
      .send({ reason: 'Besoin de commencer le diagramme en parallèle.' })
      .expect(403);

    const unlocked = await request(app)
      .post(`/api/haccp/plans/${plan.body.id}/workflow/4/unlock`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ reason: 'Besoin de commencer le diagramme en parallèle.' })
      .expect(201);
    expect(unlocked.body.steps[3]).toMatchObject({ locked: false, unlocked_by_override: true });

    await request(app)
      .post(`/api/haccp/plans/${plan.body.id}/workflow/1/status`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ status: 'validated' })
      .expect(200);
    await request(app)
      .patch(`/api/haccp/plans/${plan.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ team: 'Équipe modifiée' })
      .expect(200);

    const refreshed = await request(app)
      .get(`/api/haccp/plans/${plan.body.id}/workflow`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .expect(200);
    expect(refreshed.body.steps[0].status).toBe('in_progress');
  });

  it('n’expose pas la progression d’un autre tenant', async () => {
    tenant = await createTenant();
    const otherTenant = await createTenant();
    const plan = await createPlan(otherTenant.admin.token);
    try {
      await request(app)
        .get(`/api/haccp/plans/${plan.body.id}/workflow`)
        .set('Authorization', `Bearer ${tenant.admin.token}`)
        .expect(404);
    } finally {
      await otherTenant.cleanup();
    }
  });

  it('enregistre les détails structurés sans remplacer le dossier existant', async () => {
    tenant = await createTenant();
    const plan = await createPlan(tenant.admin.token, {
      product_description: 'Produit historique',
      team: 'Équipe historique',
    });

    await request(app)
      .post(`/api/haccp/plans/${plan.body.id}/workflow/1/status`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ status: 'validated' })
      .expect(200);

    await request(app)
      .patch(`/api/haccp/plans/${plan.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({
        team_members: [{
          name: 'A. Martin',
          role: 'Responsable qualité',
          competencies: 'Analyse des dangers',
          is_responsible: true,
        }],
        product_composition: 'Ingrédients documentés',
        product_packaging: 'Conditionnement fermé',
        product_shelf_life: 'DLC indiquée sur l’étiquette',
        product_storage_conditions: 'Conservation réfrigérée',
        flow_diagram_confirmed_at: '2026-02-01',
        flow_diagram_confirmation_participants: 'Équipe HACCP',
        flow_diagram_deviations: 'Aucun écart observé',
      })
      .expect(200);

    const fetched = await request(app)
      .get(`/api/haccp/plans/${plan.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .expect(200);
    expect(fetched.body).toMatchObject({
      product_description: 'Produit historique',
      team: 'Équipe historique',
      product_composition: 'Ingrédients documentés',
      flow_diagram_confirmed_at: '2026-02-01',
      flow_diagram_confirmation_participants: 'Équipe HACCP',
      flow_diagram_deviations: 'Aucun écart observé',
    });
    expect(fetched.body.team_members[0]).toMatchObject({
      name: 'A. Martin',
      role: 'Responsable qualité',
      is_responsible: true,
    });

    const workflow = await request(app)
      .get(`/api/haccp/plans/${plan.body.id}/workflow`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .expect(200);
    expect(workflow.body.steps[0].status).toBe('in_progress');

    await request(app)
      .patch(`/api/haccp/plans/${plan.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ team_members: [{ name: 7 }] })
      .expect(400);
  });
});
