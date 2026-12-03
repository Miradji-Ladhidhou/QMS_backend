import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import app from '../app.js';
import { createTenant, admin } from '../test-utils/tenant.js';

let tenant;
const completeDossier = {
  prerequisites: 'Programme de nettoyage, hygiène et maîtrise de l’eau.',
  intended_use: 'Produit consommé après réfrigération et préparation.',
  consumer_groups: 'Consommateurs adultes, dont personnes vulnérables.',
  product_characteristics: 'Produit frais, prêt à consommer, conservé réfrigéré.',
  flow_diagram_reference: 'Diagramme FAB-01, version 3.',
  flow_diagram_verification: 'Diagramme parcouru sur site par l’équipe HACCP le 2026-06-01.',
  validation_review_notes: 'Capacité des mesures de maîtrise revue à partir du rapport VAL-2026.',
  verification_review_notes: 'Bonne application revue à partir des relevés et contrôles VER-2026.',
};
const driftDetails = {
  lot_reference: 'LOT-2026-04',
  product_disposition: 'Lot isolé en chambre froide dédiée.',
  disposition_decision: 'Responsable qualité autorise destruction du lot.',
  return_to_control: 'Chambre froide réglée et température stabilisée.',
  effectiveness_verification: 'Deux relevés consécutifs conformes après réglage.',
};

afterEach(async () => {
  if (tenant) {
    await tenant.cleanup();
    tenant = undefined;
  }
});

async function makePlan(token, overrides = {}) {
  const res = await request(app)
    .post('/api/haccp/plans')
    .set('Authorization', `Bearer ${token}`)
    .send({ title: 'Fabrication de yaourt nature', ...overrides });
  return res;
}

async function makeStep(token, planId, overrides = {}) {
  const res = await request(app)
    .post(`/api/haccp/plans/${planId}/steps`)
    .set('Authorization', `Bearer ${token}`)
    .send({ name: 'Pasteurisation', ...overrides });
  return res;
}

async function makeHazard(token, stepId, overrides = {}) {
  const res = await request(app)
    .post(`/api/haccp/steps/${stepId}/hazards`)
    .set('Authorization', `Bearer ${token}`)
    .send({ hazard_type: 'biological', description: 'Survie de Listeria', likelihood: 2, severity: 5, ...overrides });
  return res;
}

async function makeCcp(token, hazardId, overrides = {}) {
  const decision = await request(app)
    .patch(`/api/haccp/hazards/${hazardId}`)
    .set('Authorization', `Bearer ${token}`)
    .send({ control_type: 'ccp', decision_justification: 'Cette étape maîtrise directement ce danger.' });
  if (decision.status !== 200) return decision;

  const userId = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub;
  const res = await request(app)
    .post(`/api/haccp/hazards/${hazardId}/ccps`)
    .set('Authorization', `Bearer ${token}`)
    .send({
      critical_limits: '≥ 85°C pendant 15 secondes',
      monitoring_procedure: 'Sonde de température en continu',
      monitoring_frequency: 'À chaque lot',
      monitoring_responsible: userId,
      corrective_action_procedure: 'Arrêter le procédé, isoler le lot et ouvrir une investigation.',
      verification_procedure: 'Revue indépendante des relevés et étalonnage de la sonde.',
      verification_frequency: 'Chaque semaine',
      record_keeping_procedure: 'Conserver les relevés et décisions de lot pendant la durée définie.',
      ...overrides,
    });
  if (res.status !== 201) return res;
  return request(app)
    .post(`/api/haccp/ccps/${res.body.id}/approve`)
    .set('Authorization', `Bearer ${token}`)
    .send({
      validation_source: 'Étude de validation thermique et protocole interne approuvé.',
      validation_evidence: 'Rapport de validation VL-2026-04, essais documentés sur trois lots représentatifs.',
    });
}

async function completePlan(token, planId, extra = {}) {
  return request(app)
    .patch(`/api/haccp/plans/${planId}`)
    .set('Authorization', `Bearer ${token}`)
    .send({ ...completeDossier, ...extra });
}

