import type { TransferCheck, TransferClass } from '../security/transfer.js';
import type { AttemptTelemetry } from './attempt.js';
import type { TelemetryEvent } from './schema.js';

type TransferEvent = Extract<TelemetryEvent, { eventType: 'transfer_checked' }>;
type DataClass = NonNullable<TransferEvent['dataClasses']>[number];
const group: Record<TransferClass, DataClass> = {
  TOKEN: 'credentials',
  PRIVATE_KEY: 'confidential_content',
  EMAIL: 'personal_internal',
  PHONE: 'personal_internal',
  INTERNAL_HOST: 'personal_internal',
  PATH: 'personal_internal',
  INPUT: 'unknown',
  CUSTOM: 'custom_pattern',
};

export function recordTransfer(
  attempt: AttemptTelemetry | undefined, channel: TransferEvent['channel'], checks: readonly TransferCheck[],
): void {
  if (!attempt) return;
  const strongest = checks.find(check => check.decision === 'withheld')
    ?? checks.find(check => check.decision === 'masked') ?? checks[0];
  if (!strongest) return;
  const dataClasses = [...new Set(checks.flatMap(check => check.dataClasses.map(type => group[type] ?? 'unknown')))];
  attempt.record({ eventType: 'transfer_checked', channel,
    transferDecision: strongest.decision, reasonCode: strongest.reasonCode, dataClasses });
}
