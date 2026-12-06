import { guanacoBps, guanacoRedeem, guanacoUnlock } from './guanaco';
import { binToHex, hash256, hexToBin } from '@bitauth/libauth';

import { ensureUint8Array, parseSatoshis } from '../../utils/binary';
import type {
  CauldronPool,
  CauldronPoolParameters,
  CauldronPoolUtxoCandidate,
  ParsedCauldronUnlockingBytecode,
} from './types';

const OP_HASH256 = 0xaa;
const OP_EQUAL = 0x87;

const POOL_V0_PRE_PUBKEY_BIN = hexToBin('44746376a914');
const POOL_V0_PUBKEY_SIZE = 20;
const POOL_V0_POST_PUBKEY_BIN = hexToBin(
  '88ac67c0d1c0ce88c25288c0cdc0c788c0c6c0d095c0c6c0cc9490539502e80396c0cc7c94c0d3957ca268'
);
const POOL_V0_REDEEMSCRIPT_SIZE =
  POOL_V0_PRE_PUBKEY_BIN.length -
  1 +
  POOL_V0_PUBKEY_SIZE +
  POOL_V0_POST_PUBKEY_BIN.length;
const POOL_V0_UNLOCKING_SIZE =
  POOL_V0_PRE_PUBKEY_BIN.length +
  POOL_V0_PUBKEY_SIZE +
  POOL_V0_POST_PUBKEY_BIN.length;

function assertWithdrawPublicKeyHash(
  withdrawPublicKeyHash: Uint8Array
): asserts withdrawPublicKeyHash is Uint8Array {
  if (withdrawPublicKeyHash.length !== POOL_V0_PUBKEY_SIZE) {
    throw new Error('Cauldron withdraw public key hash must be 20 bytes');
  }
}

export function buildCauldronPoolV0RedeemScript(
  parameters: CauldronPoolParameters
): Uint8Array {
  const withdrawPublicKeyHash = ensureUint8Array(
    parameters.withdrawPublicKeyHash
  );
  assertWithdrawPublicKeyHash(withdrawPublicKeyHash);
  if (parameters.feeLevel !== undefined)
    return guanacoRedeem(withdrawPublicKeyHash, parameters.feeLevel);

  return Uint8Array.from([
    ...POOL_V0_PRE_PUBKEY_BIN.slice(1),
    ...withdrawPublicKeyHash,
    ...POOL_V0_POST_PUBKEY_BIN,
  ]);
}

export function buildCauldronPoolV0ExchangeUnlockingBytecode(
  parameters: CauldronPoolParameters
): Uint8Array {
  const withdrawPublicKeyHash = ensureUint8Array(
    parameters.withdrawPublicKeyHash
  );
  assertWithdrawPublicKeyHash(withdrawPublicKeyHash);
  if (parameters.feeLevel !== undefined)
    return guanacoUnlock(withdrawPublicKeyHash, parameters.feeLevel);

  return Uint8Array.from([
    ...POOL_V0_PRE_PUBKEY_BIN,
    ...withdrawPublicKeyHash,
    ...POOL_V0_POST_PUBKEY_BIN,
  ]);
}

export function buildCauldronPoolV0WithdrawUnlockingBytecodePlaceholder(
  parameters: CauldronPoolParameters
): Uint8Array {
  return Uint8Array.from([
    0x41,
    ...new Uint8Array(65).fill(0),
    0x21,
    ...new Uint8Array(33).fill(0),
    ...buildCauldronPoolV0ExchangeUnlockingBytecode(parameters),
  ]);
}

export function getCauldronPoolV0WithdrawPublicKeyHash(
  redeemScript: Uint8Array
): Uint8Array | null {
  if (redeemScript.length !== POOL_V0_REDEEMSCRIPT_SIZE) return null;

  const pre = POOL_V0_PRE_PUBKEY_BIN.slice(1);
  if (
    binToHex(redeemScript.slice(0, pre.length)) !== binToHex(pre) ||
    binToHex(redeemScript.slice(pre.length + POOL_V0_PUBKEY_SIZE)) !==
      binToHex(POOL_V0_POST_PUBKEY_BIN)
  ) {
    return null;
  }

  return redeemScript.slice(pre.length, pre.length + POOL_V0_PUBKEY_SIZE);
}

