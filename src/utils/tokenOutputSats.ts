import {
  cashAddressToLockingBytecode,
  getDustThreshold,
  hexToBin,
} from '@bitauth/libauth';
import type { Token } from '../types/types';

function lockingBytecodeFor(address: string): Uint8Array {
  // Follow the address type bits exactly as the CashScript builder does;
  // deriving the script from the payload length would mis-size a type/payload
  // combination that is valid but unusual.
  const converted = cashAddressToLockingBytecode(address);
  if (typeof converted === 'string') {
    throw new Error(
      `Cannot size a token output for an undecodable address: ${address}`
    );
  }
  return converted.bytecode;
}

export function toBigIntAmount(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number')
    return BigInt(Number.isFinite(value) ? Math.trunc(value) : 0);
  if (typeof value === 'string') return BigInt(value.trim() || '0');
  return 0n;
}

/**
 * The BCH value a token-bearing output must carry: the dust threshold of its
 * serialized form. The threshold grows with the locking bytecode, the NFT
 * commitment and the fungible amount, so a 128-byte commitment on a P2PKH
 * output needs 1,035 sats (1,062 beside the largest fungible amount).
 *
 * Returns 0 for an output without a token. Throws rather than guessing when
 * the recipient address or the token cannot be serialized.
 */
export function minTokenOutputSats(output: {
  recipientAddress: string;
  token?: Token | null;
}): bigint {
  const { token } = output;
  if (!token) return 0n;
  return getDustThreshold({
    lockingBytecode: lockingBytecodeFor(output.recipientAddress),
    valueSatoshis: 1n,
    token: {
      category: hexToBin(token.category),
      amount: toBigIntAmount(token.amount),
      ...(token.nft && {
        nft: {
          capability: token.nft.capability,
          commitment: hexToBin(token.nft.commitment),
        },
      }),
    },
  });
}
