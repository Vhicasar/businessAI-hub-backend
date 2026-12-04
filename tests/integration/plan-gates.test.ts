import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/infrastructure/payments', () => ({
  getActivePaymentProvider: () => ({ name: 'paystack', enabled: false }),
  getChargeCurrencies: () => ['NGN', 'USD'],
}));

import type { NextFunction, Request, Response } from 'express';
import { prismaUnscoped, disconnectDatabase } from '../../src/infrastructure/database/prisma';
import { planAssignmentService } from '../../src/application/billing/plan-assignment.service';
import { enforceLimit, requireFeature } from '../../src/presentation/http/middleware/plan-guard';
import { siteBuilderService } from '../../src/application/sites/site-builder.service';
import { HAS_TEST_DB, asTenant, createOrgFixture, resetDb } from './helpers';

/**
 * The upgrade gates an administrator sets from Vhicasar Admin.
 *
 * These exercise the middleware against a real plan and a real organisation,
 * so a plan whose capability list omits a feature genuinely refuses the
 * request — the point being that hiding a button in the web app is not a gate,
 * and the only thing worth testing is the server's answer.
 */

/** Runs a guard the way express would and reports what it called next with. */
function runGuard(
  guard: ReturnType<typeof requireFeature>,
  organizationId: string,
): Promise<{ allowed: boolean; error?: { code?: string; statusCode?: number } }> {
  return new Promise((resolve, reject) => {
    const req = { auth: { organizationId } } as unknown as Request;
    const next = ((err?: unknown) => {
      if (!err) { resolve({ allowed: true }); return; }
      if (err instanceof Error) {
        resolve({ allowed: false, error: err as { code?: string; statusCode?: number } });
        return;
      }
      reject(new Error('next() called with a non-error'));
    }) as NextFunction;
    try { void guard(req, {} as Response, next); } catch (e) { reject(e as Error); }
  });
}

