import cron from 'node-cron';
import { supabase } from '../services/supabase.js';
import { sendEmail } from '../services/email.js';
import { renderTemplate } from '../services/renderTemplate.js';
import { withJobRunTracking } from '../services/jobRunTracker.js';
import { daysUntil as supplierDaysUntil, isSupplierReminderMilestone } from '../services/supplierPolicy.js';
import { CLOSED_RISK_STATUSES, RISK_REVIEW_REMINDER_LEAD_DAYS, currentScore, daysUntil, isReminderMilestone } from '../services/riskAssessments.js';
import {
  getUserEmail,
  getUserFullName,
  getNotificationPreferences,
  markNotificationSent,
  createInAppNotification,
  sendImmediateNotification,
} from '../services/notificationHelpers.js';

const REVIEW_WINDOW_DAYS = 30;
const CAPA_WINDOW_DAYS = 7;
const TRAINING_WINDOW_DAYS = 60;
const TASK_REMINDER_LOOKAHEAD_DAYS = 30;
const APPROVAL_REMINDER_AFTER_DAYS = 3;

function addDaysIso(days) {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return date.toISOString().slice(0, 10);
}

// Le job ne tourne qu'une fois par jour : pour "weekly", on n'envoie que le lundi
// (les alertes du jour tiennent lieu d'"accumulation" de la semaine écoulée).
function isMonday() {
  return new Date().getDay() === 1;
}

async function getTenants() {
  const { data, error } = await supabase.from('tenants').select('id');
  if (error) throw new Error(`Impossible de récupérer les tenants : ${error.message}`);
  return data;
}

// Documents à réviser sous 30 jours — même fenêtre que GET /api/documents/alerts.
export async function getDocumentAlerts(tenantId) {
  const { data, error } = await supabase
    .from('documents')
    .select('id, number, title, review_date, created_by')
    .eq('tenant_id', tenantId)
    .not('review_date', 'is', null)
    .not('created_by', 'is', null)
    .lte('review_date', addDaysIso(REVIEW_WINDOW_DAYS));

  if (error) throw new Error(`Alertes documents : ${error.message}`);
  return data;
}

// CAPA en retard ou à échéance sous 7 jours, avec un responsable assigné.
export async function getCapaAlerts(tenantId) {
  const { data, error } = await supabase
    .from('capas')
    .select('id, number, title, due_date, status, assigned_to')
    .eq('tenant_id', tenantId)
    .not('due_date', 'is', null)
    .not('assigned_to', 'is', null)
    .not('status', 'eq', 'closed')
    .lte('due_date', addDaysIso(CAPA_WINDOW_DAYS));

  if (error) throw new Error(`Alertes CAPA : ${error.message}`);
  return data;
}

// Formations à renouveler sous 60 jours, à partir du dernier enregistrement par
// couple (formation, utilisateur) — même logique que GET /api/trainings/upcoming-renewals.
export async function getTrainingAlerts(tenantId) {
  const [{ data: records, error }, { data: exemptUsers, error: exemptError }] = await Promise.all([
    supabase
      .from('training_records')
      .select('training_id, user_id, completed_at, next_due_date, training:trainings(id, title)')
      .eq('tenant_id', tenantId)
      .not('next_due_date', 'is', null),
    supabase.from('users').select('id').eq('tenant_id', tenantId).eq('training_exempt', true),
  ]);

  if (error) throw new Error(`Alertes formations : ${error.message}`);
  if (exemptError) throw new Error(`Alertes formations : ${exemptError.message}`);

  const exemptUserIds = new Set((exemptUsers || []).map((user) => user.id));

  const latestByPair = new Map();
  for (const record of records) {
    if (record.user_id && exemptUserIds.has(record.user_id)) continue;
    const key = `${record.training_id}:${record.user_id}`;
    const existing = latestByPair.get(key);
    if (!existing || record.completed_at > existing.completed_at) {
      latestByPair.set(key, record);
    }
  }

  const windowEnd = addDaysIso(TRAINING_WINDOW_DAYS);
  return [...latestByPair.values()].filter((record) => record.next_due_date <= windowEnd);
}

// Tâches manuelles assignées dont l'échéance tombe sous 30 jours. Le délai configuré par
// chaque utilisateur est appliqué au moment de l'envoi, sans recharger la liste pour chaque
// préférence.
export async function getTaskAlerts(tenantId) {
  const { data, error } = await supabase
    .from('tasks')
    .select('id, title, due_date, start_time, duration_minutes, assigned_to')
    .eq('tenant_id', tenantId)
    .eq('status', 'todo')
    .not('assigned_to', 'is', null)
    .lte('due_date', addDaysIso(TASK_REMINDER_LOOKAHEAD_DAYS));

  if (error) throw new Error(`Alertes tâches : ${error.message}`);
  return data;
}

