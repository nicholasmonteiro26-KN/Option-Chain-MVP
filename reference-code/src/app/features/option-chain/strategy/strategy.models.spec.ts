import {
  DEFAULT_PROTECTION, isRetryable, isSendable, protectedPrice, readProtection, resultText, validProtection,
} from './strategy.models';

describe('an unconfirmed leg (no reply when placing: the order may exist)', () => {
  const unconfirmed = { status: 'unconfirmed' as const, reason: 'No reply' };
  it('is never sent again by Retry failed legs or Execute all', () => {
    expect(isRetryable({ result: unconfirmed })).toBe(false);
    expect(isSendable({ included: true, result: unconfirmed })).toBe(false);
    expect(isRetryable({ result: { status: 'rejected', reason: 'RMS' } })).toBe(true); // a definite rejection still is
  });
  it('reads "Not confirmed: <reason>"', () => {
    expect(resultText(unconfirmed)).toBe('Not confirmed: No reply');
  });
});

describe('protectedPrice (market orders go out as limit orders with market protection)', () => {
  it('a buy: LTP × (1 + p%), rounded up to the tick', () => {
    expect(protectedPrice('B', 150, 5, 0.05)).toBe(157.5);
    expect(protectedPrice('B', 150.1, 5, 0.05)).toBe(157.65); // 157.605 → up to 157.65
  });

  it('a sell: LTP × (1 − p%), rounded down to the tick', () => {
    expect(protectedPrice('S', 150, 5, 0.05)).toBe(142.5);
    expect(protectedPrice('S', 150.1, 5, 0.05)).toBe(142.55); // 142.595 → down to 142.55
  });

  it('a sell never goes below one tick', () => {
    expect(protectedPrice('S', 0.05, 50, 0.05)).toBe(0.05);
    expect(protectedPrice('S', 0.1, 100, 0.05)).toBe(0.05);
  });

  it('an exact multiple stays put despite floating point', () => {
    expect(protectedPrice('B', 100, 10, 0.05)).toBe(110);
    expect(protectedPrice('S', 100, 10, 0.05)).toBe(90);
  });

  it('no price yet → 0', () => {
    expect(protectedPrice('B', 0, 5, 0.05)).toBe(0);
  });
});

describe('validProtection / readProtection', () => {
  it('a whole number from 1 to 100', () => {
    expect(validProtection(1)).toBe(true);
    expect(validProtection(100)).toBe(true);
    expect(validProtection(0)).toBe(false);
    expect(validProtection(101)).toBe(false);
    expect(validProtection(2.5)).toBe(false);
    expect(validProtection(NaN)).toBe(false);
  });

  it('the platform order window\'s saved value, else 5', () => {
    expect(DEFAULT_PROTECTION).toBe(5);
    expect(readProtection('7')).toBe(7);
    expect(readProtection(null)).toBe(5);
    expect(readProtection('abc')).toBe(5);
    expect(readProtection('0')).toBe(5);
    expect(readProtection('3.5')).toBe(5);
  });
});