describe('POST /api/haccp/plans — création réservée à admin/manager', () => {
  it('403 pour un member, 201 pour un manager', async () => {
    tenant = await createTenant({ extraUsers: [{ role: 'member' }, { role: 'manager' }] });
    const [member, manager] = tenant.users;

    const memberAttempt = await makePlan(member.token);
    expect(memberAttempt.status).toBe(403);

    const managerAttempt = await makePlan(manager.token);
    expect(managerAttempt.status).toBe(201);
    expect(managerAttempt.body.status).toBe('draft');
  });
});

describe('GET /api/haccp/plans — visible à tous les rôles', () => {
  it('un member voit un plan créé par un admin', async () => {
    tenant = await createTenant({ extraUsers: [{ role: 'member' }] });
    const member = tenant.users[0];
    const plan = await makePlan(tenant.admin.token);

    const res = await request(app).get('/api/haccp/plans').set('Authorization', `Bearer ${member.token}`);
    expect(res.status).toBe(200);
    expect(res.body.some((p) => p.id === plan.body.id)).toBe(true);
  });
});

describe('Chaîne complète plan -> étape -> danger -> CCP -> surveillance', () => {
  it("assemble correctement l'arborescence dans GET /plans/:id", async () => {
    tenant = await createTenant();
    const plan = await makePlan(tenant.admin.token);
    const step = await makeStep(tenant.admin.token, plan.body.id);
    expect(step.status).toBe(201);
    expect(step.body.step_number).toBe(1);

    const hazard = await makeHazard(tenant.admin.token, step.body.id);
    expect(hazard.status).toBe(201);
    expect(hazard.body.risk_score).toBe(10);
    expect(hazard.body.is_significant).toBe(false);

    const detail = await request(app).get(`/api/haccp/plans/${plan.body.id}`).set('Authorization', `Bearer ${tenant.admin.token}`);
    expect(detail.status).toBe(200);
    expect(detail.body.steps).toHaveLength(1);
    expect(detail.body.steps[0].hazards).toHaveLength(1);
    expect(detail.body.steps[0].hazards[0].id).toBe(hazard.body.id);
    expect(detail.body.steps[0].hazards[0].ccp).toBeNull();
  });

  it("refuse la création d'un CCP sur un danger non marqué significatif", async () => {
    tenant = await createTenant();
    const plan = await makePlan(tenant.admin.token);
    const step = await makeStep(tenant.admin.token, plan.body.id);
    const hazard = await makeHazard(tenant.admin.token, step.body.id);

    const ccpAttempt = await request(app)
      .post(`/api/haccp/hazards/${hazard.body.id}/ccps`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ critical_limits: '≥ 85°C', monitoring_procedure: 'Mesure à la sonde' });
    expect(ccpAttempt.status).toBe(400);
  });

  it("accepte la création d'un CCP une fois le danger marqué significatif, et l'assemble dans GET /plans/:id", async () => {
    tenant = await createTenant();
    const plan = await makePlan(tenant.admin.token);
    const step = await makeStep(tenant.admin.token, plan.body.id);
    const hazard = await makeHazard(tenant.admin.token, step.body.id);

    await request(app)
      .patch(`/api/haccp/hazards/${hazard.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ is_significant: true, justification: 'Pathogène critique en cas de sous-pasteurisation.' })
      .expect(200);

    const ccp = await makeCcp(tenant.admin.token, hazard.body.id);
    expect(ccp.status).toBe(200);
    expect(ccp.body.status).toBe('approved');

    const detail = await request(app).get(`/api/haccp/plans/${plan.body.id}`).set('Authorization', `Bearer ${tenant.admin.token}`);
    expect(detail.body.steps[0].hazards[0].ccp.id).toBe(ccp.body.id);
  });

  it('un member peut saisir un relevé de surveillance, mais pas le supprimer', async () => {
    tenant = await createTenant({ extraUsers: [{ role: 'member' }] });
    const member = tenant.users[0];
    const plan = await makePlan(tenant.admin.token);
    const step = await makeStep(tenant.admin.token, plan.body.id);
    const hazard = await makeHazard(tenant.admin.token, step.body.id);
    await request(app)
      .patch(`/api/haccp/hazards/${hazard.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ is_significant: true })
      .expect(200);
    const ccp = await makeCcp(tenant.admin.token, hazard.body.id);

    const log = await request(app)
      .post(`/api/haccp/ccps/${ccp.body.id}/monitoring-logs`)
      .set('Authorization', `Bearer ${member.token}`)
      .send({ recorded_value: '92°C', within_limits: true });
    expect(log.status).toBe(201);
    expect(log.body.recorded_by_user.id).toBe(member.id);

    const deleteAttempt = await request(app)
      .delete(`/api/haccp/monitoring-logs/${log.body.id}`)
      .set('Authorization', `Bearer ${member.token}`);
    expect(deleteAttempt.status).toBe(403);

    const list = await request(app)
      .get(`/api/haccp/ccps/${ccp.body.id}/monitoring-logs`)
      .set('Authorization', `Bearer ${member.token}`);
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);
  });

  it("crée une CAPA à partir d'une dérive de surveillance, liée dans les deux sens", async () => {
    tenant = await createTenant();
    const plan = await makePlan(tenant.admin.token);
    const step = await makeStep(tenant.admin.token, plan.body.id);
    const hazard = await makeHazard(tenant.admin.token, step.body.id);
    await request(app)
      .patch(`/api/haccp/hazards/${hazard.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ is_significant: true })
      .expect(200);
    const ccp = await makeCcp(tenant.admin.token, hazard.body.id);

    const log = await request(app)
      .post(`/api/haccp/ccps/${ccp.body.id}/monitoring-logs`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ recorded_value: '78°C', within_limits: false, corrective_action_taken: 'Ligne stoppée, lot mis en quarantaine.', ...driftDetails });

    const capa = await request(app)
      .post(`/api/haccp/monitoring-logs/${log.body.id}/create-capa`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ title: 'Investiguer la sous-pasteurisation du 78°C' });
    expect(capa.status).toBe(201);
    expect(capa.body.haccp_monitoring_log_id).toBe(log.body.id);
    expect(capa.body.origin).toContain('Dérive de surveillance HACCP');

    const { data: logAfter } = await admin.from('haccp_monitoring_logs').select('linked_capa_id').eq('id', log.body.id).single();
    expect(logAfter.linked_capa_id).toBe(capa.body.id);
  });
});

describe('POST /api/haccp/ccps/:ccpId/monitoring-logs — action corrective exigée sur une dérive', () => {
  it('refuse une dérive (within_limits: false) sans action corrective, l’accepte avec', async () => {
    tenant = await createTenant();
    const plan = await makePlan(tenant.admin.token);
    const step = await makeStep(tenant.admin.token, plan.body.id);
    const hazard = await makeHazard(tenant.admin.token, step.body.id);
    await request(app)
      .patch(`/api/haccp/hazards/${hazard.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ is_significant: true })
      .expect(200);
    const ccp = await makeCcp(tenant.admin.token, hazard.body.id);

    const withoutAction = await request(app)
      .post(`/api/haccp/ccps/${ccp.body.id}/monitoring-logs`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ recorded_value: '78°C', within_limits: false });
    expect(withoutAction.status).toBe(400);

    const withAction = await request(app)
      .post(`/api/haccp/ccps/${ccp.body.id}/monitoring-logs`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ recorded_value: '78°C', within_limits: false, corrective_action_taken: 'Ligne stoppée, lot mis en quarantaine.', ...driftDetails });
    expect(withAction.status).toBe(201);
  });

  it('un relevé conforme (within_limits: true) n’exige jamais d’action corrective', async () => {
    tenant = await createTenant();
    const plan = await makePlan(tenant.admin.token);
    const step = await makeStep(tenant.admin.token, plan.body.id);
    const hazard = await makeHazard(tenant.admin.token, step.body.id);
    await request(app)
      .patch(`/api/haccp/hazards/${hazard.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ is_significant: true })
      .expect(200);
    const ccp = await makeCcp(tenant.admin.token, hazard.body.id);

    const res = await request(app)
      .post(`/api/haccp/ccps/${ccp.body.id}/monitoring-logs`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ recorded_value: '92°C', within_limits: true });
    expect(res.status).toBe(201);
  });
});

describe('PATCH /api/haccp/plans/:id — activation exige une analyse documentée', () => {
  it('refuse "active" pour un plan sans aucun CCP', async () => {
    tenant = await createTenant();
    const plan = await makePlan(tenant.admin.token);

    const res = await request(app)
      .patch(`/api/haccp/plans/${plan.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ status: 'active' });
    expect(res.status).toBe(400);
  });

  it('refuse "active" tant qu’un danger n’a pas de décision de maîtrise', async () => {
    tenant = await createTenant();
    const plan = await makePlan(tenant.admin.token);
    await completePlan(tenant.admin.token, plan.body.id);
    const step = await makeStep(tenant.admin.token, plan.body.id);
    const hazard = await makeHazard(tenant.admin.token, step.body.id);
    await request(app)
      .patch(`/api/haccp/hazards/${hazard.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ is_significant: true })
      .expect(200);
    // Toujours pas de CCP rattaché à ce danger significatif.

    const res = await request(app)
      .patch(`/api/haccp/plans/${plan.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ status: 'active' });
    expect(res.status).toBe(400);
  });

  it('autorise "active" une fois le CCP approuvé, après la décision de maîtrise', async () => {
    tenant = await createTenant();
    const plan = await makePlan(tenant.admin.token);
    await completePlan(tenant.admin.token, plan.body.id);
    const step = await makeStep(tenant.admin.token, plan.body.id);
    const hazard = await makeHazard(tenant.admin.token, step.body.id);
    await request(app)
      .patch(`/api/haccp/hazards/${hazard.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ is_significant: true })
      .expect(200);
    await makeCcp(tenant.admin.token, hazard.body.id);

    const res = await request(app)
      .patch(`/api/haccp/plans/${plan.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ status: 'active' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('active');
  });

  it('un danger non significatif n’a pas besoin de CCP pour activer le plan', async () => {
    tenant = await createTenant();
    const plan = await makePlan(tenant.admin.token, {
      ...completeDossier,
      no_ccp_justification: 'Les programmes prérequis maîtrisent les dangers sans limite critique à cette étape.',
    });
    const step = await makeStep(tenant.admin.token, plan.body.id);
    const significant = await makeHazard(tenant.admin.token, step.body.id, { description: 'Danger significatif' });
    await request(app)
      .patch(`/api/haccp/hazards/${significant.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ is_significant: true })
      .expect(200);
    await makeCcp(tenant.admin.token, significant.body.id);
    // Le caractère significatif du risque reste séparé de la décision de maîtrise.
    const minor = await makeHazard(tenant.admin.token, step.body.id, { description: 'Danger mineur', likelihood: 1, severity: 1 });
    await request(app)
      .patch(`/api/haccp/hazards/${minor.body.id}`)
      .set('Authorization', 'Bearer ' + tenant.admin.token)
      .send({ control_type: 'prp', decision_justification: 'Les bonnes pratiques d’hygiène préviennent ce danger mineur.' })
      .expect(200);

    const res = await request(app)
      .patch(`/api/haccp/plans/${plan.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ status: 'active' });
    expect(res.status).toBe(200);
  });
});

