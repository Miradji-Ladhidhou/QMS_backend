import { Router } from 'express';
import { body, validationResult } from 'express-validator';
import { supabase } from '../services/supabase.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { requireMenuVisible } from '../middleware/menuVisibility.js';
import { notifyCapaAssigned } from '../services/capaNotifications.js';
import { hasGenericCategoryPermission, filterViewableByCategory, requireValidCategoryId } from '../middleware/genericCategoryPermissions.js';
import { fetchAuditorQualifications, describeQualificationForDocument } from '../services/auditorQualification.js';
import { fetchTenantLogoBuffer } from '../services/tenantLogo.js';
import { buildAuditPdf } from '../services/auditPdf.js';
import { buildAuditWord } from '../services/auditWord.js';
import { buildAuditXlsx } from '../services/auditXlsx.js';
import { loadEvidenceForRequest } from '../services/qmsEvidence.js';
import { evidenceExportSelection } from '../middleware/evidenceExportSelection.js';

const router = Router();

const AUDIT_TYPES = ['process', 'product', 'system'];
const AUDIT_STATUSES = ['planned', 'in_progress', 'completed', 'closed'];
const FINDING_TYPES = ['major_nc', 'minor_nc', 'observation', 'strength'];
// Même niveaux que capas.js (CAPA_LEVELS) — dupliqués ici plutôt qu'importés, comme
// qqoqccp.js le fait déjà pour la même raison (fichiers indépendants, pas de couplage utile).
const CAPA_LEVELS = ['low', 'medium', 'high', 'critical'];

router.use(requireAuth);
router.use(requireMenuVisible('audits'));

const AUDIT_SELECT =
  '*, lead:users!audits_lead_auditor_fkey(id, full_name), service:services(id, name), category:categories(id, name, color, is_restricted, owner_user_id)';

// GET /api/audits — liste tenant-wide, tous les rôles (transparence : un audit concerne le
// SMQ dans son ensemble, contrairement aux CAPA qui peuvent rester personnelles). Filtrable
// par statut et par service audité. Une catégorie explicitement restreinte (Paramètres >
// Catégories) peut limiter l'accès — opt-in, sans effet tant qu'aucune catégorie n'est créée.
router.get('/', async (req, res) => {
  let query = supabase.from('audits').select(AUDIT_SELECT).eq('tenant_id', req.tenantId).order('planned_date', { ascending: false });

  if (req.query.status) {
    query = query.eq('status', req.query.status);
  }
  if (req.query.service_id) {
    query = query.eq('service_id', req.query.service_id);
  }

  const { data, error } = await query;
  if (error) {
    return res.status(500).json({ error: 'Impossible de récupérer les audits.' });
  }

  const visible = await filterViewableByCategory({ userId: req.user.id, userRole: req.userRole, items: data });
  res.json(visible);
});

// GET /api/audits/auditor-qualifications — qualification des auditeurs internes : les formations
// « qualifiantes » (Formations > cocher « qualifie les auditeurs internes ») et, pour chaque personne
// ayant suivi l'une d'elles, son statut (qualified / expired / failed ; absente = none). Sert de
// repère aux listes d'auditeurs et à la fiche d'audit — un indicateur, jamais un blocage.
// Placée avant GET /:id pour ne pas être capturée comme un id.
router.get('/auditor-qualifications', async (req, res) => {
  const { trainings, byUser } = await fetchAuditorQualifications({ tenantId: req.tenantId, userId: req.user.id, userRole: req.userRole });
  res.json({ trainings, by_user: byUser });
});

