import { randomUUID } from 'crypto';
import { prismaUnscoped } from '../../src/infrastructure/database/prisma';
import { requestContext, type RequestContext } from '../../src/shared/context';

export const HAS_TEST_DB = Boolean(process.env.TEST_DATABASE_URL);

/** Truncates all app tables (keeps the schema + migration history). */
export async function resetDb(): Promise<void> {
  const tables = await prismaUnscoped.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename NOT LIKE '_prisma%'
  `;
  const list = tables.map((t) => `"${t.tablename}"`).join(', ');
  if (list.length > 0) {
    await prismaUnscoped.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
  }
}

/**
 * Runs a function inside a tenant-bound request context.
 *
 * The `async () => await fn()` is load-bearing, not decoration. Prisma's client
 * methods return a LAZY promise: nothing executes, and the tenant extension's
 * hook does not run, until something calls `.then()` on it. Returning `fn()`
 * straight out of `requestContext.run` meant that `.then()` happened after
 * `run` had already returned — outside the AsyncLocalStorage context — so
 * `currentOrgId()` saw `undefined` and every query ran UNSCOPED.
 *
 * That is why `asTenant(org, () => prisma.customer.findMany())` used to return
 * every tenant's rows and the isolation tests failed: the extension was
 * correct all along, the context just was not there when it looked.
 *
 * Awaiting inside keeps the continuation within the context.
 */
export function asTenant<T>(organizationId: string, fn: () => Promise<T>): Promise<T> {
  const ctx: RequestContext = { requestId: randomUUID(), organizationId };
  return requestContext.run(ctx, async () => await fn());
}

/** Minimal org + owner user fixture (bypasses HTTP/auth for speed). */
export async function createOrgFixture(name: string) {
  const org = await prismaUnscoped.organization.create({
    data: { name, slug: `${name.toLowerCase()}-${randomUUID().slice(0, 6)}` },
  });
  const user = await prismaUnscoped.user.create({
    data: {
      email: `${randomUUID().slice(0, 8)}@test.local`,
      passwordHash: 'x',
      firstName: name,
      lastName: 'Owner',
    },
  });
  const role = await prismaUnscoped.role.create({
    data: { organizationId: org.id, name: 'Owner', isSystem: true },
  });
  const membership = await prismaUnscoped.membership.create({
    data: { organizationId: org.id, userId: user.id, roleId: role.id, isOwner: true },
  });
  return { org, user, role, membership };
}

export async function createCommerceFixture(organizationId: string) {
  /*
   * Price the variant in the organisation's OWN currency.
   *
   * ProductVariant.currency defaults to USD and Organization.currency to NGN,
   * so a variant created without one was priced in a currency the business
   * does not trade in. The order path then converted the catalog price at a
   * LIVE exchange rate, which made a "2 × 50" order total come out as
   * 136,617.32 and move with the market — the totals assertions could never
   * pass, and the suite made an outbound FX call to fail.
   *
   * A business listing prices in its own currency is also simply what real
   * data looks like; orders.service short-circuits the conversion when the
   * two agree.
   */
  const org = await prismaUnscoped.organization.findUniqueOrThrow({
    where: { id: organizationId },
    select: { currency: true },
  });
  const customer = await prismaUnscoped.customer.create({
    data: { organizationId, firstName: 'Test', lastName: 'Customer', email: `c-${randomUUID().slice(0, 8)}@test.local` },
  });
  const warehouse = await prismaUnscoped.warehouse.create({
    data: { organizationId, name: 'Main', code: `MAIN-${randomUUID().slice(0, 4)}`, isDefault: true },
  });
  const product = await prismaUnscoped.product.create({
    data: {
      organizationId,
      name: 'Widget',
      slug: `widget-${randomUUID().slice(0, 6)}`,
      status: 'ACTIVE',
      variants: {
        create: {
          organizationId,
          sku: `SKU-${randomUUID().slice(0, 8)}`,
          price: 50,
          currency: org.currency,
          isDefault: true,
        },
      },
    },
    include: { variants: true },
  });
  const variant = product.variants[0]!;
  const stock = await prismaUnscoped.stockLevel.create({
    data: { organizationId, warehouseId: warehouse.id, variantId: variant.id, quantity: 10 },
  });
  return { customer, warehouse, product, variant, stock };
}
