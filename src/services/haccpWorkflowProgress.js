export const HACCP_WORKFLOW_STATUSES = ['not_started', 'in_progress', 'completed', 'validated'];
export const HACCP_METHOD_STEP_NUMBERS = Array.from({ length: 12 }, (_, index) => index + 1);

const hasText = (value) => typeof value === 'string' && value.trim().length > 0;
const hasAllText = (record, fields) => fields.every((field) => hasText(record?.[field]));

export function getHaccpStepReadiness(plan, steps, stepNumber) {
  const hazards = steps.flatMap((step) => step.hazards || []);
  const ccps = hazards.flatMap((hazard) => (hazard.ccp ? [hazard.ccp] : []));
  const hazardsByStep = steps.map((step) => (step.hazards || []).length > 0);

  switch (stepNumber) {
    case 1:
      return {
        ready: hasText(plan.team) || (Array.isArray(plan.team_members) && plan.team_members.some((member) =>
          hasText(member.name) && hasText(member.role) && hasText(member.competencies) && member.is_responsible
        )),
        missing: hasText(plan.team) || (Array.isArray(plan.team_members) && plan.team_members.some((member) =>
          hasText(member.name) && hasText(member.role) && hasText(member.competencies) && member.is_responsible
        )) ? [] : ['team'],
      };
    case 2: {
      const hasLegacyDescription = hasText(plan.product_description) && hasText(plan.product_characteristics);
      const hasStructuredDescription = hasText(plan.product_description)
        && ['product_composition', 'product_packaging', 'product_shelf_life', 'product_storage_conditions'].every((field) => hasText(plan[field]));
      const ready = hasLegacyDescription || hasStructuredDescription;
      return { ready, missing: ready ? [] : ['product_description', 'product_characteristics'] };
    }
    case 3: {
      const missing = ['intended_use', 'consumer_groups'].filter((field) => !hasText(plan[field]));
      return { ready: missing.length === 0, missing };
    }
    case 4:
      return { ready: steps.length > 0, missing: steps.length > 0 ? [] : ['process_steps'] };
    case 5:
      {
        const hasLegacyConfirmation = hasText(plan.flow_diagram_verification);
        const hasStructuredConfirmation = hasText(plan.flow_diagram_confirmed_at)
          && hasText(plan.flow_diagram_confirmation_participants)
          && hasText(plan.flow_diagram_deviations);
        const ready = hasLegacyConfirmation || hasStructuredConfirmation;
        return { ready, missing: ready ? [] : ['flow_diagram_verification'] };
      }
    case 6: {
      const missing = hazardsByStep.flatMap((hasHazard, index) => (hasHazard ? [] : [`step_${steps[index].step_number}_hazards`]));
      return { ready: steps.length > 0 && missing.length === 0, missing: steps.length > 0 ? missing : ['process_steps'] };
    }
    case 7: {
      const missing = hazards
        .filter((hazard) => hazard.control_type === 'undetermined' || hazard.control_type === 'process_change' || !hasText(hazard.decision_justification))
        .map((hazard) => `hazard_${hazard.id}_control_decision`);
      return { ready: hazards.length > 0 && missing.length === 0, missing: hazards.length > 0 ? missing : ['hazards'] };
    }
    case 8: {
      const ccpHazards = hazards.filter((hazard) => hazard.control_type === 'ccp');
      if (ccpHazards.length === 0) {
        const ready = hasText(plan.no_ccp_justification);
        return { ready, missing: ready ? [] : ['no_ccp_justification'] };
      }
      const missing = ccpHazards.flatMap((hazard) =>
        !hazard.ccp || !hasText(hazard.ccp.critical_limits) || !hasText(hazard.ccp.validation_evidence)
          ? [`hazard_${hazard.id}_validated_critical_limits`]
          : []
      );
      return { ready: missing.length === 0, missing };
    }
    case 9: {
      if (ccps.length === 0) {
        const ready = hasText(plan.no_ccp_justification);
        return { ready, missing: ready ? [] : ['no_ccp_justification'] };
      }
      const missing = ccps.flatMap((ccp) =>
        !hasAllText(ccp, ['monitoring_procedure', 'monitoring_frequency']) || !ccp.monitoring_responsible
          ? [`ccp_${ccp.id}_monitoring`]
          : []
      );
      return { ready: missing.length === 0, missing };
    }
    case 10: {
      if (ccps.length === 0) {
        const ready = hasText(plan.no_ccp_justification);
        return { ready, missing: ready ? [] : ['no_ccp_justification'] };
      }
      const missing = ccps.filter((ccp) => !hasText(ccp.corrective_action_procedure)).map((ccp) => `ccp_${ccp.id}_corrective_actions`);
      return { ready: missing.length === 0, missing };
    }
    case 11: {
      const missing = ccps.filter((ccp) => !hasAllText(ccp, ['verification_procedure', 'verification_frequency']))
        .map((ccp) => `ccp_${ccp.id}_verification`);
      const planReviewDocumented = hasText(plan.verification_review_notes);
      return {
        ready: (ccps.length > 0 && missing.length === 0) || planReviewDocumented,
        missing: (ccps.length > 0 && missing.length === 0) || planReviewDocumented ? [] : (ccps.length > 0 ? missing : ['verification_review_notes']),
      };
    }
    case 12: {
      const missing = ['validation_review_notes', 'verification_review_notes'].filter((field) => !hasText(plan[field]));
      return { ready: missing.length === 0, missing };
    }
    default:
      return { ready: false, missing: ['invalid_methodology_step'] };
  }
}