// Données d'un audit pour ses exports (PDF, Word, Excel) : l'audit, ses constats, sa check-list,
// le nom/logo de l'entreprise et la qualification de l'auditeur (preuve de compétence,
// ISO 9001 §9.2). Répond 404 lui-même et retourne null si l'audit est introuvable ou inaccessible.
async function loadAuditForExport(req, res) {
  const { data: audit, error } = await supabase.from('audits').select(AUDIT_SELECT).eq('tenant_id', req.tenantId).eq('id', req.params.id).single();
  if (error || !audit) {
    res.status(404).json({ error: 'Audit introuvable.' });
    return null;
  }

  const categoryAllowed = await hasGenericCategoryPermission({
    tenantId: req.tenantId,
    userId: req.user.id,
    userRole: req.userRole,
    categoryId: audit.category_id,
    permission: 'view',
  });
  if (!categoryAllowed) {
    res.status(404).json({ error: 'Audit introuvable.' });
    return null;
  }

  const [{ data: findings }, { data: checklistItems }, { data: tenant }, qualifications] = await Promise.all([
    supabase
      .from('audit_findings')
      .select('*, linked_capa:capas!audit_findings_linked_capa_id_fkey(id, number, title, status)')
      .eq('tenant_id', req.tenantId)
      .eq('audit_id', audit.id)
      .order('created_at', { ascending: true }),
    supabase
      .from('audit_checklist_items')
      .select('id, position, question, answer, observation, answered_at, source, answerer:users!audit_checklist_items_answered_by_fkey(id, full_name)')
      .eq('tenant_id', req.tenantId)
      .eq('audit_id', audit.id)
      .order('position', { ascending: true }),
    supabase.from('tenants').select('name, logo_url').eq('id', req.tenantId).single(),
    fetchAuditorQualifications({ tenantId: req.tenantId, userId: req.user.id, userRole: req.userRole }),
  ]);

  return {
    tenantName: tenant?.name,
    tenantLogo: await fetchTenantLogoBuffer(tenant?.logo_url),
    audit,
    findings: findings || [],
    checklistItems: checklistItems || [],
    qualificationText: audit.lead_auditor ? describeQualificationForDocument(qualifications.byUser[audit.lead_auditor], qualifications.trainings) : null,
  };
}

// GET /api/audits/:id/pdf — fiche imprimable : faits, qualification de l'auditeur, périmètre, conclusion,
// constats, check-list (réponses et taux de conformité).
router.get('/:id/pdf', evidenceExportSelection, async (req, res) => {
  const data = await loadAuditForExport(req, res);
  if (!data) return;
  try {
    data.evidence = await loadEvidenceForRequest(req, 'audits', data.audit.id);
  } catch (error) {
    return res.status(error.driveConnectionError ? 409 : 502).json({ error: error.message || 'Impossible de charger les photos depuis Google Drive.' });
  }
  const pdfBuffer = await buildAuditPdf(data);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'inline; filename="audit.pdf"');
  res.send(pdfBuffer);
});

// GET /api/audits/:id/word — même contenu que la fiche PDF, en document Word modifiable.
router.get('/:id/word', evidenceExportSelection, async (req, res) => {
  const data = await loadAuditForExport(req, res);
  if (!data) return;
  try {
    data.evidence = await loadEvidenceForRequest(req, 'audits', data.audit.id);
  } catch (error) {
    return res.status(error.driveConnectionError ? 409 : 502).json({ error: error.message || 'Impossible de charger les photos depuis Google Drive.' });
  }
  const { data: me } = await supabase.from('users').select('full_name').eq('id', req.user.id).single();
  const buffer = await buildAuditWord({ ...data, generatedBy: me?.full_name });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  res.setHeader('Content-Disposition', 'attachment; filename="audit.docx"');
  res.send(buffer);
});

// GET /api/audits/:id/xlsx — classeur : onglets Audit, Constats, Check-list (une ligne par question).
router.get('/:id/xlsx', async (req, res) => {
  const data = await loadAuditForExport(req, res);
  if (!data) return;
  const buffer = await buildAuditXlsx(data);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="audit.xlsx"');
  res.send(Buffer.from(buffer));
});

// GET /api/audits/:id/haccp-plans — plans HACCP visibles associés à cet audit.
router.get('/:id/haccp-plans', async (req, res) => {
  const { data: audit, error: auditError } = await supabase
    .from('audits')
    .select('id, category_id')
    .eq('tenant_id', req.tenantId)
    .eq('id', req.params.id)
    .maybeSingle();
  if (auditError || !audit) return res.status(404).json({ error: 'Audit introuvable.' });

  const auditVisible = await hasGenericCategoryPermission({
    tenantId: req.tenantId,
    userId: req.user.id,
    userRole: req.userRole,
    categoryId: audit.category_id,
    permission: 'view',
  });
  if (!auditVisible) return res.status(404).json({ error: 'Audit introuvable.' });

  const { data: links, error } = await supabase
    .from('haccp_plan_audit_links')
    .select('id, plan:haccp_plans!inner(id, title, category_id, category:categories(id, is_restricted))')
    .eq('tenant_id', req.tenantId)
    .eq('audit_id', audit.id);
  if (error) return res.status(500).json({ error: 'Impossible de récupérer les plans HACCP liés.' });

  const visible = await filterViewableByCategory({
    userId: req.user.id,
    userRole: req.userRole,
    items: (links || []).map((link) => ({
      ...link,
      category_id: link.plan.category_id,
      category: link.plan.category,
    })),
  });
  res.json(visible.map(({ id, plan }) => ({ id, plan_id: plan.id, title: plan.title, href: `/haccp/${plan.id}` })));
});

