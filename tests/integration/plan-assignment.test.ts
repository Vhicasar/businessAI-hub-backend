import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * Assignment never charges anybody — `amount: 0` keeps the gateway out of it.
 * The stub is here so that if that ever stops being true, this file fails
 * loudly instead of quietly reaching a live Paystack with the developer's own
 * key (env.ts does `import 'dotenv/config'`).
 */
vi.mock('../../src/infrastructure/payments', () => ({
  getActivePaymentProvider: () => ({ name: 'paystack', enabled: false }),
  getChargeCurrencies: () => ['NGN', 'USD'],
}));

import { prismaUnscoped, disconnectDatabase } from '../../src/infrastructure/database/prisma';
import { planAssignmentService } from '../../src/application/billing/plan-assignment.service';
import { billingService } from '../../src/application/billing/billing.service';
import { HAS_TEST_DB, asTenant, createOrgFixture, resetDb } from './helpers';

/**
 * Putting a business on a plan by decision rather than by checkout.
 *
 * What matters here is that the result is a real subscription the business's
 * own billing page agrees with — not an override that expires — and that a
 * private plan assignment also makes the plan visible to them, so they are
 * never subscribed to something they cannot see.
 */
describe.skipIf(!HAS_TEST_DB)('plan assignment', () => {
  let orgId: string;

  beforeEach(async () => {
    await resetDb();
    orgId = (await createOrgFixture('Acme')).org.id;
    const money = { currency: 'NGN', prices: { NGN: { monthly: 20_500, yearly: 196_800 } } };
    await prismaUnscoped.plan.create({
      data: {
        name: 'Growth', slug: 'growth', priceMonthly: 20_500, priceYearly: 196_800,
        ...money, features: ['inbox', 'catalog'], isPublic: true, visibility: 'PUBLIC', position: 1,
      },
    });
    await prismaUnscoped.plan.create({
      data: {
        name: 'Acme Negotiated', slug: 'acme-negotiated', priceMonthly: 185_000, priceYearly: 1_776_000,
        currency: 'NGN', prices: { NGN: { monthly: 185_000, yearly: 1_776_000 } },
        features: ['inbox', 'catalog', 'ai_insights', 'website_publish'],
        isPublic: true, visibility: 'PRIVATE', position: 9,
      },
    });
    await prismaUnscoped.plan.create({
      data: {
        name: 'Retired', slug: 'retired', priceMonthly: 0, priceYearly: 0, currency: 'NGN',
        features: [], isPublic: true, visibility: 'PUBLIC', isActive: false, position: 99,
      },
    });
  });

  afterAll(async () => { await disconnectDatabase(); });

  it('writes a real subscription the business can see on their own billing page', async () => {
    const result = await planAssignmentService.assign(orgId, {
      planSlug: 'growth', interval: 'MONTHLY', reason: 'Invoiced annually offline',
      assignedBy: 'admin-user-1', grantAudience: true,
    });

    expect(result.subscription.status).toBe('ACTIVE');
    expect(result.plan.slug).toBe('growth');

    // The business's own billing page, built by the product through the
    // tenant-scoped client — not the row we just wrote read back.
    const summary = await asTenant(orgId, () => billingService.getSummary());
    expect(summary.plan.slug).toBe('growth');
    expect(summary.status).toBe('ACTIVE');
  });

  it('charges nothing and records no payment', async () => {
    await planAssignmentService.assign(orgId, {
      planSlug: 'growth', interval: 'YEARLY', reason: 'Signed contract',
      assignedBy: 'admin-user-1', grantAudience: true,
    });
    const sub = await prismaUnscoped.subscription.findFirst({ where: { organizationId: orgId } });
    // No gateway involvement at all: `activate` only stamps a provider and
    // writes a billing record when an amount was actually charged.
    expect(sub?.provider ?? null).toBeNull();
    expect(sub?.providerCustomerCode ?? null).toBeNull();
    expect(sub?.providerSubscriptionCode ?? null).toBeNull();
    // Nothing on their billing history, because nothing was invoiced here.
    expect(await prismaUnscoped.billingRecord.count({ where: { subscriptionId: sub!.id } })).toBe(0);
    expect(await asTenant(orgId, () => billingService.history())).toEqual([]);
  });

  it('grants sight of a private plan as part of the assignment', async () => {
    const result = await planAssignmentService.assign(orgId, {
      planSlug: 'acme-negotiated', interval: 'YEARLY', reason: 'Negotiated at the November review',
      assignedBy: 'admin-user-1', grantAudience: true,
    });
    expect(result.audienceGranted).toBe(true);

    // The decisive check: it is on THEIR list of plans, so they can renew it.
    const plans = await asTenant(orgId, () => billingService.listPlans());
    expect(plans.map((p) => p.slug)).toContain('acme-negotiated');
  });

  it('refuses to put a business on a private plan it cannot see, rather than doing it silently', async () => {
    await expect(planAssignmentService.assign(orgId, {
      planSlug: 'acme-negotiated', interval: 'MONTHLY', reason: 'No audience grant wanted',
      assignedBy: 'admin-user-1', grantAudience: false,
    })).rejects.toMatchObject({ code: 'NOT_IN_PLAN_AUDIENCE', statusCode: 409 });

    // Nothing half-applied.
    expect(await prismaUnscoped.subscription.count({ where: { organizationId: orgId } })).toBe(0);
    expect(await prismaUnscoped.planAudience.count({ where: { organizationId: orgId } })).toBe(0);
  });

  it('honours an agreed end date instead of the interval', async () => {
    const endsAt = new Date('2027-06-30T23:59:59.000Z');
    const result = await planAssignmentService.assign(orgId, {
      planSlug: 'growth', interval: 'MONTHLY', reason: 'Runs to the end of the fiscal year',
      assignedBy: 'admin-user-1', endsAt, grantAudience: true,
    });
    expect(new Date(result.subscription.currentPeriodEnd).toISOString()).toBe(endsAt.toISOString());
  });

  it('says the catalog has not synced rather than 404 for an unknown slug', async () => {
    await expect(planAssignmentService.assign(orgId, {
      planSlug: 'not-synced-yet', interval: 'MONTHLY', reason: 'Typo or unsynced',
      assignedBy: 'admin-user-1', grantAudience: true,
    })).rejects.toMatchObject({ code: 'PLAN_NOT_SYNCED', statusCode: 409 });
  });

  it('refuses an inactive plan', async () => {
    await expect(planAssignmentService.assign(orgId, {
      planSlug: 'retired', interval: 'MONTHLY', reason: 'Should not be possible',
      assignedBy: 'admin-user-1', grantAudience: true,
    })).rejects.toMatchObject({ code: 'PLAN_INACTIVE', statusCode: 409 });
  });

  it('refuses a deleted organisation', async () => {
    await prismaUnscoped.organization.update({ where: { id: orgId }, data: { deletedAt: new Date() } });
    await expect(planAssignmentService.assign(orgId, {
      planSlug: 'growth', interval: 'MONTHLY', reason: 'Should not be possible',
      assignedBy: 'admin-user-1', grantAudience: true,
    })).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });
  });

  it('gives the assigned plan’s entitlements, not the previous plan’s', async () => {
    await planAssignmentService.assign(orgId, {
      planSlug: 'growth', interval: 'MONTHLY', reason: 'Starting point',
      assignedBy: 'admin-user-1', grantAudience: true,
    });
    await planAssignmentService.assign(orgId, {
      planSlug: 'acme-negotiated', interval: 'YEARLY', reason: 'Upgraded on contract',
      assignedBy: 'admin-user-1', grantAudience: true,
    });

    const summary = await asTenant(orgId, () => billingService.getSummary());
    expect(summary.plan.slug).toBe('acme-negotiated');
    expect(summary.features).toContain('ai_insights');
    expect(summary.features).toContain('website_publish');
  });
});
