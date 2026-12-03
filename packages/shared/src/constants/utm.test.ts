import { describe, it, expect } from 'vitest';

import { ALERT_RULE_KINDS } from '../schemas/alert-rules.js';
import { DIGEST_UTM_PARAMS, buildAlertUtmParams } from './utm.js';

describe('email link UTM params', () => {
  it('tags every digest link with the one static campaign', () => {
    expect(DIGEST_UTM_PARAMS).toEqual({
      utm_source: 'digest',
      utm_medium: 'email',
      utm_campaign: 'weekly-digest',
    });
  });

  it('gives each rule kind its own campaign under a source of its own', () => {
    const params = buildAlertUtmParams('margin_drops');

    expect(params.utm_campaign).toBe('alert-margin_drops');
    expect(params.utm_source).toBe('alert');
    expect(params.utm_source).not.toBe(DIGEST_UTM_PARAMS.utm_source);
  });

  // send.ts feeds these to URLSearchParams, which would quietly percent-encode a
  // rule kind with a space in it and hand analytics "alert-cash%20burn".
  it('builds a campaign for every rule kind that needs no URL encoding', () => {
    for (const kind of ALERT_RULE_KINDS) {
      const campaign = buildAlertUtmParams(kind).utm_campaign;

      expect(campaign).toBe(`alert-${kind}`);
      expect(encodeURIComponent(campaign)).toBe(campaign);
    }
  });
});