// GET /api/audits/:id — détail avec ses constats (findings), CAPA liée résolue pour chacun.
router.get('/:id', async (req, res) => {
  const { data: audit, error } = await supabase
    .from('audits')
    .select(AUDIT_SELECT)
    .eq('tenant_id', req.tenantId)
    .eq('id', req.params.id)
    .single();

  if (error || !audit) {
    return res.status(404).json({ error: 'Audit introuvable.' });
  }

  const categoryAllowed = await hasGenericCategoryPermission({
    tenantId: req.tenantId,
    userId: req.user.id,
    userRole: req.userRole,
    categoryId: audit.category_id,
    permission: 'view',
  });
  if (!categoryAllowed) {
    return res.status(404).json({ error: 'Audit introuvable.' });
  }

  const { data: findings, error: findingsError } = await supabase
    .from('audit_findings')
    .select('*, linked_capa:capas!audit_findings_linked_capa_id_fkey(id, number, title, status)')
    .eq('tenant_id', req.tenantId)
    .eq('audit_id', audit.id)
    .order('created_at', { ascending: true });

  if (findingsError) {
    return res.status(500).json({ error: 'Impossible de récupérer les constats de cet audit.' });
  }

  res.json({
    ...audit,
    findings,
    is_private_to_me: audit.category?.owner_user_id === req.user.id,
  });
});

const AUDIT_VALIDATORS = [
  body('title').trim().notEmpty().withMessage('Le titre est requis.'),
  body('audit_type').optional({ values: 'falsy' }).isIn(AUDIT_TYPES).withMessage('Type d\'audit invalide.'),
  body('scope').optional({ values: 'falsy' }).trim(),
  body('criteria').optional({ values: 'falsy' }).trim(),
  body('method').optional({ values: 'falsy' }).trim(),
  body('service_id').optional({ values: 'falsy' }).isUUID().withMessage('Service invalide.'),
  body('lead_auditor').optional({ values: 'falsy' }).isUUID().withMessage('Auditeur invalide.'),
  body('planned_date').isISO8601().withMessage('Date planifiée invalide.'),
  body('category_id').optional({ values: 'falsy' }).isUUID().withMessage('Catégorie invalide.'),
];

// POST /api/audits — planification (admin/manager uniquement : contrairement à CAPA/QQOQCCP,
// un member n'ouvre pas d'audit de sa propre initiative, c'est une décision de pilotage SMQ).
router.post('/', requireRole('admin', 'manager'), AUDIT_VALIDATORS, requireValidCategoryId('audit'), async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ error: 'Données invalides.', details: errors.array() });
  }

  const {
    title,
    audit_type: auditType,
    scope,
    criteria,
    method,
    service_id: serviceId,
    lead_auditor: leadAuditor,
    planned_date: plannedDate,
    category_id: categoryId,
  } = req.body;

  const { data, error } = await supabase
    .from('audits')
    .insert({
      tenant_id: req.tenantId,
      title,
      audit_type: auditType || undefined,
      scope: scope || null,
      criteria: criteria || null,
      method: method || null,
      service_id: serviceId || null,
      lead_auditor: leadAuditor || null,
      planned_date: plannedDate,
      category_id: categoryId || null,
      created_by: req.user.id,
    })
    .select(AUDIT_SELECT)
    .single();

  if (error) {
    return res.status(500).json({ error: "Erreur lors de la création de l'audit." });
  }

  res.status(201).json(data);
});

