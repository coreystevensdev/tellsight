import { describe, it, expect } from 'vitest';

import { PRO_PRICE_CENTS, PRO_PRICE_DISPLAY, formatPriceCents } from './index.js';

describe('formatPriceCents', () => {
  it('derives the displayed price from the integer Stripe charges', () => {
    expect(PRO_PRICE_DISPLAY).toBe(formatPriceCents(PRO_PRICE_CENTS));
    expect(PRO_PRICE_DISPLAY).toBe('$29.99');
  });

  it('drops the trailing zeros on a whole-dollar price', () => {
    expect(formatPriceCents(2900)).toBe('$29');
    expect(formatPriceCents(10_000)).toBe('$100');
  });

  it('pads a single-digit cents value instead of printing "$29.5"', () => {
    expect(formatPriceCents(2905)).toBe('$29.05');
  });
});