export function buildHaccpWorkflowProgress({ progressRows = [], overrideRows = [], readinessByStep = {} }) {
  const progressByStep = new Map(progressRows.map((row) => [row.methodology_step, row]));
  const overriddenSteps = new Set(overrideRows.map((row) => row.methodology_step));
  const steps = [];
  for (const stepNumber of HACCP_METHOD_STEP_NUMBERS) {
    const progress = progressByStep.get(stepNumber);
    const readiness = readinessByStep[stepNumber] || { ready: false, missing: [] };
    const previousStepsValidated = steps.every((step) => step.status === 'validated');
    const unlockedByOverride = overriddenSteps.has(stepNumber);
    const locked = !previousStepsValidated && !unlockedByOverride;
    const storedStatus = progress?.status || 'not_started';
    const invalidated = ['completed', 'validated'].includes(storedStatus)
      && ((readinessByStep[stepNumber] && !readiness.ready) || locked);
    const status = invalidated ? 'in_progress' : storedStatus;
    steps.push({
      step_number: stepNumber,
      status,
      ready: readiness.ready,
      missing: readiness.missing,
      locked,
      unlocked_by_override: unlockedByOverride,
      validated_at: status === 'validated' ? progress?.validated_at || null : null,
      validated_by: status === 'validated' ? progress?.validated_by || null : null,
    });
  }

  const principleGroups = [[1, 2, 3, 4, 5, 6], [7], [8], [9], [10], [11], [12]];
  const principles = principleGroups.map((stepNumbers, index) => {
    const statuses = steps.filter((step) => stepNumbers.includes(step.step_number)).map((step) => step.status);
    let status = 'not_started';
    if (statuses.every((value) => value === 'validated')) status = 'validated';
    else if (statuses.every((value) => value === 'completed' || value === 'validated')) status = 'completed';
    else if (statuses.some((value) => value !== 'not_started')) status = 'in_progress';
    return { principle_number: index + 1, status };
  });

  const validatedCount = steps.filter((step) => step.status === 'validated').length;
  return {
    steps,
    principles,
    progress_percent: Math.round((validatedCount / HACCP_METHOD_STEP_NUMBERS.length) * 100),
    validated_steps: validatedCount,
    total_steps: HACCP_METHOD_STEP_NUMBERS.length,
  };
}