// PATCH /api/audits/bulk-category — déplace plusieurs audits d'un coup vers une catégorie.
// Placée avant PATCH /:id pour ne pas être capturée comme un id.
router.patch(
  '/bulk-category',
  requireRole('admin', 'manager'),
  [
    body('ids').isArray({ min: 1 }).withMessage('Sélectionnez au moins un audit.'),
    body('ids.*').isUUID().withMessage('Identifiant invalide.'),
    body('category_id').optional({ nullable: true, values: 'falsy' }).isUUID().withMessage('Catégorie invalide.'),
  ],
  requireValidCategoryId('audit'),
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'Données invalides.', details: errors.array() });
    }

    const { data, error } = await supabase
      .from('audits')
      .update({ category_id: req.body.category_id || null })
      .eq('tenant_id', req.tenantId)
      .in('id', req.body.ids)
      .select('id');

    if (error) {
      return res.status(500).json({ error: 'Erreur lors du déplacement.' });
    }

    res.json({ updated: data.length });
  }
);

// PATCH /api/audits/:id — admin/manager uniquement, même périmètre que la création.
router.patch(
  '/:id',
  requireRole('admin', 'manager'),
  [
    body('title').optional().trim().notEmpty().withMessage('Le titre ne peut pas être vide.'),
    body('audit_type').optional({ values: 'falsy' }).isIn(AUDIT_TYPES).withMessage('Type d\'audit invalide.'),
    body('scope').optional({ values: 'falsy' }).trim(),
    body('criteria').optional({ values: 'falsy' }).trim(),
    body('method').optional({ values: 'falsy' }).trim(),
    body('service_id').optional({ nullable: true, values: 'falsy' }).isUUID().withMessage('Service invalide.'),
    body('lead_auditor').optional({ nullable: true, values: 'falsy' }).isUUID().withMessage('Auditeur invalide.'),
    body('planned_date').optional().isISO8601().withMessage('Date planifiée invalide.'),
    body('completed_date').optional({ nullable: true, values: 'falsy' }).isISO8601().withMessage('Date de clôture invalide.'),
    body('status').optional().isIn(AUDIT_STATUSES).withMessage('Statut invalide.'),
    body('conclusion').optional({ values: 'falsy' }).trim(),
    body('category_id').optional({ nullable: true, values: 'falsy' }).isUUID().withMessage('Catégorie invalide.'),
  ],
  requireValidCategoryId('audit'),
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'Données invalides.', details: errors.array() });
    }

    const update = {};
    for (const field of ['title', 'audit_type', 'scope', 'criteria', 'method', 'planned_date', 'completed_date', 'status', 'conclusion']) {
      if (field in req.body) update[field] = req.body[field] || null;
    }
    if ('service_id' in req.body) update.service_id = req.body.service_id || null;
    if ('lead_auditor' in req.body) update.lead_auditor = req.body.lead_auditor || null;
    if ('category_id' in req.body) update.category_id = req.body.category_id || null;

    if (Object.keys(update).length === 0) {
      return res.status(400).json({ error: 'Aucun champ à mettre à jour.' });
    }

    // Marquer un audit "terminé" ou "clôturé" est une preuve documentée (ISO 9001 §9.2.2 f) :
    // ça n'a de sens que si on sait ce que l'audit a donné. On relit l'existant pour couvrir
    // le cas où conclusion/completed_date ne sont pas dans CETTE requête (même idiome que
    // routes/capas.js PATCH /:id pour effectiveness_verified).
    if (update.status === 'completed' || update.status === 'closed') {
      const { data: current, error: fetchError } = await supabase
        .from('audits')
        .select('conclusion, completed_date')
        .eq('tenant_id', req.tenantId)
        .eq('id', req.params.id)
        .single();

      if (fetchError || !current) {
        return res.status(404).json({ error: 'Audit introuvable.' });
      }

      const conclusion = 'conclusion' in update ? update.conclusion : current.conclusion;
      if (!conclusion) {
        return res
          .status(400)
          .json({ error: "Renseignez la conclusion de l'audit avant de le marquer terminé ou clôturé." });
      }

      const completedDate = update.completed_date !== undefined ? update.completed_date : current.completed_date;
      if (!completedDate) {
        update.completed_date = new Date().toISOString().slice(0, 10);
      }
    }

    // Clôturer sans CAPA sur une non-conformité majeure viderait le statut de son sens :
    // "clôturé" doit garantir que les non-conformités majeures ont au moins été prises en
    // charge (ISO 9001 §10.2.1), pas seulement constatées.
    if (update.status === 'closed') {
      const { data: openMajors, error: findingsError } = await supabase
        .from('audit_findings')
        .select('id')
        .eq('tenant_id', req.tenantId)
        .eq('audit_id', req.params.id)
        .eq('type', 'major_nc')
        .is('linked_capa_id', null);

      if (findingsError) {
        return res.status(500).json({ error: 'Impossible de vérifier les constats de cet audit.' });
      }
      if (openMajors.length > 0) {
        return res
          .status(400)
          .json({ error: "Une non-conformité majeure sans CAPA associée empêche la clôture de cet audit." });
      }
    }

    const { data, error } = await supabase
      .from('audits')
      .update(update)
      .eq('tenant_id', req.tenantId)
      .eq('id', req.params.id)
      .select(AUDIT_SELECT)
      .single();

    if (error || !data) {
      return res.status(404).json({ error: 'Audit introuvable.' });
    }

    res.json(data);
  }
);

