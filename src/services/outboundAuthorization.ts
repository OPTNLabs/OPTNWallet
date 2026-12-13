import type { OutboundTransactionRecord } from './OutboundTransactionTracker';

export function requiresFreshAuthorization(
  record: OutboundTransactionRecord
): boolean {
  // Records persisted before d571755 only identified Merchant Pay by its label.
  return (
    record.requiresAuthorization === true ||
    record.sourceLabel === 'Merchant Pay'
  );
}
