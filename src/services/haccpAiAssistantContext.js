function text(value, limit = 500) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function processContext(steps, stepNumber) {
  const selectedSteps = steps.slice(0, 20);
  const selectedHazards = [];
  let totalHazards = 0;
  const contextSteps = selectedSteps.map((step) => {
    const hazards = step.hazards || [];
    totalHazards += hazards.length;
    const selected = stepNumber >= 6 ? hazards.slice(0, 3) : [];
    selectedHazards.push(...selected);
    return {
      name: text(step.name, 150),
      description: text(step.description, 200),
      ...(stepNumber >= 6 ? {
        hazards: selected.map((hazard) => ({
          type: hazard.hazard_type,
          description: text(hazard.description, 200),
          existing_controls: text(hazard.existing_controls, 150),
          likelihood: hazard.likelihood,
          severity: hazard.severity,
          significant: hazard.is_significant,
          significance_reason: text(hazard.justification, 150),
          ...(stepNumber >= 7 ? {
            control_type: hazard.control_type,
            decision_reason: text(hazard.decision_justification, 180),
          } : {}),
          ...(stepNumber >= 8 && hazard.ccp ? {
            ccp: {
              critical_limits: text(hazard.ccp.critical_limits, 180),
              validation_evidence: text(hazard.ccp.validation_evidence, 180),
              ...(stepNumber >= 9 ? {
                monitoring_procedure: text(hazard.ccp.monitoring_procedure, 150),
                monitoring_frequency: text(hazard.ccp.monitoring_frequency, 100),
              } : {}),
              ...(stepNumber >= 10 ? {
                corrective_action: text(hazard.ccp.corrective_action_procedure, 150),
              } : {}),
              ...(stepNumber >= 11 ? {
                verification_procedure: text(hazard.ccp.verification_procedure, 150),
                verification_frequency: text(hazard.ccp.verification_frequency, 100),
              } : {}),
            },
          } : {}),
        })),
      } : {}),
    };
  });
  return {
    steps: contextSteps,
    omitted_steps: Math.max(steps.length - selectedSteps.length, 0),
    omitted_hazards: stepNumber >= 6 ? Math.max(totalHazards - selectedHazards.length, 0) : 0,
  };
}

export function buildHaccpAssistantContext(plan, steps, stepNumber) {
  const context = {
    product_and_process: {
      product: text(plan.product_description),
      scope: text(plan.scope),
    },
  };

  if (stepNumber >= 1) {
    context.team = {
      description: text(plan.team),
      members: Array.isArray(plan.team_members) ? plan.team_members.slice(0, 30).map((member) => ({
        role: text(member.role, 200),
        competencies: text(member.competencies, 500),
        responsible: Boolean(member.is_responsible),
      })) : [],
    };
  }
  if (stepNumber >= 2) {
    context.product = {
      characteristics: text(plan.product_characteristics),
      composition: text(plan.product_composition),
      packaging: text(plan.product_packaging),
      shelf_life: text(plan.product_shelf_life),
      storage: text(plan.product_storage_conditions),
    };
  }
  if (stepNumber >= 3) {
    context.intended_use = {
      description: text(plan.intended_use),
      consumer_groups: text(plan.consumer_groups),
    };
  }
  if (stepNumber >= 4) context.process = processContext(steps, stepNumber);
  if (stepNumber >= 5) {
    context.flow_confirmation = {
      reference: text(plan.flow_diagram_reference),
      confirmed_at: text(plan.flow_diagram_confirmed_at, 30),
      participants: text(plan.flow_diagram_confirmation_participants),
      deviations: text(plan.flow_diagram_deviations),
    };
  }
  if (stepNumber >= 8) {
    context.no_ccp_conclusion = text(plan.no_ccp_justification);
  }
  if (stepNumber >= 11) {
    context.validation_review = text(plan.validation_review_notes);
    context.verification_review = text(plan.verification_review_notes);
  }
  if (stepNumber >= 12) {
    context.document_history = {
      review_date: text(plan.review_date, 30),
      last_reviewed_at: text(plan.last_reviewed_at, 30),
    };
  }
  return context;
}
