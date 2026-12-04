import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/infrastructure/payments', () => ({
  getActivePaymentProvider: () => ({ name: 'paystack', enabled: false }),
  getChargeCurrencies: () => ['NGN', 'USD'],
}));

import { prismaUnscoped, disconnectDatabase } from '../../src/infrastructure/database/prisma';
import { syncPlansFromAdmin } from '../../src/application/billing/plan-sync';
import { planAssignmentService } from '../../src/application/billing/plan-assignment.service';
import { resolveEntitlements } from '../../src/application/billing/entitlements';
import { HAS_TEST_DB, createOrgFixture, resetDb } from './helpers';

/**
 * Raising a product cap, end to end from the admin.
 *
 * This is the behaviour behind "I created a custom plan and it still says 50
 * products". Two separate things have to happen and only one of them is
 * obvious: the admin's `products` limit has to reach the product at all, and
 * a business already subscribed has to be moved onto the version that carries
 * the new cap. Versioning is deliberate — it stops an admin edit silently
 * re-pricing and re-limiting live subscribers — but it means the plan edit
 * alone changes nothing for the customer who complained.
 */
function serveCatalog(plans: Array<Record<string, unknown>>) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(
    JSON.stringify({ success: true, data: plans }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )));
}

const adminPlan = (limits: Record<string, number | null>): Record<string, unknown> => ({
  id: 'admin-1', name: 'Custom Starter', slug: 'custom-starter', description: 'Negotiated',
  priceMonthly: 5_000, priceYearly: 50_000, currency: 'NGN',
  prices: { NGN: { monthly: 5_000, yearly: 50_000 } },
  features: ['Marketing bullet'], capabilities: ['inbox', 'catalog'],
  limits, isPublic: true, visibility: 'PUBLIC', position: 5,
});

describe.skipIf(!HAS_TEST_DB)('raising a plan limit', () => {
  let orgId: string;

  beforeEach(async () => {
    await resetDb();
    orgId = (await createOrgFixture('Acme')).org.id;
  });

  afterAll(async () => { await disconnectDatabase(); });

  it('carries the admin’s product cap to a newly assigned business', async () => {
    serveCatalog([adminPlan({ users: 3, products: 50 })]);
    await syncPlansFromAdmin();
    await planAssignmentService.assign(orgId, {
      planSlug: 'custom-starter', interval: 'MONTHLY', reason: 'Negotiated',
      assignedBy: 'admin', grantAudience: true,
    });
    expect((await resolveEntitlements(orgId)).limits.maxProducts).toBe(50);
  });

  it('does NOT change an existing subscriber when the admin raises the cap', async () => {
    serveCatalog([adminPlan({ users: 3, products: 50 })]);
    await syncPlansFromAdmin();
    await planAssignmentService.assign(orgId, {
      planSlug: 'custom-starter', interval: 'MONTHLY', reason: 'Negotiated',
      assignedBy: 'admin', grantAudience: true,
    });

    // The admin raises it to 500 and the catalog syncs.
    serveCatalog([adminPlan({ users: 3, products: 500 })]);
    await syncPlansFromAdmin();

    // The plan row carries the new cap...
    const planRow = await prismaUnscoped.plan.findUnique({ where: { slug: 'custom-starter' } });
    expect(planRow?.maxProducts).toBe(500);

    // ...and a new version exists for it.
    const versions = await prismaUnscoped.planVersion.count({ where: { planId: planRow!.id } });
    expect(versions).toBeGreaterThan(1);

    // But the business is pinned to the version it subscribed on, so it still
    // sees 50. This is the whole complaint, and it is deliberate.
    expect((await resolveEntitlements(orgId)).limits.maxProducts).toBe(50);
  });

  it('applies the new cap once the business is put on the plan again', async () => {
    serveCatalog([adminPlan({ users: 3, products: 50 })]);
    await syncPlansFromAdmin();
    await planAssignmentService.assign(orgId, {
      planSlug: 'custom-starter', interval: 'MONTHLY', reason: 'Negotiated',
      assignedBy: 'admin', grantAudience: true,
    });
    serveCatalog([adminPlan({ users: 3, products: 500 })]);
    await syncPlansFromAdmin();

    // Assigning pins to whatever version is current, which is the remedy an
    // operator has without going near the migration tooling.
    await planAssignmentService.assign(orgId, {
      planSlug: 'custom-starter', interval: 'MONTHLY', reason: 'Raised cap per contract',
      assignedBy: 'admin', grantAudience: true,
    });
    expect((await resolveEntitlements(orgId)).limits.maxProducts).toBe(500);
  });

  it('lets a per-business override lift the cap without touching the plan', async () => {
    serveCatalog([adminPlan({ users: 3, products: 50 })]);
    await syncPlansFromAdmin();
    await planAssignmentService.assign(orgId, {
      planSlug: 'custom-starter', interval: 'MONTHLY', reason: 'Negotiated',
      assignedBy: 'admin', grantAudience: true,
    });

    // What the admin's "Access" dialog writes: a temporary, expiring override.
    const org = await prismaUnscoped.organization.findUniqueOrThrow({
      where: { id: orgId }, select: { settings: true },
    });
    const settings = (org.settings ?? {}) as Record<string, unknown>;
    await prismaUnscoped.organization.update({
      where: { id: orgId },
      data: {
        settings: {
          ...settings,
          platformEntitlements: {
            limits: { maxProducts: 500 },
            reason: 'Raised while the contract is signed',
            setBy: 'admin', setAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
          },
        },
      },
    });
    expect((await resolveEntitlements(orgId)).limits.maxProducts).toBe(500);
  });

  /*
   * The one case where a plan edit DOES reach a live subscriber: a
   * subscription with no version pinned at all. `resolveEntitlements` falls
   * back to the plan row for those, so they track the plan rather than a
   * snapshot of it. Worth pinning down, because it means the answer to "will
   * my existing subscribers get this?" is different for them.
   */
  it('DOES reach a subscriber whose subscription has no version pinned', async () => {
    serveCatalog([adminPlan({ users: 3, products: 50 })]);
    await syncPlansFromAdmin();
    await planAssignmentService.assign(orgId, {
      planSlug: 'custom-starter', interval: 'MONTHLY', reason: 'Negotiated',
      assignedBy: 'admin', grantAudience: true,
    });

    // Unpin it, the state a subscription created before versioning would be in.
    await prismaUnscoped.subscription.updateMany({
      where: { organizationId: orgId },
      data: { planVersionId: null },
    });
    expect((await resolveEntitlements(orgId)).limits.maxProducts).toBe(50);

    serveCatalog([adminPlan({ users: 3, products: 500 })]);
    await syncPlansFromAdmin();

    // No migration, no reassignment — the plan edit alone moved it.
    expect((await resolveEntitlements(orgId)).limits.maxProducts).toBe(500);
  });

  it('leaves the cap alone when the admin says nothing about products', async () => {
    serveCatalog([adminPlan({ users: 3, products: 50 })]);
    await syncPlansFromAdmin();
    // A plan saved without touching the Products box must not become unlimited.
    serveCatalog([adminPlan({ users: 3 })]);
    await syncPlansFromAdmin();
    expect((await prismaUnscoped.plan.findUnique({ where: { slug: 'custom-starter' } }))?.maxProducts).toBe(50);
  });
});
