// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useSimpleSendViewModel } from '../useSimpleSendViewModel';

const params = {
  currentNetwork: 'chipnet',
  categories: [],
  tokenMeta: {},
  selectedForTx: [],
  review: null,
  assetType: 'ft' as const,
  recipient: 'a-destination',
  amountBch: '',
  selectedCategory: 'ab'.repeat(32),
  amountToken: '1',
  selectedTokenDecimals: 0,
  tokenOutputMinSats: 651,
};

describe('useSimpleSendViewModel token output value', () => {
  it('treats an empty field as the computed minimum', () => {
    const { result } = renderHook(() =>
      useSimpleSendViewModel({ ...params, tokenOutputBch: '' })
    );
    expect(result.current.canReview).toBe(true);
  });

  it('rejects a typed value below the computed minimum', () => {
    const { result } = renderHook(() =>
      useSimpleSendViewModel({ ...params, tokenOutputBch: '0.00000100' })
    );
    expect(result.current.canReview).toBe(false);
  });

  it('keeps the fungible minimum blocking', () => {
    const { result } = renderHook(() =>
      useSimpleSendViewModel({
        ...params,
        tokenOutputMinSats: 1035,
        tokenOutputBch: '0.00000800',
      })
    );
    expect(result.current.canReview).toBe(false);
  });

  it('treats the NFT preview minimum as advisory', () => {
    const { result } = renderHook(() =>
      useSimpleSendViewModel({
        ...params,
        assetType: 'nft',
        tokenOutputMinSats: 1035,
        tokenOutputBch: '0.00000800',
      })
    );
    expect(result.current.canReview).toBe(true);
  });

  it('lets an NFT send review with a blank token output field', () => {
    const { result } = renderHook(() =>
      useSimpleSendViewModel({
        ...params,
        assetType: 'nft',
        tokenOutputMinSats: 1035,
        tokenOutputBch: '',
      })
    );
    expect(result.current.canReview).toBe(true);
  });

  it('accepts a typed value at or above the computed minimum', () => {
    const { result } = renderHook(() =>
      useSimpleSendViewModel({ ...params, tokenOutputBch: '0.00000651' })
    );
    expect(result.current.canReview).toBe(true);
  });
});