// DELETE /api/audits/:id — admin/manager uniquement. Cascade sur audit_findings (voir
// schema.sql, audit_findings.audit_id on delete cascade) ; les CAPA déjà créées à partir de
// constats survivent (audit_finding_id passe à null, on delete set null).
// DELETE /api/audits/bulk — suppression en masse. Placée avant DELETE /:id pour ne pas être
// capturée comme un id, même convention que /bulk-category.
router.delete(
  '/bulk',
  requireRole('admin', 'manager'),
  [
    body('ids').isArray({ min: 1 }).withMessage('Sélectionnez au moins un audit.'),
    body('ids.*').isUUID().withMessage('Identifiant invalide.'),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'Données invalides.', details: errors.array() });
    }

    const { error, count } = await supabase
      .from('audits')
      .delete({ count: 'exact' })
      .eq('tenant_id', req.tenantId)
      .in('id', req.body.ids);

    if (error) {
      return res.status(500).json({ error: 'Erreur lors de la suppression.' });
    }

    res.json({ deleted: count });
  }
);

router.delete('/:id', requireRole('admin', 'manager'), async (req, res) => {
  const { error, count } = await supabase
    .from('audits')
    .delete({ count: 'exact' })
    .eq('tenant_id', req.tenantId)
    .eq('id', req.params.id);

  if (error) {
    return res.status(500).json({ error: "Erreur lors de la suppression de l'audit." });
  }
  if (!count) {
    return res.status(404).json({ error: 'Audit introuvable.' });
  }

  res.status(204).end();
});

async function resolveAudit(req, res) {
  const { data: audit, error } = await supabase
    .from('audits')
    .select('id')
    .eq('tenant_id', req.tenantId)
    .eq('id', req.params.auditId)
    .single();

  if (error || !audit) {
    res.status(404).json({ error: 'Audit introuvable.' });
    return null;
  }
  return audit;
}

// POST /api/audits/:auditId/findings — ajoute un constat (admin/manager uniquement).
router.post(
  '/:auditId/findings',
  requireRole('admin', 'manager'),
  [
    body('type').isIn(FINDING_TYPES).withMessage('Type de constat invalide.'),
    body('description').trim().notEmpty().withMessage('La description est requise.'),
  ],
  async (req, res) => {
    const audit = await resolveAudit(req, res);
    if (!audit) return;

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'Données invalides.', details: errors.array() });
    }

    const { data, error } = await supabase
      .from('audit_findings')
      .insert({
        tenant_id: req.tenantId,
        audit_id: audit.id,
        type: req.body.type,
        description: req.body.description,
        created_by: req.user.id,
      })
      .select('*, linked_capa:capas!audit_findings_linked_capa_id_fkey(id, number, title, status)')
      .single();

    if (error) {
      return res.status(500).json({ error: "Erreur lors de la création du constat." });
    }

    res.status(201).json(data);
  }
);

// PATCH /api/audits/:auditId/findings/:id — admin/manager uniquement.
router.patch(
  '/:auditId/findings/:id',
  requireRole('admin', 'manager'),
  [
    body('type').optional().isIn(FINDING_TYPES).withMessage('Type de constat invalide.'),
    body('description').optional().trim().notEmpty().withMessage('La description ne peut pas être vide.'),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'Données invalides.', details: errors.array() });
    }

    const update = {};
    for (const field of ['type', 'description']) {
      if (field in req.body) update[field] = req.body[field];
    }
    if (Object.keys(update).length === 0) {
      return res.status(400).json({ error: 'Aucun champ à mettre à jour.' });
    }

    const { data, error } = await supabase
      .from('audit_findings')
      .update(update)
      .eq('tenant_id', req.tenantId)
      .eq('audit_id', req.params.auditId)
      .eq('id', req.params.id)
      .select('*, linked_capa:capas!audit_findings_linked_capa_id_fkey(id, number, title, status)')
      .single();

    if (error || !data) {
      return res.status(404).json({ error: 'Constat introuvable.' });
    }

    res.json(data);
  }
);

