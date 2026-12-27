import type { OutboundTransactionRecord } from '../OutboundTransactionTracker';

const legacyDexLabels = new Map([
  ['Cauldron', 'DEX Swap'],
  ['Cauldron Swap', 'DEX Swap'],
  ['Cauldron Merchant Pay', 'Merchant Pay'],
  ['Cauldron Pool', 'DEX Pool'],
  ['Cauldron Pool Withdraw', 'DEX Pool Withdraw'],
]);

export function outboundSourceLabel(
  record: Pick<OutboundTransactionRecord, 'source' | 'sourceLabel'>
) {
  if (record.source !== 'cauldron') return record.sourceLabel;
  if (!record.sourceLabel) return 'DEX';
  return legacyDexLabels.get(record.sourceLabel) ?? record.sourceLabel;
}