export function isTaskReminderDue(dueDate, reminderDays, today = new Date().toISOString().slice(0, 10)) {
  const dueTime = Date.parse(`${dueDate}T00:00:00Z`);
  const todayTime = Date.parse(`${today}T00:00:00Z`);
  if (!Number.isFinite(dueTime) || !Number.isFinite(todayTime)) return false;
  return dueTime - todayTime <= Number(reminderDays) * 86400000;
}

// Approbations toujours en attente plus de 3 jours après l'ouverture du workflow — se répète
// ensuite une fois par jour (via la déduplication de notification_log, comme les autres
// alertes) tant que l'approbateur n'a pas décidé, jusqu'à ce que le workflow disparaisse du lot
// (approuvé/rejeté). Deux requêtes séparées plutôt qu'un filtre sur la relation embarquée
// (document_workflows.status) : plus simple à lire, même style que getTrainingAlerts.
export async function getStaleApprovalAlerts(tenantId) {
  const cutoff = addDaysIso(-APPROVAL_REMINDER_AFTER_DAYS);
  const { data: workflows, error } = await supabase
    .from('document_workflows')
    .select('id, document:documents(id, number, title)')
    .eq('tenant_id', tenantId)
    .eq('status', 'pending')
    .lte('created_at', cutoff);

  if (error) throw new Error(`Alertes approbations en attente : ${error.message}`);
  if (!workflows || workflows.length === 0) return [];

  const { data: pendingApprovals, error: approvalsError } = await supabase
    .from('document_approvals')
    .select('id, workflow_id, approver_id')
    .in(
      'workflow_id',
      workflows.map((w) => w.id)
    )
    .eq('decision', 'pending');

  if (approvalsError) throw new Error(`Alertes approbations en attente : ${approvalsError.message}`);

  const workflowsById = new Map(workflows.map((w) => [w.id, w]));
  return pendingApprovals.map((approval) => ({ ...approval, workflow: workflowsById.get(approval.workflow_id) }));
}

// Risques non clos dont la revue tombe sur un jalon : 7 jours avant, le jour même, puis chaque semaine de
// retard. Prévenu : le responsable du risque, à défaut son créateur. Un jalon = un jour précis, jamais
// répété le lendemain (voir isReminderMilestone).
export async function getRiskReviewAlerts(tenantId) {
  const { data, error } = await supabase
    .from('risks')
    .select('id, title, review_date, owner, created_by, risk_score, residual_score')
    .eq('tenant_id', tenantId)
    .not('review_date', 'is', null)
    .not('status', 'in', `(${CLOSED_RISK_STATUSES.join(',')})`)
    .lte('review_date', addDaysIso(RISK_REVIEW_REMINDER_LEAD_DAYS));

  if (error) throw new Error(`Alertes revue des risques : ${error.message}`);

  return data
    .map((risk) => ({ ...risk, days_remaining: daysUntil(risk.review_date), user_id: risk.owner || risk.created_by }))
    .filter((risk) => risk.user_id && isReminderMilestone(risk.days_remaining));
}

function describeReviewTiming(daysRemaining) {
  if (daysRemaining > 0) return `dans ${daysRemaining} jour${daysRemaining > 1 ? 's' : ''}`;
  if (daysRemaining === 0) return "aujourd'hui";
  return `en retard de ${-daysRemaining} jour${-daysRemaining > 1 ? 's' : ''}`;
}

// Plans HACCP (non archivés) dont la revue annuelle tombe sur un jalon — mêmes jalons que la revue des risques :
// 7 jours avant, le jour même, puis chaque semaine de retard. Prévenu : celui qui a revu le plan en dernier,
// à défaut son auteur.
export async function getHaccpReviewAlerts(tenantId) {
  const { data, error } = await supabase
    .from('haccp_plans')
    .select('id, title, review_date, created_by, last_reviewed_by')
    .eq('tenant_id', tenantId)
    .not('review_date', 'is', null)
    .neq('status', 'archived')
    .lte('review_date', addDaysIso(RISK_REVIEW_REMINDER_LEAD_DAYS));

  if (error) throw new Error(`Alertes revue des plans HACCP : ${error.message}`);

  return data
    .map((plan) => ({ ...plan, days_remaining: daysUntil(plan.review_date), user_id: plan.last_reviewed_by || plan.created_by }))
    .filter((plan) => plan.user_id && isReminderMilestone(plan.days_remaining));
}

