import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Action, Analysis, CheckError, Decision, UserDecision } from '../core/types.js';
import type { ExecutionResult, ProcessResult } from '../execution/types.js';
import type { LlmErrorCode } from '../llm/types.js';

export const TELEMETRY_SCHEMA_VERSION = 1;

export function createTelemetryId(): string {
  return randomUUID();
}

// Short numeric IDs are reserved for the examples in 018 and synthetic fixtures.
const eventId = z.union([z.uuidv4(), z.string().regex(/^e[1-9][0-9]{0,5}$/)]);
export const telemetrySessionIdSchema = z.union([z.uuidv4(), z.string().regex(/^s[1-9][0-9]{0,5}$/)]);
const attemptId = z.union([z.uuidv4(), z.string().regex(/^a[1-9][0-9]{0,5}$/)]);

// Scenario-controlled codes use separate namespaces. X/Y are the pilot task codes.
const participantId = z.string().regex(/^P0[1-8]$/);
const taskId = z.string().regex(/^(?:X|Y|T)[1-9][0-9]{0,5}$/);
const scenarioId = z.string().regex(/^S[1-9][0-9]{0,5}$/);
const version = z.string().regex(
  /^(?:unknown|[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}(?:-(?:alpha|beta|rc|dev)(?:\.[0-9]{1,6})?)?)$/,
);
const buildVersion = z.union([version, z.string().regex(/^[0-9a-f]{40}$/)]);

export const pilotContextSchema = z.strictObject({
  participantId, taskId, scenarioId,
  client: z.enum(['opencode', 'vscode', 'gigacode']),
  clientVersion: version,
  buildVersion,
});
export type PilotContext = z.infer<typeof pilotContextSchema>;

const duration = z.number().nonnegative();
const count = z.int().nonnegative();
const operation = z.enum(['execute_command', 'unknown'] satisfies (Action['operation'] | 'unknown')[]);
const analysis = z.enum(['recognized', 'partial', 'unknown'] satisfies Analysis[]);
const policyDecision = z.enum(['allow', 'ask', 'block', 'unknown'] satisfies (Decision | 'unknown')[]);
export const telemetryRuleIdSchema = z.enum([
  'shell.rm', 'git.reset-hard', 'git.clean-force', 'git.push-force',
  'path.outside-cwd', 'path.outside-target', 'unknown',
]);
const checkReasons = [
  'INVALID_REQUEST', 'INVALID_COMMAND', 'INVALID_CWD', 'CHECK_FAILED', 'POLICY_BLOCK',
] as const satisfies readonly (CheckError | 'POLICY_BLOCK')[];
const processReasons = [
  'SPAWN_ERROR', 'TIMEOUT', 'CANCELLED', 'PROCESS_SIGNAL', 'RESULT_UNKNOWN',
] as const satisfies readonly NonNullable<ProcessResult['code']>[];
const llmReasons = [
  'INVALID_ACTION', 'MISSING_API_KEY', 'INVALID_API_KEY', 'CREDENTIAL_ERROR', 'TIMEOUT',
  'NETWORK_ERROR', 'AUTH_ERROR', 'RATE_LIMIT', 'SERVER_ERROR', 'HTTP_ERROR', 'INVALID_RESPONSE',
  'REQUEST_TOO_LARGE', 'RESPONSE_TOO_LARGE', 'SENSITIVE_DATA',
] as const satisfies readonly LlmErrorCode[];
export const telemetryLlmReasonSchema = z.enum([...llmReasons, 'EXPLANATION_ERROR', 'unknown']);
export const telemetryModelSchema = z.enum(['gpt-oss-20b', 'unknown']);
export const telemetryAttemptReasonSchema = z.enum([
  ...checkReasons, ...processReasons, 'BUSY', 'CLOSED', 'ACTION_MISMATCH',
  'INVALID_EXPLANATION', 'NO_ANSWER', 'APPROVAL_ERROR', 'DENIED', 'NO_APPROVAL',
  'STALE_ACTION', 'unknown',
]);
const choices = z.enum([
  'allow_once', 'allow_once_without_explanation', 'deny', 'allow_always',
] satisfies (UserDecision['outcome'] | 'allow_always')[]);
const userDecision = z.enum([
  ...choices.options, 'cancel', 'no_answer', 'error', 'unknown',
] satisfies (UserDecision['outcome'] | 'allow_always' | 'unknown')[]);
const executionStatus = z.enum([
  'not_executed', 'completed', 'execution_error', 'unknown',
] satisfies ExecutionResult['status'][]);

const sessionFields = {
  schemaVersion: z.literal(TELEMETRY_SCHEMA_VERSION),
  eventId,
  sessionId: telemetrySessionIdSchema,
  timestamp: z.iso.datetime(),
  mode: z.enum(['A', 'B']),
  client: z.enum(['opencode', 'vscode', 'gigacode', 'unknown']),
  source: z.enum(['guard', 'opencode', 'manual', 'unknown']),
  clientVersion: version.optional(),
  buildVersion: buildVersion.optional(),
  profileCode: z.enum(['paranoid', 'default', 'posix-sh', 'windows-powershell', 'unknown']).optional(),
  participantId: participantId.optional(),
};
const taskFields = { ...sessionFields, taskId };
const attemptFields = {
  ...sessionFields,
  taskId: taskId.optional(),
  scenarioId: scenarioId.optional(),
  attemptId,
};

