import { supabase } from './supabase.js';
import { SHAREABLE_RESOURCES } from './shareableResources.js';
import { hasCategoryPermission } from '../middleware/documentPermissions.js';
import { hasGenericCategoryPermission } from '../middleware/genericCategoryPermissions.js';
import { filterOwnedOrShared } from './ownershipVisibility.js';

export const SHAREABLE_RESOURCE_LABELS = {
  document: 'Documents', capa: 'CAPA', complaint: 'Réclamations',
  qqoqccp: 'QQOQCCP', accident: 'Accidents',
  pdca: 'PDCA', audit: 'Audits', management_review: 'Revues de direction',
  risk: 'Risques et opportunités', haccp_plan: 'HACCP', supplier: 'Fournisseurs',
  nonconforming_output: 'Non-conformités produit/service',
  customer_satisfaction: 'Satisfaction client', employee: 'Personnel',
  training: 'Formations', kpi: 'KPI', task: 'Planning',
  service: 'Services', quality_policy: 'Politique qualité',
};

export const GUEST_EDITABLE_FIELDS = {
  document: ['title', 'description', 'review_date'],
  capa: ['title', 'origin', 'description', 'service', 'priority', 'severity', 'due_date', 'root_cause', 'corrective_action', 'preventive_action', 'effectiveness_notes'],
  complaint: ['customer_name', 'received_date', 'due_date', 'description', 'product_service', 'severity', 'root_cause', 'resolution', 'resolution_date'],
  qqoqccp: ['title', 'qui', 'quoi', 'ou_', 'quand_', 'comment_', 'combien', 'pourquoi'],
  accident: ['title', 'occurred_at', 'occurred_time', 'location', 'injury_type', 'injury_location', 'witness_name', 'description', 'immediate_cause', 'immediate_actions', 'root_cause', 'severity', 'lost_days'],
  pdca: ['title', 'description', 'target_date', 'plan_content', 'plan_due_date', 'do_content', 'do_due_date', 'check_content', 'check_due_date', 'act_content', 'act_due_date'],
  audit: ['title', 'audit_type', 'scope', 'planned_date', 'conclusion'],
  management_review: ['title', 'review_date', 'period_start', 'period_end', 'participants', 'previous_actions_status', 'context_changes', 'resource_adequacy', 'improvement_opportunities', 'conclusions'],
  risk: ['title', 'type', 'category', 'description', 'likelihood', 'impact', 'current_controls', 'treatment_plan', 'review_date'],
  haccp_plan: ['title', 'product_description', 'scope', 'team', 'prerequisites', 'intended_use', 'consumer_groups', 'product_characteristics', 'flow_diagram_reference', 'flow_diagram_verification', 'no_ccp_justification', 'validation_review_notes', 'verification_review_notes', 'review_date'],
  supplier: ['name', 'category', 'contact_name', 'contact_email', 'contact_phone', 'criticality', 'next_evaluation_date'],
  nonconforming_output: ['title', 'description', 'detected_at', 'lot_reference', 'containment_action', 'disposition', 'action_taken', 'concession_reference'],
  customer_satisfaction: ['customer_name', 'survey_date', 'method', 'score', 'comments'],
  employee: ['full_name', 'job_title', 'email'],
  training: ['title', 'type', 'frequency_months', 'location', 'instructor', 'duration', 'description', 'summary'],
  kpi: ['name', 'unit', 'target', 'target_direction'],
  task: ['title', 'description', 'due_date', 'priority', 'recurrence', 'recurrence_interval'],
  service: ['name', 'description'],
};

export const GUEST_EDITABLE_OPTIONS = {
  capa: { priority: ['low', 'medium', 'high', 'critical'], severity: ['low', 'medium', 'high', 'critical'] },
  complaint: { severity: ['low', 'medium', 'high', 'critical'] },
  accident: { severity: ['minor', 'moderate', 'severe', 'fatal'] },
  risk: { type: ['risk', 'opportunity'] },
  supplier: { criticality: ['low', 'medium', 'high', 'critical'] },
  kpi: { target_direction: ['min', 'max'] },
  task: { priority: ['low', 'normal', 'high', 'urgent'], recurrence: ['none', 'daily', 'weekly', 'monthly', 'yearly'] },
};

const GUEST_DATE_FIELDS = new Set([
  'review_date', 'due_date', 'received_date', 'resolution_date', 'target_date', 'planned_date',
  'period_start', 'period_end', 'next_evaluation_date', 'detected_at', 'survey_date', 'occurred_at',
]);
const GUEST_NUMBER_FIELDS = new Set([
  'lost_days', 'likelihood', 'impact', 'score', 'target', 'frequency_months', 'recurrence_interval',
]);
const GUEST_INTEGER_FIELDS = new Set(['lost_days', 'likelihood', 'impact', 'frequency_months', 'recurrence_interval']);
const GUEST_EMAIL_FIELDS = new Set(['email', 'contact_email']);
const GUEST_REQUIRED_FIELDS = new Set([
  'document:title', 'capa:title', 'qqoqccp:title', 'accident:title', 'pdca:title', 'audit:title',
  'capa:priority', 'capa:severity', 'complaint:customer_name', 'complaint:received_date',
  'complaint:description', 'complaint:severity', 'accident:severity', 'risk:type',
  'management_review:title', 'risk:title', 'risk:likelihood', 'risk:impact', 'haccp_plan:title',
  'supplier:name', 'supplier:criticality', 'kpi:target_direction', 'task:priority', 'task:recurrence',
  'nonconforming_output:title', 'customer_satisfaction:customer_name', 'employee:full_name',
  'training:title', 'kpi:name', 'task:title', 'service:name',
]);

