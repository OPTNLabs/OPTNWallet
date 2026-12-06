import { expect, it } from 'vitest';
import { outboundSourceLabel } from '../transaction/outboundSourceLabel';

it.each([
  ['Cauldron', 'DEX Swap'],
  ['Cauldron Swap', 'DEX Swap'],
  ['Cauldron Pool', 'DEX Pool'],
  ['Cauldron Pool Withdraw', 'DEX Pool Withdraw'],
  ['Cauldron Merchant Pay', 'Merchant Pay'],
  [null, 'DEX'],
  ['DEX Swap', 'DEX Swap'],
  ['Guanaco Pool', 'Guanaco Pool'],
])('displays stored DEX activity %s as %s', (sourceLabel, expected) => {
  expect(outboundSourceLabel({ source: 'cauldron', sourceLabel })).toBe(
    expected
  );
});

it('preserves a name supplied by another app', () => {
  expect(
    outboundSourceLabel({ source: 'walletconnect', sourceLabel: 'Cauldron' })
  ).toBe('Cauldron');
});