describe.skipIf(!HAS_TEST_DB)('plan gates', () => {
  let orgId: string;

  beforeEach(async () => {
    await resetDb();
    orgId = (await createOrgFixture('Acme')).org.id;
    const money = { currency: 'NGN', prices: { NGN: { monthly: 1000, yearly: 10_000 } } };
    // Deliberately missing website_publish and ai_insights, and capped at
    // two products — the three things an administrator can now put behind an
    // upgrade from the admin's plan editor.
    await prismaUnscoped.plan.create({
      data: {
        name: 'Starter', slug: 'starter', priceMonthly: 1000, priceYearly: 10_000, ...money,
        features: ['inbox', 'catalog', 'orders'], maxProducts: 2,
        isPublic: true, visibility: 'PUBLIC', position: 1,
      },
    });
    await prismaUnscoped.plan.create({
      data: {
        name: 'Growth', slug: 'growth', priceMonthly: 20_500, priceYearly: 196_800,
        currency: 'NGN', prices: { NGN: { monthly: 20_500, yearly: 196_800 } },
        features: ['inbox', 'catalog', 'orders', 'ai_insights', 'website_publish'],
        maxProducts: null, isPublic: true, visibility: 'PUBLIC', position: 2,
      },
    });
  });

  afterAll(async () => { await disconnectDatabase(); });

  const onPlan = (slug: string) => planAssignmentService.assign(orgId, {
    planSlug: slug, interval: 'MONTHLY', reason: 'Test fixture',
    assignedBy: 'test', grantAudience: true,
  });

  /** A site with a homepage, which is the other precondition for publishing. */
  async function seedSite() {
    await prismaUnscoped.domainDeploymentConfig.create({
      data: { name: 'Test hosting', baseDomain: 'sites.test', cnameTarget: 'edge.sites.test', isActive: true },
    });
    const site = await prismaUnscoped.site.create({ data: { organizationId: orgId, name: 'Acme site' } });
    await prismaUnscoped.sitePage.create({
      data: { organizationId: orgId, siteId: site.id, title: 'Home', slug: 'home', isHome: true },
    });
    return site.id;
  }

  it('refuses taking a website live on a plan without it', async () => {
    await onPlan('starter');
    const siteId = await seedSite();
    await expect(asTenant(orgId, () => siteBuilderService.publish(siteId, 'acme')))
      .rejects.toMatchObject({ code: 'PLAN_UPGRADE_REQUIRED', statusCode: 402 });

    const after = await prismaUnscoped.site.findUnique({ where: { id: siteId } });
    expect(after?.publishedAt).toBeNull();
    expect(after?.status).toBe('DRAFT');
  });

  it('allows taking a website live once the plan includes it', async () => {
    await onPlan('growth');
    const siteId = await seedSite();
    await asTenant(orgId, () => siteBuilderService.publish(siteId, 'acme'));

    const after = await prismaUnscoped.site.findUnique({ where: { id: siteId } });
    expect(after?.status).toBe('PUBLISHED');
    expect(after?.subdomain).toBe('acme');
  });

  it('still lets a business that bought the add-on publish without the plan', async () => {
    await onPlan('starter');
    const siteId = await seedSite();
    // The add-on is the second of the three ways to earn publishing; a gate
    // that only read the plan would refuse somebody who had paid for this.
    // Written as the purchase row the checkout creates, which is what
    // resolveEntitlements reads.
    await prismaUnscoped.addOnPurchase.create({
      data: {
        organizationId: orgId, addOnId: 'website_subdomain', title: 'Website Subdomain',
        billingType: 'MONTHLY', amount: 1, currency: 'USD',
        entitlements: { features: ['website_subdomain'] },
      },
    });
    await asTenant(orgId, () => siteBuilderService.publish(siteId, 'acme'));
    expect((await prismaUnscoped.site.findUnique({ where: { id: siteId } }))?.status).toBe('PUBLISHED');
  });

  it('keeps publishing for a paid plan that has no capabilities configured', async () => {
    // A negotiated plan nobody has ticked boxes for. Refusing here would take
    // publishing away because of a setting that did not exist yesterday.
    await prismaUnscoped.plan.create({
      data: {
        name: 'Acme Negotiated', slug: 'acme-negotiated', priceMonthly: 185_000, priceYearly: 1_776_000,
        currency: 'NGN', prices: { NGN: { monthly: 185_000, yearly: 1_776_000 } },
        features: [], isPublic: true, visibility: 'PUBLIC', position: 9,
      },
    });
    await onPlan('acme-negotiated');
    const siteId = await seedSite();
    await asTenant(orgId, () => siteBuilderService.publish(siteId, 'acme'));
    expect((await prismaUnscoped.site.findUnique({ where: { id: siteId } }))?.status).toBe('PUBLISHED');
  });

  it('refuses AI insights on a plan without it, and allows it on one with it', async () => {
    await onPlan('starter');
    const refused = await runGuard(requireFeature('ai_insights'), orgId);
    expect(refused.error).toMatchObject({ code: 'FEATURE_NOT_IN_PLAN', statusCode: 403 });

    await onPlan('growth');
    expect(await runGuard(requireFeature('ai_insights'), orgId)).toEqual({ allowed: true });
  });

  it('stops product creation at the plan’s cap, counting only live products', async () => {
    await onPlan('starter');
    const product = (n: number) => prismaUnscoped.product.create({
      data: { organizationId: orgId, name: `Thing ${n}`, slug: `thing-${n}` },
    });

    await product(1);
    expect(await runGuard(enforceLimit('products'), orgId)).toEqual({ allowed: true });

    const second = await product(2);
    const atCap = await runGuard(enforceLimit('products'), orgId);
    expect(atCap.allowed).toBe(false);
    expect(atCap.error).toMatchObject({ code: 'PLAN_LIMIT_REACHED', statusCode: 402 });

    // Deleting one frees the slot — the cap counts what exists, not what ever did.
    await prismaUnscoped.product.update({ where: { id: second.id }, data: { deletedAt: new Date() } });
    expect(await runGuard(enforceLimit('products'), orgId)).toEqual({ allowed: true });
  });

  it('lifts the product cap when the plan says unlimited', async () => {
    await onPlan('growth');
    for (let n = 1; n <= 3; n += 1) {
      await prismaUnscoped.product.create({
        data: { organizationId: orgId, name: `Thing ${n}`, slug: `thing-${n}` },
      });
    }
    expect(await runGuard(enforceLimit('products'), orgId)).toEqual({ allowed: true });
  });

  it('refuses a request with no organisation at all', async () => {
    const result = await new Promise<{ allowed: boolean; error?: { statusCode?: number } }>((resolve) => {
      const next = ((err?: unknown) => resolve(
        err ? { allowed: false, error: err as { statusCode?: number } } : { allowed: true },
      )) as NextFunction;
      void requireFeature('website_publish')({ auth: undefined } as unknown as Request, {} as Response, next);
    });
    expect(result.allowed).toBe(false);
    expect(result.error).toMatchObject({ statusCode: 403 });
  });
});
