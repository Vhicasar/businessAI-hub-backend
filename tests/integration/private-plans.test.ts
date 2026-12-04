import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/*
 * No real payment gateway, please.
 *
 * `src/shared/config/env.ts` does `import 'dotenv/config'`, so the suite picks
 * up the developer's .env — a live PAYSTACK_SECRET_KEY included. Without this
 * the checkout test below genuinely called Paystack and only failed because
 * the fixture's email was invalid. A disabled provider stops at
 * PAYMENTS_NOT_CONFIGURED, which is all this file needs: it proves checkout
 * accepted the plan and got as far as payment, rather than refusing it as a
 * plan this business cannot see.
 */
vi.mock('../../src/infrastructure/payments', () => ({
  getActivePaymentProvider: () => ({ name: 'paystack', enabled: false }),
  getChargeCurrencies: () => ['NGN', 'USD'],
}));

import { prismaUnscoped, disconnectDatabase } from '../../src/infrastructure/database/prisma';
import { billingService } from '../../src/application/billing/billing.service';
import { planAudienceService } from '../../src/application/billing/plan-audience.service';
import { HAS_TEST_DB, asTenant, createOrgFixture, resetDb } from './helpers';

/**
 * A private plan is a price negotiated with one business. The guarantee this
 * file exists to hold is that no other business can see it OR buy it — and
 * that the second half really is enforced, because a plan slug is guessable
 * and hiding a plan from a list protects nothing on its own.
 */
describe.skipIf(!HAS_TEST_DB)('private plans', () => {
  let granted: string;
  let other: string;

  beforeAll(async () => {
    await resetDb();
    granted = (await createOrgFixture('Granted')).org.id;
    other = (await createOrgFixture('Other')).org.id;

    // Priced in the orgs' own currency so no exchange-rate lookup is needed.
    const money = { currency: 'NGN', prices: { NGN: { monthly: 20_500, yearly: 196_800 } } };

    await prismaUnscoped.plan.create({
      data: {
        name: 'Growth', slug: 'growth', priceMonthly: 20_500, priceYearly: 196_800,
        ...money, features: [], isPublic: true, visibility: 'PUBLIC', position: 1,
      },
    });
    await prismaUnscoped.plan.create({
      data: {
        name: 'Acme Negotiated', slug: 'acme-negotiated', priceMonthly: 185_000, priceYearly: 1_776_000,
        currency: 'NGN', prices: { NGN: { monthly: 185_000, yearly: 1_776_000 } },
        // Self-serve on purpose: the granted business can just pay for it.
        features: [], isPublic: true, visibility: 'PRIVATE', position: 9,
      },
    });

    await planAudienceService.replace('acme-negotiated', {
      organizationIds: [granted],
      grantedBy: 'test-admin',
      note: 'Negotiated at the November review',
    });
  });

  afterAll(async () => {
    await disconnectDatabase();
  });

  it('is listed to the business it was granted to', async () => {
    const slugs = (await asTenant(granted, () => billingService.listPlans())).map((p) => p.slug);
    expect(slugs).toContain('acme-negotiated');
    expect(slugs).toContain('growth');
  });

  it('is invisible to every other business', async () => {
    const slugs = (await asTenant(other, () => billingService.listPlans())).map((p) => p.slug);
    expect(slugs).toContain('growth');
    expect(slugs).not.toContain('acme-negotiated');
  });

  it('cannot be bought by a business it was not granted to, even by slug', async () => {
    // The whole point: this org never saw the plan, but it could guess the
    // slug. A 404 is deliberate — a 403 would confirm the plan exists.
    await expect(
      asTenant(other, () => billingService.checkout({ planSlug: 'acme-negotiated', interval: 'MONTHLY' })),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('gets past the visibility gate for the business it was granted to', async () => {
    // The plan is accepted and checkout proceeds to payment, where the stubbed
    // provider is switched off. PAYMENTS_NOT_CONFIGURED rather than a 404 is
    // the whole point: the refusal is about payment setup, not about whether
    // this business may see the plan.
    const err = await asTenant(granted, () =>
      billingService.checkout({ planSlug: 'acme-negotiated', interval: 'MONTHLY' }),
    ).then(() => null, (e: unknown) => e as { statusCode?: number; code?: string });
    expect(err?.statusCode).not.toBe(404);
    expect(err?.code).toBe('PAYMENTS_NOT_CONFIGURED');
  });

  it('revoking hides it again and stops a new checkout', async () => {
    await planAudienceService.replace('acme-negotiated', { organizationIds: [], grantedBy: 'test-admin' });

    const slugs = (await asTenant(granted, () => billingService.listPlans())).map((p) => p.slug);
    expect(slugs).not.toContain('acme-negotiated');
    await expect(
      asTenant(granted, () => billingService.checkout({ planSlug: 'acme-negotiated', interval: 'MONTHLY' })),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('reports a grant on a public plan as having no effect', async () => {
    const result = await planAudienceService.replace('growth', {
      organizationIds: [granted], grantedBy: 'test-admin',
    });
    expect(result.effective).toBe(false);
    // Still listed to everyone, because visibility is what is consulted.
    const slugs = (await asTenant(other, () => billingService.listPlans())).map((p) => p.slug);
    expect(slugs).toContain('growth');
  });

  it('ignores organisation ids that no longer exist', async () => {
    const result = await planAudienceService.replace('acme-negotiated', {
      organizationIds: [granted, 'org_that_was_deleted'], grantedBy: 'test-admin',
    });
    expect(result.unknown).toEqual(['org_that_was_deleted']);
    expect(result.total).toBe(1);
  });
});