export function editableGuestFields(resourceType) {
  return GUEST_EDITABLE_FIELDS[resourceType] || [];
}

export function editableGuestOptions(resourceType) {
  return GUEST_EDITABLE_OPTIONS[resourceType] || {};
}

export function validateGuestChanges(resourceType, changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
    return { error: 'Les modifications doivent être un objet de champs.' };
  }
  const fields = editableGuestFields(resourceType);
  const keys = Object.keys(changes);
  if (!keys.length || keys.some((key) => !fields.includes(key))) {
    return { error: 'Un ou plusieurs champs ne peuvent pas être modifiés via ce partage.' };
  }

  const normalized = {};
  const options = editableGuestOptions(resourceType);
  for (const [field, value] of Object.entries(changes)) {
    if (value === null || value === '') {
      if (GUEST_REQUIRED_FIELDS.has(`${resourceType}:${field}`) ||
          options[field] || field === 'target_direction') {
        return { error: `Le champ « ${field} » doit avoir une valeur.` };
      }
      normalized[field] = GUEST_DATE_FIELDS.has(field) || GUEST_NUMBER_FIELDS.has(field) || GUEST_EMAIL_FIELDS.has(field)
        ? null
        : value;
      continue;
    }

    if (options[field]) {
      if (typeof value !== 'string' || !options[field].includes(value)) {
        return { error: `La valeur choisie pour « ${field} » est invalide.` };
      }
      normalized[field] = value;
      continue;
    }

    if (GUEST_DATE_FIELDS.has(field)) {
      if (typeof value !== 'string' || value.length > 40 || Number.isNaN(Date.parse(value))) {
        return { error: `La date saisie pour « ${field} » est invalide.` };
      }
      normalized[field] = value;
      continue;
    }

    if (GUEST_NUMBER_FIELDS.has(field)) {
      const number = typeof value === 'number' ? value : Number(value);
      if ((typeof value !== 'number' && typeof value !== 'string') || !Number.isFinite(number) ||
          (GUEST_INTEGER_FIELDS.has(field) && !Number.isInteger(number)) ||
          (GUEST_INTEGER_FIELDS.has(field) && number < 0) ||
          (resourceType === 'risk' && ['likelihood', 'impact'].includes(field) && (number < 1 || number > 5)) ||
          (resourceType === 'task' && field === 'recurrence_interval' && number < 1)) {
        return { error: `La valeur numérique de « ${field} » est invalide.` };
      }
      normalized[field] = number;
      continue;
    }

    if (typeof value !== 'string' || value.length > 20000 ||
        (GUEST_EMAIL_FIELDS.has(field) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))) {
      return { error: `La valeur saisie pour « ${field} » est invalide.` };
    }
    if (GUEST_REQUIRED_FIELDS.has(`${resourceType}:${field}`) && !value.trim()) {
      return { error: `Le champ « ${field} » est obligatoire.` };
    }
    normalized[field] = value;
  }
  return { changes: normalized };
}

export async function canManageResourceShare(req, resourceType, categoryId) {
  if (!categoryId) return true;
  const categorySource = SHAREABLE_RESOURCES[resourceType].categorySource;
  const check = categorySource === 'documents'
    ? hasCategoryPermission
    : categorySource === 'generic' ? hasGenericCategoryPermission : null;
  if (!check) return true;
  return check({
    tenantId: req.tenantId, userId: req.user.id, userRole: req.userRole,
    categoryId, permission: 'view',
  });
}

export function selectionFields(type) {
  const config = SHAREABLE_RESOURCES[type];
  return ['id', 'created_at', ...(config.labelField ? [config.labelField] : []),
    ...(['capa', 'complaint'].includes(type) ? ['created_by', 'assigned_to', 'category:categories(is_restricted)'] : []),
    ...(config.categorySource ? ['category_id'] : [])].join(', ');
}

export function selectionItem(type, record) {
  return {
    resource_type: type,
    resource_id: record.id,
    label: record[SHAREABLE_RESOURCES[type].labelField] || SHAREABLE_RESOURCE_LABELS[type],
    created_at: record.created_at,
  };
}

export async function filterShareableRecords(req, type, records) {
  if (['capa', 'complaint'].includes(type)) {
    return filterOwnedOrShared({ tenantId: req.tenantId, userId: req.user.id, userRole: req.userRole, resourceType: type, items: records });
  }
  const categories = [...new Set(records.map((row) => row.category_id).filter(Boolean))];
  const permissions = new Map(await Promise.all(categories.map(async (id) =>
    [id, await canManageResourceShare(req, type, id)]
  )));
  const filtered = records.filter((row) => !row.category_id || permissions.get(row.category_id));
  return filtered;
}

export async function readGuestBundleItems(share) {
  const items = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await supabase.from('guest_share_items')
      .select('id, resource_type, resource_id, label')
      .eq('tenant_id', share.tenant_id).eq('guest_share_id', share.id)
      .order('id').range(offset, offset + 999);
    if (error) throw new Error(`Lecture du lot partagé impossible : ${error.message}`);
    items.push(...data);
    if (data.length < 1000) return items;
  }
}
