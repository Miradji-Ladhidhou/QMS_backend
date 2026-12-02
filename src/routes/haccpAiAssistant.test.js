import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import app from '../app.js';
import { admin, createTenant } from '../test-utils/tenant.js';

const aiMocks = vi.hoisted(() => ({ generateHaccpMethodologyAssistant: vi.fn() }));
vi.mock('../services/groq.js', async (importOriginal) => ({
  ...(await importOriginal()),
  generateHaccpMethodologyAssistant: aiMocks.generateHaccpMethodologyAssistant,
}));

vi.setConfig({ testTimeout: 30000 });

let tenant;

afterEach(async () => {
  vi.clearAllMocks();
  if (tenant) {
    await tenant.cleanup();
    tenant = undefined;
  }
});

const response = {
  prompt_version: 'haccp-step-1-v1',
  answer: 'Examinez les compétences nécessaires à l’équipe.',
  uncertainty: 'Les fonctions présentes dans l’entreprise ne sont pas toutes connues.',
  suggestions: [{
    title: 'Compléter les compétences',
    text: 'Lister les compétences nécessaires et les écarts à combler.',
    rationale: 'La composition de l’équipe doit correspondre au procédé étudié.',
    uncertainty: 'Les compétences individuelles restent à confirmer.',
    source_guidance: 'Aucune source externe n’a été vérifiée.',
  }],
};

async function createPlan(token) {
  return request(app)
    .post('/api/haccp/plans')
    .set('Authorization', `Bearer ${token}`)
    .send({ title: 'Plan de test IA', team: 'Équipe HACCP' })
    .expect(201);
}

describe('Assistante méthodologique HACCP', () => {
  it('génère des suggestions contextuelles, journalise leur décision sans modifier le plan', async () => {
    tenant = await createTenant({ extraUsers: [{ role: 'manager' }] });
    const manager = tenant.users[0];
    const plan = await createPlan(tenant.admin.token);
    aiMocks.generateHaccpMethodologyAssistant.mockResolvedValue(response);

    const generated = await request(app)
      .post(`/api/haccp/plans/${plan.body.id}/assistant/1`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ question: 'Quelles compétences dois-je vérifier ?' })
      .expect(200);
    expect(generated.body).toEqual(response);
    expect(generated.headers['x-ai-generation-id']).toBeTruthy();
    expect(aiMocks.generateHaccpMethodologyAssistant).toHaveBeenCalledWith(expect.objectContaining({
      principleNumber: 1,
      stepNumber: 1,
      stepTitle: 'Constituer l’équipe HACCP',
      question: 'Quelles compétences dois-je vérifier ?',
      context: expect.objectContaining({ team: expect.any(Object) }),
    }));

    await request(app)
      .post(`/api/haccp/plans/${plan.body.id}/assistant/1/decisions`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({
        generation_id: generated.headers['x-ai-generation-id'],
        suggestion_index: 0,
        status: 'accepted',
      })
      .expect(201);
    await request(app)
      .post(`/api/haccp/plans/${plan.body.id}/assistant/1/decisions`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({
        generation_id: generated.headers['x-ai-generation-id'],
        suggestion_index: 0,
        status: 'modified',
        applied_text: 'Suggestion revue et adaptée par l’équipe.',
      })
      .expect(201);
    await request(app)
      .post(`/api/haccp/plans/${plan.body.id}/assistant/1/decisions`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({
        generation_id: generated.headers['x-ai-generation-id'],
        suggestion_index: 0,
        status: 'rejected',
      })
      .expect(201);

    const history = await request(app)
      .get(`/api/haccp/plans/${plan.body.id}/assistant/1/history`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .expect(200);
    expect(history.body[0].suggestions[0]).toMatchObject({
      status: 'rejected',
      applied_text: null,
    });
    expect(history.body[0].suggestions[0].decision_history[0]).toMatchObject({
      status: 'accepted',
      user_label: 'Vous',
    });
    expect(history.body[0].suggestions[0].decision_history.map((item) => item.status))
      .toEqual(['accepted', 'modified', 'rejected']);

    const otherUserHistory = await request(app)
      .get(`/api/haccp/plans/${plan.body.id}/assistant/1/history`)
      .set('Authorization', `Bearer ${manager.token}`)
      .expect(200);
    expect(otherUserHistory.body).toEqual([]);

    const unchangedPlan = await request(app)
      .get(`/api/haccp/plans/${plan.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .expect(200);
    expect(unchangedPlan.body.team).toBe('Équipe HACCP');
    expect(unchangedPlan.body.team_members).toBeNull();
  });

  it('n’autorise pas les rôles lecteur et isole les plans entre tenants', async () => {
    tenant = await createTenant({ extraUsers: [{ role: 'member' }] });
    const member = tenant.users[0];
    const plan = await createPlan(tenant.admin.token);
    aiMocks.generateHaccpMethodologyAssistant.mockResolvedValue(response);

    await request(app)
      .post(`/api/haccp/plans/${plan.body.id}/assistant/1`)
      .set('Authorization', `Bearer ${member.token}`)
      .send({ question: 'Question suffisamment longue' })
      .expect(403);
    expect(aiMocks.generateHaccpMethodologyAssistant).not.toHaveBeenCalled();

    const otherTenant = await createTenant();
    try {
      await request(app)
        .get(`/api/haccp/plans/${plan.body.id}/assistant/1/history`)
        .set('Authorization', `Bearer ${otherTenant.admin.token}`)
        .expect(404);
    } finally {
      await otherTenant.cleanup();
    }
  });

  it('respecte la désactivation IA par tenant sans appeler le fournisseur', async () => {
    tenant = await createTenant();
    const plan = await createPlan(tenant.admin.token);
    const { data: current, error: readError } = await admin.from('tenants')
      .select('ai_modules').eq('id', tenant.tenantId).single();
    expect(readError).toBeNull();
    const update = await admin.from('tenants')
      .update({ ai_modules: { ...current.ai_modules, haccp: false } })
      .eq('id', tenant.tenantId);
    expect(update.error).toBeNull();

    await request(app)
      .post(`/api/haccp/plans/${plan.body.id}/assistant/1`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ question: 'Quelles compétences dois-je vérifier ?' })
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe('AI_MODULE_DISABLED'));
    expect(aiMocks.generateHaccpMethodologyAssistant).not.toHaveBeenCalled();
  });

  it('renvoie une erreur explicite si le fournisseur IA est indisponible', async () => {
    tenant = await createTenant();
    const plan = await createPlan(tenant.admin.token);
    aiMocks.generateHaccpMethodologyAssistant.mockRejectedValue(new Error('provider offline'));

    const result = await request(app)
      .post(`/api/haccp/plans/${plan.body.id}/assistant/8`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ question: 'Comment valider la source de ces limites ?' })
      .expect(503);
    expect(result.body.error).toMatch(/indisponible/i);
    expect(result.body.error).not.toContain('provider offline');
  });
});
