import { describe, expect, it } from 'vitest';
import { encodeCashAddress } from '@bitauth/libauth';

import { minTokenOutputSats } from '../tokenOutputSats';

const P2PKH = encodeCashAddress({
  payload: Uint8Array.from([0x11, ...new Uint8Array(19).fill(0x22)]),
  prefix: 'bchtest',
  type: 'p2pkh',
}).address;

const CATEGORY = 'ab'.repeat(32);

function nftOutput(commitmentBytes: number, amount: bigint = 0n) {
  return {
    recipientAddress: P2PKH,
    token: {
      category: CATEGORY,
      amount,
      nft: {
        capability: 'none' as const,
        commitment: 'cd'.repeat(commitmentBytes),
      },
    },
  };
}

describe('minTokenOutputSats', () => {
  it('sizes a fungible output from its own dust threshold', () => {
    // 0xef, category, bitfield, 1-byte amount, 8-byte value and a 25-byte
    // P2PKH script.
    expect(
      minTokenOutputSats({
        recipientAddress: P2PKH,
        token: { category: CATEGORY, amount: 1n },
      })
    ).toBe(651n);
  });

  it('sizes a 40-byte commitment from its own dust threshold', () => {
    expect(minTokenOutputSats(nftOutput(40))).toBe(771n);
  });

  it('sizes a 128-byte commitment from its own dust threshold', () => {
    // 0xef + category + bitfield + 2-byte length + 128 bytes, then 8-byte
    // value and a 25-byte P2PKH script: 197 bytes, dust 3 * (197 + 148).
    expect(minTokenOutputSats(nftOutput(128))).toBe(1035n);
  });

  it('accounts for the fungible amount beside the commitment', () => {
    expect(minTokenOutputSats(nftOutput(128, 0xffffffffffffffffn))).toBe(1062n);
  });

  it('follows the address type bits, not the payload length', () => {
    // A P2PKH-type address with a 32-byte payload is unusual but valid; its
    // script is 37 bytes (76 a9 14 <32> 88 ac), six sats above a P2SH32
    // script of the same payload.
    const address = encodeCashAddress({
      payload: new Uint8Array(32).fill(0x01),
      prefix: 'bchtest',
      type: 'p2pkh',
    }).address;
    expect(
      minTokenOutputSats({
        recipientAddress: address,
        token: { category: CATEGORY, amount: 1n },
      })
    ).toBe(687n);
  });

  it('returns 0 for an output without a token', () => {
    expect(minTokenOutputSats({ recipientAddress: P2PKH })).toBe(0n);
  });

  it('throws instead of guessing when the address cannot be decoded', () => {
    expect(() =>
      minTokenOutputSats({
        ...nftOutput(40),
        recipientAddress: 'bchtest:qq',
      })
    ).toThrow(/undecodable address/);
  });
});