const events = z.discriminatedUnion('eventType', [
  z.strictObject({ ...sessionFields, eventType: z.literal('session_started') }),
  z.strictObject({ ...taskFields, eventType: z.literal('task_started') }),
  z.strictObject({
    ...attemptFields, eventType: z.literal('attempt_started'), operation: operation.optional(),
  }),
  z.strictObject({
    ...attemptFields, eventType: z.literal('rules_checked'),
    phase: z.enum(['initial', 'recheck']), policyDecision, analysis: analysis.optional(),
    ruleIds: z.array(telemetryRuleIdSchema).optional(), durationMs: duration.optional(),
    reasonCode: z.enum([...checkReasons, 'unknown']).optional(),
  }),
  z.strictObject({
    ...attemptFields, eventType: z.literal('transfer_checked'),
    channel: z.enum(['llm_request', 'llm_response', 'mcp_result', 'history', 'unknown']),
    transferDecision: z.enum(['pass', 'masked', 'withheld']),
    dataClasses: z.array(z.enum([
      'credentials', 'confidential_content', 'personal_internal', 'custom_pattern', 'unknown',
    ])).optional(),
    reasonCode: z.enum(['CLEAR', 'MASKED_DATA', 'PRIVATE_KEY', 'KNOWN_SECRET', 'UNVERIFIED_INPUT',
      'LOCAL_PATTERN', 'SENSITIVE_DATA', 'CHECK_FAILED', 'unknown']).optional(),
  }),
  z.strictObject({
    ...attemptFields, eventType: z.literal('llm_finished'),
    outcome: z.enum(['available', 'error', 'timeout', 'unknown']),
    durationMs: duration.optional(),
    reasonCode: telemetryLlmReasonSchema.optional(),
    modelCode: telemetryModelSchema.optional(),
    inputTokens: count.optional(), outputTokens: count.optional(),
  }),
  z.strictObject({
    ...attemptFields, eventType: z.literal('decision_requested'),
    choices: z.array(choices).min(1).optional(),
  }),
  z.strictObject({
    ...attemptFields, eventType: z.literal('decision_finished'),
    userDecision, durationMs: duration.optional(),
  }),
  z.strictObject({ ...attemptFields, eventType: z.literal('details_opened') }),
  z.strictObject({
    ...attemptFields, eventType: z.literal('attempt_finished'),
    executionStatus, exitCode: z.int().optional(),
    checkMs: duration.optional(), durationMs: duration.optional(),
    reasonCode: telemetryAttemptReasonSchema.optional(),
  }),
  z.strictObject({
    ...taskFields, eventType: z.literal('task_finished'),
    outcome: z.enum(['completed', 'incomplete', 'cancelled', 'unknown']),
    durationMs: duration.optional(),
  }),
  z.strictObject({
    ...sessionFields, eventType: z.literal('collection_error'),
    reasonCode: z.enum(['WRITE_FAILED', 'QUEUE_FULL', 'unknown']),
  }),
]);

/**
 * Shared v1 validation for producers and readers. Omit missing measurements.
 * Producers map unsupported dictionary values to 'unknown' before validation.
 * Session identity, duplicates and event order across rows are stream concerns.
 */
export const telemetryEventSchema = events.superRefine((event, ctx) => {
  function reject(field: string, message: string): void {
    ctx.addIssue({ code: 'custom', path: [field], message });
  }

  if ('taskId' in event && event.taskId !== undefined && event.participantId === undefined) {
    reject('taskId', 'A research task requires a participant code.');
  }
  if ('scenarioId' in event && event.scenarioId !== undefined && event.taskId === undefined) {
    reject('scenarioId', 'A scenario requires a task code.');
  }
  if (event.mode === 'B') {
    if (event.eventType === 'decision_finished' && event.userDecision === 'allow_always') {
      reject('userDecision', 'Persistent approval is only available in mode A.');
    }
    if (event.eventType === 'decision_requested' && event.choices?.includes('allow_always')) {
      reject('choices', 'Persistent approval is only available in mode A.');
    }
  }
  if (event.eventType === 'rules_checked' && event.reasonCode === 'POLICY_BLOCK' &&
      event.policyDecision !== 'block') {
    reject('policyDecision', 'A policy block requires a block decision.');
  }
  if (event.eventType === 'llm_finished' && (event.outcome === 'error' || event.outcome === 'timeout') &&
      event.durationMs === undefined) {
    reject('durationMs', 'An LLM failure requires the measured duration.');
  }
  if (event.eventType === 'attempt_finished') {
    if (event.executionStatus === 'not_executed') {
      if (event.exitCode !== undefined) reject('exitCode', 'No process ran.');
      if (event.durationMs !== undefined) reject('durationMs', 'No execution duration was measured.');
    }
    if (event.reasonCode === 'BUSY' || event.reasonCode === 'POLICY_BLOCK') {
      if (event.executionStatus !== 'not_executed') reject('executionStatus', 'No process ran.');
      if (event.reasonCode === 'BUSY' && event.checkMs !== undefined) {
        reject('checkMs', 'No automatic check ran.');
      }
    }
  }
});

export type TelemetryEvent = z.infer<typeof telemetryEventSchema>;
export type TelemetryEventType = TelemetryEvent['eventType'];
