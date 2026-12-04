import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/infrastructure/payments', () => ({
  getActivePaymentProvider: () => ({ name: 'paystack', enabled: false }),
  getChargeCurrencies: () => ['NGN', 'USD'],
}));

import { prismaUnscoped, disconnectDatabase } from '../../src/infrastructure/database/prisma';
import { syncPlansFromAdmin } from '../../src/application/billing/plan-sync';
import { HAS_TEST_DB, resetDb } from './helpers';

/**
 * Carrying an administrator's decisions from Vhicasar Admin into the product.
 *
 * The thing worth guarding here is the asymmetry: the admin owns prices,
 * limits and now which features a plan unlocks, but a plan it says nothing
 * about must keep what it has. A sync that "helpfully" filled in blanks would
 * strip entitlements from paying businesses every few minutes, which is how
 * this nearly went wrong — the admin's `features` field is marketing prose
 * ('20 AI responses/month'), not feature keys, so `capabilities` is read and
 * `features` is ignored.
 */

type AdminPlanPayload = Record<string, unknown>;

/** Stands in for the admin's authenticated pricing feed. */
function serveCatalog(plans: AdminPlanPayload[]) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(
    JSON.stringify({ success: true, data: plans }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )));
}

const basePlan = (over: AdminPlanPayload = {}): AdminPlanPayload => ({
  id: 'admin-cuid-1', name: 'Growth', slug: 'growth', description: 'Mid tier',
  priceMonthly: 20_500, priceYearly: 196_800, currency: 'NGN',
  prices: { NGN: { monthly: 20_500, yearly: 196_800 } },
  // Marketing bullets, exactly as the live admin holds them.
  features: ['3 users', '20 AI responses/month'],
  limits: {}, isPublic: true, visibility: 'PUBLIC', position: 2,
  ...over,
});

describe.skipIf(!HAS_TEST_DB)('plan sync: capabilities and limits', () => {
  beforeEach(async () => { await resetDb(); });
  afterEach(() => { vi.unstubAllGlobals(); });
  afterAll(async () => { await disconnectDatabase(); });

  it('takes the feature keys the admin ticked, and ignores the marketing bullets', async () => {
    serveCatalog([basePlan({ capabilities: ['inbox', 'catalog', 'website_publish'] })]);
    expect(await syncPlansFromAdmin()).toEqual({ synced: 1 });

    const plan = await prismaUnscoped.plan.findUnique({ where: { slug: 'growth' } });
    expect(plan?.features).toEqual(['inbox', 'catalog', 'website_publish']);
  });

  it('drops a feature key this deployment does not have rather than storing it', async () => {
    serveCatalog([basePlan({ capabilities: ['inbox', 'teleportation', 'catalog'] })]);
    await syncPlansFromAdmin();

    const plan = await prismaUnscoped.plan.findUnique({ where: { slug: 'growth' } });
    expect(plan?.features).toEqual(['inbox', 'catalog']);
  });

  it('keeps a plan’s existing features when the admin ticked nothing', async () => {
    serveCatalog([basePlan({ capabilities: ['inbox', 'ai_insights'] })]);
    await syncPlansFromAdmin();

    // Now the admin sends no capabilities at all — the known-slug default
    // applies rather than an empty list, so nobody loses access.
    serveCatalog([basePlan({ capabilities: [] })]);
    await syncPlansFromAdmin();

    const plan = await prismaUnscoped.plan.findUnique({ where: { slug: 'growth' } });
    expect(plan?.features).not.toEqual([]);
    expect(plan?.features).toContain('inbox');
  });

  it('leaves features untouched for a slug it has no defaults for', async () => {
    serveCatalog([basePlan({ slug: 'acme-negotiated', name: 'Acme Negotiated', capabilities: ['inbox', 'crm'] })]);
    await syncPlansFromAdmin();
    expect((await prismaUnscoped.plan.findUnique({ where: { slug: 'acme-negotiated' } }))?.features)
      .toEqual(['inbox', 'crm']);

    serveCatalog([basePlan({ slug: 'acme-negotiated', name: 'Acme Negotiated' })]);
    await syncPlansFromAdmin();
    // No capabilities and no built-in defaults for this slug: what was agreed
    // stands. A private plan would otherwise sync itself down to nothing.
    expect((await prismaUnscoped.plan.findUnique({ where: { slug: 'acme-negotiated' } }))?.features)
      .toEqual(['inbox', 'crm']);
  });

  it('applies the product and branch caps the admin set', async () => {
    serveCatalog([basePlan({ limits: { users: 3, products: 50, branches: 2 } })]);
    await syncPlansFromAdmin();

    const plan = await prismaUnscoped.plan.findUnique({ where: { slug: 'growth' } });
    expect(plan?.maxProducts).toBe(50);
    expect(plan?.maxBranches).toBe(2);
    expect(plan?.maxUsers).toBe(3);
  });

  it('reads null as unlimited, but an absent key as "leave it alone"', async () => {
    serveCatalog([basePlan({ limits: { products: 50 } })]);
    await syncPlansFromAdmin();
    expect((await prismaUnscoped.plan.findUnique({ where: { slug: 'growth' } }))?.maxProducts).toBe(50);

    // Explicitly unlimited.
    serveCatalog([basePlan({ limits: { products: null } })]);
    await syncPlansFromAdmin();
    expect((await prismaUnscoped.plan.findUnique({ where: { slug: 'growth' } }))?.maxProducts).toBeNull();

    serveCatalog([basePlan({ limits: { products: 50 } })]);
    await syncPlansFromAdmin();

    // Admin says nothing about products: the cap must survive, not reset to
    // unlimited. This is the case that would quietly give away the limit.
    serveCatalog([basePlan({ limits: { users: 3 } })]);
    await syncPlansFromAdmin();
    expect((await prismaUnscoped.plan.findUnique({ where: { slug: 'growth' } }))?.maxProducts).toBe(50);
  });

  it('carries a private plan’s visibility through', async () => {
    serveCatalog([basePlan({ slug: 'acme-negotiated', name: 'Acme Negotiated', visibility: 'PRIVATE' })]);
    await syncPlansFromAdmin();
    expect((await prismaUnscoped.plan.findUnique({ where: { slug: 'acme-negotiated' } }))?.visibility)
      .toBe('PRIVATE');
  });
});
