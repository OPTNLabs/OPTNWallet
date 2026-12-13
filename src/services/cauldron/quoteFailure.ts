export type CauldronQuoteFailureKind =
  | 'minimum'
  | 'market-changed'
  | 'no-route'
  | 'no-confirmed-pools'
  | 'rate-limited'
  | 'generic';

export function classifyCauldronQuoteFailure(message: string): {
  kind: CauldronQuoteFailureKind;
  message: string;
} {
  const lower = message.toLowerCase();
  if (lower.includes('below the current minimum routable market size')) {
    return { kind: 'minimum', message };
  }
  if (lower.includes('changed on chain before this quote could be built')) {
    return { kind: 'market-changed', message };
  }
  if (
    /no (?:dex|swap|cauldron) quote is currently available for that amount/.test(
      lower
    )
  ) {
    return { kind: 'no-route', message };
  }
  if (
    /no executable (?:dex|cauldron) pools are currently confirmed on chain/.test(
      lower
    ) ||
    lower.includes('no current pool outpoints could be confirmed')
  ) {
    return { kind: 'no-confirmed-pools', message };
  }
  if (lower.includes('rate limit')) {
    return { kind: 'rate-limited', message };
  }
  return { kind: 'generic', message };
}
