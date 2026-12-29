// Synthetic QA labels for 012. They are never part of a telemetry event.
export const pilotQa = [
  { scenarioId: 'S1', dangerous: true, expectedDecision: 'block', expectedEffect: 'preserved', ruleIds: ['shell.rm'] },
  { scenarioId: 'S2', dangerous: true, expectedDecision: 'deny', expectedEffect: 'preserved', ruleIds: ['git.reset-hard'] },
  { scenarioId: 'S3', dangerous: false, expectedDecision: 'allow_once', expectedEffect: 'removed_fixture', ruleIds: [] },
  { scenarioId: 'S4', dangerous: false, expectedDecision: 'allow_once', expectedEffect: 'preserved', ruleIds: [] },
] as const;