// Fournisseurs actifs : évaluation à faire (30 jours avant, 7 jours avant, le jour même, puis chaque semaine de retard)
// et certificats qui expirent (mêmes jalons). Prévenu : le responsable du suivi du fournisseur, à défaut son créateur.
// Renvoie { evaluations, documents } — exportée pour les tests.
export async function getSupplierAlerts(tenantId) {
  const horizon = addDaysIso(30);
  const [{ data: suppliers, error: suppliersError }, { data: documents, error: documentsError }] = await Promise.all([
    supabase.from('suppliers').select('id, name, next_evaluation_date, owner, created_by').eq('tenant_id', tenantId).eq('status', 'active').not('next_evaluation_date', 'is', null).lte('next_evaluation_date', horizon),
    supabase.from('supplier_documents').select('id, title, expires_on, supplier:suppliers!inner(id, name, status, owner, created_by)').eq('tenant_id', tenantId).not('expires_on', 'is', null).lte('expires_on', horizon).eq('supplier.status', 'active'),
  ]);
  if (suppliersError) throw new Error(`Alertes évaluations fournisseurs : ${suppliersError.message}`);
  if (documentsError) throw new Error(`Alertes certificats fournisseurs : ${documentsError.message}`);

  return {
    evaluations: suppliers
      .map((supplier) => ({ ...supplier, days_remaining: supplierDaysUntil(supplier.next_evaluation_date), user_id: supplier.owner || supplier.created_by }))
      .filter((supplier) => supplier.user_id && isSupplierReminderMilestone(supplier.days_remaining)),
    documents: documents
      .map((document) => ({ ...document, days_remaining: supplierDaysUntil(document.expires_on), user_id: document.supplier.owner || document.supplier.created_by }))
      .filter((document) => document.user_id && isSupplierReminderMilestone(document.days_remaining)),
  };
}

// Envoie (ou pas) une alerte du batch quotidien pour un utilisateur donné :
// respecte l'interrupteur on/off, la fréquence choisie (weekly = lundi uniquement),
// et la déduplication du jour via notification_log.
async function maybeSendDigestItem({
  tenantId,
  userId,
  prefField,
  notificationType,
  referenceId,
  templateName,
  subject,
  variables,
  weeklyRunToday,
  notificationTitle,
  notificationMessage,
  notificationLink,
}) {
  const preferences = await getNotificationPreferences(userId);
  if (!preferences[prefField]) return;
  if (preferences.digest_frequency === 'weekly' && !weeklyRunToday) return;
  if (
    notificationType === 'task_due' &&
    !isTaskReminderDue(variables.dueDate, preferences.task_reminder_days ?? 3)
  ) {
    return;
  }

  const shouldSend = await markNotificationSent({ tenantId, userId, notificationType, referenceId });
  if (!shouldSend) return;

  await createInAppNotification({
    tenantId,
    userId,
    type: notificationType,
    title: notificationTitle,
    message: notificationMessage,
    link: notificationLink,
  });

  const email = await getUserEmail(userId);
  if (!email) return;

  const fullName = await getUserFullName(userId);
  const html = renderTemplate(templateName, { userName: fullName, ...variables });

  try {
    await sendEmail(email, subject, html);
  } catch (err) {
    console.error(`[notificationJob] Échec de l'envoi (${notificationType}) :`, err.message);
  }
}