describe('plans HACCP archivés — lecture seule', () => {
  it('refuse les modifications du plan, des étapes et des relevés', async () => {
    tenant = await createTenant();
    const plan = await makePlan(tenant.admin.token);
    const step = await makeStep(tenant.admin.token, plan.body.id);
    const hazard = await makeHazard(tenant.admin.token, step.body.id);
    await request(app)
      .patch(`/api/haccp/hazards/${hazard.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ is_significant: true })
      .expect(200);
    const ccp = await makeCcp(tenant.admin.token, hazard.body.id);

    await request(app)
      .patch(`/api/haccp/plans/${plan.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ status: 'archived' })
      .expect(200);

    await request(app)
      .patch(`/api/haccp/plans/${plan.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ title: 'Modification interdite' })
      .expect(409);
    await request(app)
      .post(`/api/haccp/plans/${plan.body.id}/steps`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ name: 'Nouvelle étape' })
      .expect(409);
    await request(app)
      .post(`/api/haccp/ccps/${ccp.body.id}/monitoring-logs`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ recorded_value: '92°C', within_limits: true })
      .expect(409);

    await request(app)
      .get(`/api/haccp/plans/${plan.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .expect(200);
  });
});

describe('DELETE /api/haccp/plans/:id — cascade sur étapes/dangers/CCP/surveillance', () => {
  it('supprime tout le sous-arbre, la CAPA liée survit avec haccp_monitoring_log_id à null', async () => {
    tenant = await createTenant();
    const plan = await makePlan(tenant.admin.token);
    const step = await makeStep(tenant.admin.token, plan.body.id);
    const hazard = await makeHazard(tenant.admin.token, step.body.id);
    await request(app)
      .patch(`/api/haccp/hazards/${hazard.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ is_significant: true })
      .expect(200);
    const ccp = await makeCcp(tenant.admin.token, hazard.body.id);
    const log = await request(app)
      .post(`/api/haccp/ccps/${ccp.body.id}/monitoring-logs`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ recorded_value: '78°C', within_limits: false, corrective_action_taken: 'Ligne stoppée, lot mis en quarantaine.', ...driftDetails });
    const capa = await request(app)
      .post(`/api/haccp/monitoring-logs/${log.body.id}/create-capa`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ title: 'Investiguer' });

    const del = await request(app).delete(`/api/haccp/plans/${plan.body.id}`).set('Authorization', `Bearer ${tenant.admin.token}`);
    expect(del.status).toBe(204);

    const { data: stepAfter } = await admin.from('haccp_process_steps').select('id').eq('id', step.body.id).maybeSingle();
    expect(stepAfter).toBeNull();
    const { data: hazardAfter } = await admin.from('haccp_hazards').select('id').eq('id', hazard.body.id).maybeSingle();
    expect(hazardAfter).toBeNull();
    const { data: ccpAfter } = await admin.from('haccp_ccps').select('id').eq('id', ccp.body.id).maybeSingle();
    expect(ccpAfter).toBeNull();
    const { data: logAfter } = await admin.from('haccp_monitoring_logs').select('id').eq('id', log.body.id).maybeSingle();
    expect(logAfter).toBeNull();

    const capaAfter = await request(app).get(`/api/capas/${capa.body.id}`).set('Authorization', `Bearer ${tenant.admin.token}`);
    expect(capaAfter.status).toBe(200);
    expect(capaAfter.body.haccp_monitoring_log_id).toBeNull();
  });
});

describe('DELETE /api/haccp/plans/bulk — suppression en masse', () => {
  it('403 pour un member, supprime plusieurs plans pour un admin', async () => {
    tenant = await createTenant({ extraUsers: [{ role: 'member' }] });
    const member = tenant.users[0];
    const planA = await makePlan(tenant.admin.token, { title: 'Plan A' });
    const planB = await makePlan(tenant.admin.token, { title: 'Plan B' });

    const memberAttempt = await request(app)
      .delete('/api/haccp/plans/bulk')
      .set('Authorization', `Bearer ${member.token}`)
      .send({ ids: [planA.body.id, planB.body.id] });
    expect(memberAttempt.status).toBe(403);

    const res = await request(app)
      .delete('/api/haccp/plans/bulk')
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ ids: [planA.body.id, planB.body.id] });
    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(2);
  });
});

// POST /api/haccp/steps/:stepId/hazard-suggestion appelle Groq en direct : comme pour
// POST /api/ai/capa-suggestion, aucun test automatisé ne couvre le chemin qui appelle
// réellement l'IA (vérifié manuellement). On couvre ici uniquement permission et 404.
describe('POST /api/haccp/steps/:stepId/hazard-suggestion — permissions et validation', () => {
  it('403 pour un member, 404 pour une étape inexistante côté admin', async () => {
    tenant = await createTenant({ extraUsers: [{ role: 'member' }] });
    const member = tenant.users[0];
    const plan = await makePlan(tenant.admin.token);
    const step = await makeStep(tenant.admin.token, plan.body.id);

    const memberAttempt = await request(app)
      .post(`/api/haccp/steps/${step.body.id}/hazard-suggestion`)
      .set('Authorization', `Bearer ${member.token}`);
    expect(memberAttempt.status).toBe(403);

    const notFound = await request(app)
      .post('/api/haccp/steps/00000000-0000-0000-0000-000000000000/hazard-suggestion')
      .set('Authorization', `Bearer ${tenant.admin.token}`);
    expect(notFound.status).toBe(404);
  });
});

describe('Export PDF — GET /api/haccp/plans/:id/pdf et POST /api/haccp/plans/pdf', () => {
  it("GET /plans/:id/pdf renvoie un PDF pour un plan avec dangers/CCP/surveillance, 404 pour un plan inexistant", async () => {
    tenant = await createTenant();
    const plan = await makePlan(tenant.admin.token);
    const step = await makeStep(tenant.admin.token, plan.body.id);
    const hazard = await makeHazard(tenant.admin.token, step.body.id);
    await request(app)
      .patch(`/api/haccp/hazards/${hazard.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ is_significant: true })
      .expect(200);
    const ccp = await makeCcp(tenant.admin.token, hazard.body.id);
    await request(app)
      .post(`/api/haccp/ccps/${ccp.body.id}/monitoring-logs`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ recorded_value: '92°C', within_limits: true });

    const res = await request(app).get(`/api/haccp/plans/${plan.body.id}/pdf`).set('Authorization', `Bearer ${tenant.admin.token}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.body.length).toBeGreaterThan(1000);

    const notFound = await request(app)
      .get('/api/haccp/plans/00000000-0000-0000-0000-000000000000/pdf')
      .set('Authorization', `Bearer ${tenant.admin.token}`);
    expect(notFound.status).toBe(404);
  });

  // Bug réel corrigé : un champ contenant une liste à puces/apostrophes typographiques/symboles
  // ≥ ≤ (copiés-collés depuis un traitement de texte) ressortait en mojibake avec la police
  // Helvetica par défaut de pdfkit (encodage WinAnsi) — voir haccpAuditPdf.js, qui embarque
  // désormais DejaVu Sans. Ce test ne peut pas vérifier le rendu visuel, seulement qu'aucun de
  // ces caractères ne fait planter la génération.
  it('génère un PDF valide avec des caractères hors de la plage WinAnsi (puces, guillemets, ≥/≤)', async () => {
    tenant = await createTenant();
    const plan = await makePlan(tenant.admin.token, {
      scope: '• Réception\n• Fabrication\n• Emballage — livraison aux clients finaux',
    });
    const step = await makeStep(tenant.admin.token, plan.body.id, { description: 'Contrôle « qualité » de l’étape' });
    const hazard = await makeHazard(tenant.admin.token, step.body.id);
    await request(app)
      .patch(`/api/haccp/hazards/${hazard.body.id}`)
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ is_significant: true })
      .expect(200);
    await makeCcp(tenant.admin.token, hazard.body.id, { critical_limits: '≥ 85°C, ≤ 4°C' });

    const res = await request(app).get(`/api/haccp/plans/${plan.body.id}/pdf`).set('Authorization', `Bearer ${tenant.admin.token}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.body.slice(0, 5).toString()).toBe('%PDF-');
  });

  it('POST /plans/pdf sans ids exporte tous les plans visibles ; avec ids, seulement ceux-là', async () => {
    tenant = await createTenant();
    const planA = await makePlan(tenant.admin.token, { title: 'Plan A' });
    await makePlan(tenant.admin.token, { title: 'Plan B' });

    const all = await request(app).post('/api/haccp/plans/pdf').set('Authorization', `Bearer ${tenant.admin.token}`).send({});
    expect(all.status).toBe(200);
    expect(all.headers['content-type']).toBe('application/pdf');

    const scoped = await request(app)
      .post('/api/haccp/plans/pdf')
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ ids: [planA.body.id] });
    expect(scoped.status).toBe(200);
    // Le contenu texte n'est pas trivialement inspectable dans un buffer PDF compressé ; on se
    // contente ici de vérifier que la restriction ne fait pas échouer la requête et produit un
    // document plus léger qu'avec les deux plans (signal indirect que moins de contenu a été
    // généré).
    expect(scoped.body.length).toBeLessThan(all.body.length);

    const empty = await request(app)
      .post('/api/haccp/plans/pdf')
      .set('Authorization', `Bearer ${tenant.admin.token}`)
      .send({ ids: ['00000000-0000-0000-0000-000000000000'] });
    expect(empty.status).toBe(404);
  });
});