export function extractCauldronPoolV0ParametersFromUnlockingBytecode(
  unlockingBytecode: Uint8Array
): ParsedCauldronUnlockingBytecode | null {
  if (unlockingBytecode.length < POOL_V0_UNLOCKING_SIZE) return null;

  // Guanaco v1 uses OP_PUSHDATA1 for its final redeem-script push.
  for (const feeLevel of guanacoBps.keys()) {
    const length = guanacoUnlock(new Uint8Array(20), feeLevel).length;
    const start = unlockingBytecode.length - length;
    if (start < 0 || unlockingBytecode[start] !== 0x4c) continue;
    const owner = unlockingBytecode.slice(start + 7, start + 27);
    const expected = guanacoUnlock(owner, feeLevel);
    if (expected.every((byte, i) => byte === unlockingBytecode[start + i])) {
      return {
        kind: start === 0 ? 'trade' : 'withdraw',
        parameters: { withdrawPublicKeyHash: owner, feeLevel },
      };
    }
  }

  const offset = unlockingBytecode.length - POOL_V0_UNLOCKING_SIZE;
  const pre = unlockingBytecode.slice(
    offset,
    offset + POOL_V0_PRE_PUBKEY_BIN.length
  );
  const post = unlockingBytecode.slice(
    offset + POOL_V0_PRE_PUBKEY_BIN.length + POOL_V0_PUBKEY_SIZE
  );

  if (
    binToHex(pre) !== binToHex(POOL_V0_PRE_PUBKEY_BIN) ||
    binToHex(post) !== binToHex(POOL_V0_POST_PUBKEY_BIN)
  ) {
    return null;
  }

  return {
    parameters: {
      withdrawPublicKeyHash: unlockingBytecode.slice(
        offset + POOL_V0_PRE_PUBKEY_BIN.length,
        offset + POOL_V0_PRE_PUBKEY_BIN.length + POOL_V0_PUBKEY_SIZE
      ),
    },
    kind: offset === 0 ? 'trade' : 'withdraw',
  };
}

export function buildCauldronPoolV0LockingBytecode(
  parameters: CauldronPoolParameters
): Uint8Array {
  const redeemScript = buildCauldronPoolV0RedeemScript(parameters);
  const payload = hash256(redeemScript);
  return Uint8Array.from([OP_HASH256, payload.length, ...payload, OP_EQUAL]);
}

export function isCauldronPoolV0LockingBytecode(
  lockingBytecode: Uint8Array,
  parameters: CauldronPoolParameters
): boolean {
  return (
    binToHex(lockingBytecode) ===
    binToHex(buildCauldronPoolV0LockingBytecode(parameters))
  );
}

export function tryParseCauldronPoolFromUtxo(
  candidate: CauldronPoolUtxoCandidate,
  parameters: CauldronPoolParameters
): CauldronPool | null {
  const lockingBytecode = ensureUint8Array(candidate.lockingBytecode);
  if (!isCauldronPoolV0LockingBytecode(lockingBytecode, parameters)) {
    return null;
  }

  const category = String(candidate.token?.category ?? '').trim();
  const rawSatoshis = candidate.amount ?? candidate.value;
  const rawTokenAmount = candidate.token?.amount;
  if (
    candidate.token?.nft ||
    !/^[0-9a-f]{64}$/i.test(category) ||
    !/^[0-9a-f]{64}$/i.test(candidate.tx_hash) ||
    !Number.isInteger(candidate.tx_pos) ||
    candidate.tx_pos < 0 ||
    candidate.tx_pos > 0xffffffff ||
    (typeof rawTokenAmount === 'number' &&
      !Number.isSafeInteger(rawTokenAmount)) ||
    (typeof rawSatoshis === 'number' && !Number.isSafeInteger(rawSatoshis))
  )
    return null;

  const tokenAmount = parseSatoshis(rawTokenAmount);
  const amountSatoshis = parseSatoshis(rawSatoshis);
  if (
    tokenAmount <= 0n ||
    tokenAmount > 0x7fffffffffffffffn ||
    amountSatoshis <= 0n ||
    amountSatoshis > 2100000000000000n
  )
    return null;

  return {
    version: parameters.feeLevel === undefined ? '0' : 'guanaco-v1',
    parameters,
    txHash: candidate.tx_hash,
    outputIndex: candidate.tx_pos,
    output: {
      amountSatoshis,
      tokenCategory: category,
      tokenAmount,
      lockingBytecode,
    },
  };
}