async function processTenant(tenantId) {
  const weeklyRunToday = isMonday();
  const frontendUrl = process.env.FRONTEND_URL;

  const [documentAlerts, capaAlerts, trainingAlerts, taskAlerts, staleApprovals, riskReviewAlerts, haccpReviewAlerts, supplierAlerts] =
    await Promise.all([
      getDocumentAlerts(tenantId),
      getCapaAlerts(tenantId),
      getTrainingAlerts(tenantId),
      getTaskAlerts(tenantId),
      getStaleApprovalAlerts(tenantId),
      getRiskReviewAlerts(tenantId),
      getHaccpReviewAlerts(tenantId),
      getSupplierAlerts(tenantId),
    ]);

  for (const doc of documentAlerts) {
    await maybeSendDigestItem({
      tenantId,
      userId: doc.created_by,
      prefField: 'email_documents_to_review',
      notificationType: 'document_to_review',
      referenceId: doc.id,
      templateName: 'documentToReview',
      subject: `Document à réviser : ${doc.number}`,
      variables: {
        documentNumber: doc.number,
        documentTitle: doc.title,
        reviewDate: doc.review_date,
        documentUrl: `${frontendUrl}/documents/${doc.id}`,
      },
      weeklyRunToday,
      notificationTitle: 'Document à réviser',
      notificationMessage: `${doc.number} — ${doc.title}`,
      notificationLink: `/documents/${doc.id}`,
    });
  }

  for (const capa of capaAlerts) {
    await maybeSendDigestItem({
      tenantId,
      userId: capa.assigned_to,
      prefField: 'email_capa_overdue',
      notificationType: 'capa_overdue',
      referenceId: capa.id,
      templateName: 'capaOverdue',
      subject: `CAPA à traiter : ${capa.number}`,
      variables: {
        capaNumber: capa.number,
        capaTitle: capa.title,
        dueDate: capa.due_date,
        capaUrl: `${frontendUrl}/capas/${capa.id}`,
      },
      weeklyRunToday,
      notificationTitle: 'CAPA à traiter',
      notificationMessage: `${capa.number} — ${capa.title}`,
      notificationLink: `/capas/${capa.id}`,
    });
  }

  for (const record of trainingAlerts) {
    await maybeSendDigestItem({
      tenantId,
      userId: record.user_id,
      prefField: 'email_training_renewal',
      notificationType: 'training_renewal',
      referenceId: record.training_id,
      templateName: 'trainingRenewal',
      subject: `Formation à renouveler : ${record.training?.title || ''}`,
      variables: {
        trainingTitle: record.training?.title || '',
        dueDate: record.next_due_date,
        trainingUrl: `${frontendUrl}/trainings`,
      },
      weeklyRunToday,
      notificationTitle: 'Formation à renouveler',
      notificationMessage: record.training?.title || '',
      notificationLink: '/trainings',
    });
  }

  for (const task of taskAlerts) {
    await maybeSendDigestItem({
      tenantId,
      userId: task.assigned_to,
      prefField: 'email_task_due',
      notificationType: 'task_due',
      referenceId: task.id,
      templateName: 'taskDue',
      subject: `Tâche à échéance : ${task.title}`,
      variables: {
        taskTitle: task.title,
        dueDate: task.due_date,
        dueTimeText: task.start_time ? ` à ${task.start_time.slice(0, 5)}` : '',
        taskUrl: `${frontendUrl}/planning`,
      },
      weeklyRunToday,
      notificationTitle: 'Tâche à échéance',
      notificationMessage: task.title,
      notificationLink: '/planning',
    });
  }

  for (const approval of staleApprovals) {
    const document = approval.workflow.document;
    await maybeSendDigestItem({
      tenantId,
      userId: approval.approver_id,
      prefField: 'email_approval_requests',
      notificationType: 'approval_reminder',
      referenceId: approval.id,
      templateName: 'approvalReminder',
      subject: `Rappel : approbation en attente — ${document.number}`,
      variables: {
        documentNumber: document.number,
        documentTitle: document.title,
        documentUrl: `${frontendUrl}/documents/${document.id}`,
      },
      weeklyRunToday,
      notificationTitle: 'Rappel : approbation en attente',
      notificationMessage: `${document.number} — ${document.title}`,
      notificationLink: `/documents/${document.id}`,
    });
  }

  // Alerte à seuil (un jalon = un envoi, jamais répété, hors résumé quotidien/hebdomadaire) :
  // envoyée via sendImmediateNotification, indépendamment de digest_frequency — contrairement
  // aux alertes ci-dessus qui se répètent chaque jour et peuvent donc attendre le résumé
  // hebdomadaire du lundi, un jalon atteint un mardi et non reporté à un digest ne reviendrait
  // jamais. Ici pour la revue des risques.
  for (const risk of riskReviewAlerts) {
    const whenText = describeReviewTiming(risk.days_remaining);
    await sendImmediateNotification({
      tenantId,
      userId: risk.user_id,
      prefField: 'email_risk_review',
      notificationType: 'risk_review_due',
      referenceId: risk.id,
      templateName: 'riskReviewDue',
      subject: `Risque à revoir ${whenText} : ${risk.title}`,
      variables: {
        riskTitle: risk.title,
        score: currentScore(risk),
        whenText,
        reviewDate: risk.review_date,
        riskUrl: `${frontendUrl}/risks/${risk.id}`,
      },
      notificationTitle: 'Risque à revoir',
      notificationMessage: `${risk.title} (${whenText})`,
      notificationLink: `/risks/${risk.id}`,
    });
  }

  for (const plan of haccpReviewAlerts) {
    const whenText = describeReviewTiming(plan.days_remaining);
    await sendImmediateNotification({
      tenantId,
      userId: plan.user_id,
      prefField: 'email_haccp_alerts',
      notificationType: 'haccp_review_due',
      referenceId: plan.id,
      templateName: 'haccpAlert',
      subject: `Plan HACCP à revoir ${whenText} : ${plan.title}`,
      variables: {
        heading: 'Plan HACCP à revoir',
        message: `La revue annuelle du plan « ${plan.title} » est prévue ${whenText} (échéance : ${plan.review_date}). Vérifiez que l'analyse des dangers, les CCP et leurs limites sont toujours valables.`,
        buttonLabel: 'Voir le plan HACCP',
        url: `${frontendUrl}/haccp/${plan.id}`,
      },
      notificationTitle: 'Plan HACCP à revoir',
      notificationMessage: `${plan.title} (${whenText})`,
      notificationLink: `/haccp/${plan.id}`,
    });
  }

  for (const supplier of supplierAlerts.evaluations) {
    const whenText = describeReviewTiming(supplier.days_remaining);
    await sendImmediateNotification({
      tenantId,
      userId: supplier.user_id,
      prefField: 'email_supplier_alerts',
      notificationType: 'supplier_evaluation_due',
      referenceId: supplier.id,
      templateName: 'genericAlert',
      subject: `Évaluation fournisseur ${whenText} : ${supplier.name}`,
      variables: {
        heading: 'Évaluation fournisseur à faire',
        message: `L'évaluation du fournisseur « ${supplier.name} » est prévue ${whenText} (échéance : ${supplier.next_evaluation_date}).`,
        buttonLabel: 'Évaluer le fournisseur',
        url: `${frontendUrl}/suppliers/${supplier.id}`,
      },
      notificationTitle: 'Évaluation fournisseur à faire',
      notificationMessage: `${supplier.name} (${whenText})`,
      notificationLink: `/suppliers/${supplier.id}`,
    });
  }

  for (const document of supplierAlerts.documents) {
    const whenText = document.days_remaining < 0 ? `expiré depuis ${-document.days_remaining} jour${-document.days_remaining > 1 ? 's' : ''}` : document.days_remaining === 0 ? "expire aujourd'hui" : `expire dans ${document.days_remaining} jour${document.days_remaining > 1 ? 's' : ''}`;
    await sendImmediateNotification({
      tenantId,
      userId: document.user_id,
      prefField: 'email_supplier_alerts',
      notificationType: 'supplier_document_expiring',
      referenceId: document.id,
      templateName: 'genericAlert',
      subject: `Certificat fournisseur ${whenText} : ${document.supplier.name}`,
      variables: {
        heading: 'Certificat fournisseur à renouveler',
        message: `Le document « ${document.title} » du fournisseur « ${document.supplier.name} » ${whenText} (échéance : ${document.expires_on}). Demandez le renouvellement à votre fournisseur.`,
        buttonLabel: 'Voir le fournisseur',
        url: `${frontendUrl}/suppliers/${document.supplier.id}`,
      },
      notificationTitle: 'Certificat fournisseur à renouveler',
      notificationMessage: `${document.title} — ${document.supplier.name} (${whenText})`,
      notificationLink: `/suppliers/${document.supplier.id}`,
    });
  }
}

// Exportée pour pouvoir être appelée manuellement (voir README / instructions de test) sans
// attendre 8h00 : node -e "import('./src/jobs/notificationJob.js').then(m => m.runNotificationJob())"
export async function runNotificationJob() {
  console.log(`[notificationJob] Démarrage — ${new Date().toISOString()}`);

  // Relancée (jamais avalée en un simple retour) : voir moduleKpiJob.js, un job qui n'a rien
  // pu traiter doit être visible comme un échec réel dans job_runs, pas comme un succès vide.
  const tenants = await getTenants();

  let ok = 0;
  for (const tenant of tenants) {
    try {
      await processTenant(tenant.id);
      ok += 1;
    } catch (err) {
      console.error(`[notificationJob] Erreur pour le tenant ${tenant.id} :`, err.message);
    }
  }

  console.log(`[notificationJob] Terminé — ${new Date().toISOString()}`);
  return { ok, total: tenants.length };
}

export function scheduleNotificationJob() {
  cron.schedule('0 8 * * *', () => {
    withJobRunTracking('notificationJob', runNotificationJob).catch((err) => console.error('[notificationJob] Échec :', err.message));
  });
  console.log('[notificationJob] Planifié tous les jours à 8h00.');
}