// DELETE /api/audits/:auditId/findings/:id — admin/manager uniquement.
router.delete('/:auditId/findings/:id', requireRole('admin', 'manager'), async (req, res) => {
  const { error, count } = await supabase
    .from('audit_findings')
    .delete({ count: 'exact' })
    .eq('tenant_id', req.tenantId)
    .eq('audit_id', req.params.auditId)
    .eq('id', req.params.id);

  if (error) {
    return res.status(500).json({ error: 'Erreur lors de la suppression du constat.' });
  }
  if (!count) {
    return res.status(404).json({ error: 'Constat introuvable.' });
  }

  res.status(204).end();
});

// POST /api/audits/:auditId/findings/:id/create-capa — crée une CAPA à partir d'un constat et
// lie les deux dans les deux sens. Même mécanique que POST /qqoqccp/:id/create-capa
// (qqoqccp.js), en plus léger (pas de synthèse IA/actions suggérées côté audits).
router.post(
  '/:auditId/findings/:id/create-capa',
  requireRole('admin', 'manager'),
  [
    body('title').trim().notEmpty().withMessage('Le titre est requis.'),
    body('service_id').optional({ values: 'falsy' }).isUUID().withMessage('Service invalide.'),
    body('severity').optional({ values: 'falsy' }).isIn(CAPA_LEVELS).withMessage('Gravité invalide.'),
    body('priority').optional({ values: 'falsy' }).isIn(CAPA_LEVELS).withMessage('Priorité invalide.'),
    body('assigned_to').optional({ values: 'falsy' }).isUUID().withMessage('Utilisateur assigné invalide.'),
    body('due_date').optional({ values: 'falsy' }).isISO8601().withMessage('Échéance invalide.'),
    body('root_cause').optional({ values: 'falsy' }).trim(),
    body('corrective_action').optional({ values: 'falsy' }).trim(),
    body('preventive_action').optional({ values: 'falsy' }).trim(),
  ],
  async (req, res) => {
    const { data: finding, error: fetchError } = await supabase
      .from('audit_findings')
      .select('id, description')
      .eq('tenant_id', req.tenantId)
      .eq('audit_id', req.params.auditId)
      .eq('id', req.params.id)
      .single();

    if (fetchError || !finding) {
      return res.status(404).json({ error: 'Constat introuvable.' });
    }

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'Données invalides.', details: errors.array() });
    }

    const {
      title,
      service_id: serviceId,
      severity,
      priority,
      assigned_to: assignedTo,
      due_date: dueDate,
      root_cause: rootCause,
      corrective_action: correctiveAction,
      preventive_action: preventiveAction,
    } = req.body;

    const { data: capa, error: capaError } = await supabase
      .from('capas')
      .insert({
        tenant_id: req.tenantId,
        title,
        origin: `Audit interne — constat : ${finding.description.slice(0, 200)}`,
        service_id: serviceId || null,
        severity: severity || undefined,
        priority: priority || undefined,
        assigned_to: assignedTo || null,
        due_date: dueDate || null,
        root_cause: rootCause || null,
        corrective_action: correctiveAction || null,
        preventive_action: preventiveAction || null,
        audit_finding_id: finding.id,
        created_by: req.user.id,
      })
      .select('*, assigned:users!capas_assigned_to_fkey(id, full_name)')
      .single();

    if (capaError) {
      return res.status(500).json({ error: 'Erreur lors de la création de la CAPA.' });
    }

    if (capa.assigned_to) {
      notifyCapaAssigned(req.tenantId, capa).catch((err) =>
        console.error("Échec de la notification d'assignation CAPA :", err.message)
      );
    }

    const { error: linkError } = await supabase
      .from('audit_findings')
      .update({ linked_capa_id: capa.id })
      .eq('tenant_id', req.tenantId)
      .eq('id', finding.id);

    if (linkError) {
      console.error('Échec de la mise à jour du constat après création de la CAPA :', linkError.message);
    }

    res.status(201).json(capa);
  }
);

export default router;
