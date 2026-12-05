import { randomUUID } from 'crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { disconnectDatabase, prismaUnscoped } from '../../src/infrastructure/database/prisma';
import { requestContext } from '../../src/shared/context';
import { bomService } from '../../src/application/manufacturing/bom.service';
import { productionOrdersService } from '../../src/application/manufacturing/production-orders.service';
import { materialConsumptionService } from '../../src/application/manufacturing/material-consumption.service';
import { productionPlanningService } from '../../src/application/manufacturing/production-planning.service';
import { HAS_TEST_DB, asTenant, createOrgFixture, resetDb } from './helpers';

/**
 * Recipe and production-order lifecycle.
 *
 * The two guarantees worth a test are the ones that are invisible when they
 * work and very expensive when they do not:
 *
 *  1. **Isolation.** Editing a recipe must not move what an order that already
 *     cites it was supposed to consume, or what it says it was made to.
 *  2. **Reversal.** Deleting an order must put its material back in the store
 *     it actually came from, through the ledger, so the balance and the
 *     valuation end up exactly where they would have been.
 *
 * Everything else here is a guard rail around those two.
 */

/**
 * Act as the business's owner.
 *
 * `asTenant` carries no user and no membership, and both matter here: the audit
 * trail is half the requirement, and `membershipId` is what the owner bypass in
 * `callerHasPermission` reads. Running these as the owner is also the point of
 * requirement 4 — a one-person business holds every one of the new permissions
 * by virtue of owning the place, and these tests would fail if it did not.
 */
function asUser<T>(
  context: { organizationId: string; userId: string; membershipId: string },
  fn: () => Promise<T>,
): Promise<T> {
  return requestContext.run({ requestId: randomUUID(), ...context }, async () => fn());
}

async function createFactory(name: string) {
  const { org, user, membership } = await createOrgFixture(name);
  const organizationId = org.id;

  const make = async (label: string, type: 'RAW_MATERIAL' | 'FINISHED_GOOD') => {
    const product = await prismaUnscoped.product.create({
      data: {
        organizationId,
        name: `${label}-${randomUUID().slice(0, 4)}`,
        slug: `${label.toLowerCase()}-${randomUUID().slice(0, 8)}`,
        status: 'ACTIVE',
        unit: 'kg',
        manufacturingType: type,
        variants: {
          create: {
            organizationId,
            sku: `${label.toUpperCase()}-${randomUUID().slice(0, 6)}`,
            price: 100,
            costPrice: 10,
            currency: org.currency,
            isDefault: true,
          },
        },
      },
      include: { variants: true },
    });
    return { product, variant: product.variants[0]! };
  };

  const warehouse = async (code: string) =>
    prismaUnscoped.warehouse.create({
      data: { organizationId, name: `Store ${code}`, code: `${code}-${randomUUID().slice(0, 4)}` },
    });

  const finished = await make('cake', 'FINISHED_GOOD');
  const sugar = await make('sugar', 'RAW_MATERIAL');
  const flour = await make('flour', 'RAW_MATERIAL');
  const main = await warehouse('MAIN');
  const annex = await warehouse('ANNEX');
  const outbound = await warehouse('FG');

  const stock = async (warehouseId: string, variantId: string, quantity: number) =>
    prismaUnscoped.stockLevel.create({
      data: { organizationId, warehouseId, variantId, quantity },
    });

  await stock(main.id, sugar.variant.id, 1000);
  await stock(main.id, flour.variant.id, 1000);
  await stock(annex.id, sugar.variant.id, 1000);

  return {
    org,
    organizationId,
    userId: user.id,
    membershipId: membership.id,
    /** Spreadable straight into `asUser`. */
    owner: { organizationId, userId: user.id, membershipId: membership.id },
    finished, sugar, flour, main, annex, outbound,
  };
}

type Factory = Awaited<ReturnType<typeof createFactory>>;

/** A recipe for 100 of the finished product: 10 sugar, 20 flour, no scrap. */
async function createRecipe(f: Factory, activate = true) {
  return asUser(f.owner, () =>
    bomService.create({
      productId: f.finished.product.id,
      outputQuantity: 100,
      activate,
      items: [
        { variantId: f.sugar.variant.id, quantity: 10, scrapPercent: 0 },
        { variantId: f.flour.variant.id, quantity: 20, scrapPercent: 0 },
      ],
    } as never),
  );
}

async function raiseOrder(f: Factory, bomId?: string, plannedQuantity = 100) {
  return asUser(f.owner, () =>
    productionOrdersService.create({
      productId: f.finished.product.id,
      ...(bomId ? { bomId } : {}),
      plannedQuantity,
      warehouseId: f.main.id,
      finishedWarehouseId: f.outbound.id,
      priority: 'NORMAL',
    } as never),
  );
}

const qty = async (warehouseId: string, variantId: string) =>
  Number(
    (
      await prismaUnscoped.stockLevel.findUnique({
        where: { warehouseId_variantId: { warehouseId, variantId } },
      })
    )?.quantity ?? 0,
  );

const requirementsOf = async (productionOrderId: string) =>
  (
    await prismaUnscoped.productionMaterial.findMany({
      where: { productionOrderId },
      select: { variantId: true, requiredQuantity: true, issuedQuantity: true },
      orderBy: { variantId: 'asc' },
    })
  ).map((row) => ({
    variantId: row.variantId,
    required: Number(row.requiredQuantity),
    issued: Number(row.issuedQuantity),
  }));

describe.skipIf(!HAS_TEST_DB)('manufacturing: recipe versioning', () => {
  let f: Factory;

  beforeEach(async () => {
    await resetDb();
    f = await createFactory('Bakery');
  });

  afterAll(async () => {
    await disconnectDatabase();
  });

  it('edits a recipe in place while nothing has been made to it', async () => {
    const recipe = await createRecipe(f, false);
    const updated = await asUser(f.owner, () =>
      bomService.update(recipe.id, { outputQuantity: 200 }),
    );

    expect(updated.id).toBe(recipe.id);
    expect(updated.version).toBe(recipe.version);
    expect(updated.versioned).toBe(false);
    expect(Number(updated.outputQuantity)).toBe(200);
    // One row, not two: an unused draft must not litter the history.
    expect(
      await prismaUnscoped.billOfMaterial.count({ where: { productId: f.finished.product.id } }),
    ).toBe(1);
  });

  it('cuts a new version once an order cites the recipe, leaving the order untouched', async () => {
    const recipe = await createRecipe(f);
    const order = await raiseOrder(f, recipe.id);
    const before = await requirementsOf(order.id);

    const revised = await asUser(f.owner, () =>
      bomService.update(recipe.id, {
        // Half the sugar, and flour dropped entirely.
        items: [{ variantId: f.sugar.variant.id, quantity: 5, scrapPercent: 0 }],
      }),
    );

    expect(revised.id).not.toBe(recipe.id);
    expect(revised.version).toBe(recipe.version + 1);
    expect(revised.versioned).toBe(true);
    expect(revised.supersededBomId).toBe(recipe.id);

    // The superseded version is intact and still readable.
    const old = await asTenant(f.organizationId, () => bomService.get(recipe.id));
    expect(old.status).toBe('ARCHIVED');
    expect(old.replacedByBomId).toBe(revised.id);
    expect(old.items).toHaveLength(2);
    // 10, not the 5 the revision asked for: v1 still says what v1 said.
    expect(Number(old.items.find((i) => i.variant.id === f.sugar.variant.id)!.quantity)).toBe(10);

    // And the order's own record has not moved an inch.
    expect(await requirementsOf(order.id)).toEqual(before);
    const stored = await prismaUnscoped.productionOrder.findUniqueOrThrow({
      where: { id: order.id },
      select: { bomId: true, bomVersion: true },
    });
    expect(stored.bomId).toBe(recipe.id);
    expect(stored.bomVersion).toBe(recipe.version);
  });

  it('a revision of a live recipe goes live, so the next order takes the new one', async () => {
    const recipe = await createRecipe(f);
    await raiseOrder(f, recipe.id);

    const revised = await asUser(f.owner, () =>
      bomService.update(recipe.id, {
        items: [{ variantId: f.sugar.variant.id, quantity: 5, scrapPercent: 0 }],
      }),
    );
    expect(revised.status).toBe('ACTIVE');

    // Raised with no bomId at all: the product's current recipe is resolved.
    const next = await raiseOrder(f);
    const stored = await prismaUnscoped.productionOrder.findUniqueOrThrow({
      where: { id: next.id },
      select: { bomId: true, bomVersion: true },
    });
    expect(stored.bomId).toBe(revised.id);
    expect(stored.bomVersion).toBe(revised.version);
    // 5 per 100, scaled to 100, and flour is gone from the recipe.
    expect(await requirementsOf(next.id)).toEqual([
      { variantId: f.sugar.variant.id, required: 5, issued: 0 },
    ]);
  });

  it('a plan citing the recipe locks it just as an order does', async () => {
    const recipe = await createRecipe(f);
    await asUser(f.owner, () =>
      productionPlanningService.create({
        productId: f.finished.product.id,
        bomId: recipe.id,
        quantity: 50,
        productionDate: new Date(),
        priority: 'NORMAL',
      } as never),
    );

    const revised = await asUser(f.owner, () =>
      bomService.update(recipe.id, { notes: 'less sweet' }),
    );
    expect(revised.versioned).toBe(true);
    expect(revised.id).not.toBe(recipe.id);
  });

  it('records who revised a recipe, and from what', async () => {
    const recipe = await createRecipe(f);
    await raiseOrder(f, recipe.id);
    await asUser(f.owner, () =>
      bomService.revise(recipe.id, { outputQuantity: 250, reason: 'new mixer' }),
    );

    const entry = await prismaUnscoped.auditLog.findFirstOrThrow({
      where: { organizationId: f.organizationId, action: 'bom.revised' },
    });
    expect(entry.actorUserId).toBe(f.userId);
    expect(entry.reason).toBe('new mixer');
    expect(entry.before).toMatchObject({ version: recipe.version, componentCount: 2 });
    expect(entry.after).toMatchObject({ version: recipe.version + 1, supersededBomId: recipe.id });
  });
});

describe.skipIf(!HAS_TEST_DB)('manufacturing: archiving a recipe', () => {
  let f: Factory;

  beforeEach(async () => {
    await resetDb();
    f = await createFactory('Archive');
  });

  afterAll(async () => {
    await disconnectDatabase();
  });

  it('keeps an archived recipe readable but out of the working list', async () => {
    const recipe = await createRecipe(f);
    await asUser(f.owner, () => bomService.archive(recipe.id));

    // Readable — this is the whole difference between archive and delete, and
    // the old implementation got it wrong by setting deletedAt.
    const read = await asTenant(f.organizationId, () => bomService.get(recipe.id));
    expect(read.status).toBe('ARCHIVED');
    expect(read.archivedAt).toBeInstanceOf(Date);
    expect(read.items).toHaveLength(2);

    const working = await asTenant(f.organizationId, () => bomService.list({ limit: 50 } as never));
    expect(working.map((b) => b.id)).not.toContain(recipe.id);

    const history = await asTenant(f.organizationId, () =>
      bomService.list({ status: 'ARCHIVED', limit: 50 } as never),
    );
    expect(history.map((b) => b.id)).toContain(recipe.id);

    const everything = await asTenant(f.organizationId, () =>
      bomService.list({ includeArchived: true, limit: 50 } as never),
    );
    expect(everything.map((b) => b.id)).toContain(recipe.id);
  });

  it('warns about live orders rather than refusing, and those orders still work', async () => {
    const recipe = await createRecipe(f);
    const order = await raiseOrder(f, recipe.id);

    const result = await asUser(f.owner, () => bomService.archive(recipe.id));
    expect(result.openOrderCount).toBe(1);
    expect(result.warning).toContain('1 production order');

    // The order resolves, keeps its requirement, and can still be read.
    const read = await asTenant(f.organizationId, () => productionOrdersService.get(order.id));
    expect(read.bom?.id).toBe(recipe.id);
    expect(read.materials).toHaveLength(2);
  });

  it('refuses to raise a new order against an archived recipe, and names the current one', async () => {
    const recipe = await createRecipe(f);
    await asUser(f.owner, () => bomService.archive(recipe.id));
    const current = await createRecipe(f);

    await expect(raiseOrder(f, recipe.id)).rejects.toThrow(
      new RegExp(`${recipe.bomNumber}.*archived.*${current.bomNumber}`, 's'),
    );
    // And the current one works, so nobody is stuck.
    await expect(raiseOrder(f, current.id)).resolves.toMatchObject({ status: 'DRAFT' });
  });

  it('archiving twice is not an error', async () => {
    const recipe = await createRecipe(f);
    const first = await asUser(f.owner, () => bomService.archive(recipe.id));
    const second = await asUser(f.owner, () => bomService.archive(recipe.id));
    expect(first.alreadyArchived).toBe(false);
    expect(second.alreadyArchived).toBe(true);
    expect(
      await prismaUnscoped.auditLog.count({
        where: { organizationId: f.organizationId, action: 'bom.archived' },
      }),
    ).toBe(1);
  });

  it('restores an archived recipe as a draft, not as the live one', async () => {
    const recipe = await createRecipe(f);
    await asUser(f.owner, () => bomService.archive(recipe.id));

    const restored = await asUser(f.owner, () => bomService.unarchive(recipe.id));
    expect(restored.status).toBe('DRAFT');
    expect(restored.archivedAt).toBeNull();
    // Deciding what the factory makes tomorrow stays a separate, explicit act.
    expect(await asTenant(f.organizationId, () => bomService.activeFor(f.finished.product.id))).toBeNull();
  });

  it('refuses to restore a version that has been superseded', async () => {
    const recipe = await createRecipe(f);
    await raiseOrder(f, recipe.id);
    const revised = await asUser(f.owner, () =>
      bomService.revise(recipe.id, { outputQuantity: 150 }),
    );

    await expect(
      asUser(f.owner, () => bomService.unarchive(recipe.id)),
    ).rejects.toThrow(new RegExp(`${revised.bomNumber}`));
  });
});

describe.skipIf(!HAS_TEST_DB)('manufacturing: deleting a production order', () => {
  let f: Factory;

  beforeEach(async () => {
    await resetDb();
    f = await createFactory('Delete');
  });

  afterAll(async () => {
    await disconnectDatabase();
  });

  /** Approve, then issue material from the order's own store. */
  async function issueFrom(orderId: string, items: Array<{ variantId: string; quantity: number }>) {
    await asUser(f.owner, () =>
      productionOrdersService.transition(orderId, 'APPROVED'),
    );
    return asUser(f.owner, () =>
      materialConsumptionService.issue(
        orderId,
        { warehouseId: f.main.id, items, idempotencyKey: randomUUID() } as never,
        f.userId,
      ),
    );
  }

  it('returns issued material to its own store, through the ledger', async () => {
    const recipe = await createRecipe(f);
    const order = await raiseOrder(f, recipe.id);
    const opening = await qty(f.main.id, f.sugar.variant.id);

    await issueFrom(order.id, [{ variantId: f.sugar.variant.id, quantity: 10 }]);
    expect(await qty(f.main.id, f.sugar.variant.id)).toBe(opening - 10);

    const result = await asUser(f.owner, () =>
      productionOrdersService.remove(order.id, { reason: 'raised twice by mistake', returnMaterials: true }),
    );

    expect(result.deleted).toBe(true);
    expect(result.returnedQuantity).toBe(10);
    expect(result.returns).toHaveLength(1);
    // Exactly where it started — no rounding, no drift.
    expect(await qty(f.main.id, f.sugar.variant.id)).toBe(opening);

    // Through the ledger, not by adjusting the balance: §19.
    const movements = await prismaUnscoped.stockMovement.findMany({
      where: { organizationId: f.organizationId, variantId: f.sugar.variant.id },
      orderBy: { createdAt: 'asc' },
      select: { type: true, quantity: true, warehouseId: true, referenceType: true },
    });
    expect(movements.map((m) => [m.type, Number(m.quantity)])).toEqual([
      ['MATERIAL_ISSUE', -10],
      ['MATERIAL_RETURN', 10],
    ]);
    expect(movements[1]!.warehouseId).toBe(f.main.id);
    expect(movements[1]!.referenceType).toBe('PRODUCTION_MATERIAL_RETURN');

    // And as a document somebody can look up, already received.
    const doc = await prismaUnscoped.productionMaterialReturn.findFirstOrThrow({
      where: { productionOrderId: order.id },
      include: { lines: true },
    });
    expect(doc.status).toBe('RECEIVED');
    expect(doc.receivedByUserId).toBe(f.userId);
    expect(doc.lines.map((l) => Number(l.receivedQuantity))).toEqual([10]);
  });

  it('sends material back to the warehouse it actually came from, not the order default', async () => {
    const recipe = await createRecipe(f);
    const order = await raiseOrder(f, recipe.id);
    const openingMain = await qty(f.main.id, f.sugar.variant.id);
    const openingAnnex = await qty(f.annex.id, f.sugar.variant.id);

    /*
     * Issued from the annex, which is NOT the order's own warehouse.
     *
     * Written as the ledger entries the managed per-warehouse issue flow
     * produces, because that is the shape the reversal has to cope with and
     * the direct-issue service deliberately refuses a foreign store.
     */
    await asUser(f.owner, async () => {
      await prismaUnscoped.productionMaterial.updateMany({
        where: { productionOrderId: order.id, variantId: f.sugar.variant.id },
        data: { issuedQuantity: 6, receivedQuantity: 6 },
      });
      for (const [warehouseId, quantity] of [
        [f.main.id, 2],
        [f.annex.id, 4],
      ] as const) {
        await prismaUnscoped.stockLevel.update({
          where: { warehouseId_variantId: { warehouseId, variantId: f.sugar.variant.id } },
          data: { quantity: { decrement: quantity } },
        });
        await prismaUnscoped.stockMovement.create({
          data: {
            organizationId: f.organizationId,
            warehouseId,
            variantId: f.sugar.variant.id,
            type: 'MATERIAL_ISSUE',
            quantity: -quantity,
            referenceType: 'PRODUCTION_ORDER',
            referenceId: order.id,
          },
        });
      }
    });

    await asUser(f.owner, () =>
      productionOrdersService.remove(order.id, { reason: 'cancelled job', returnMaterials: true }),
    );

    expect(await qty(f.main.id, f.sugar.variant.id)).toBe(openingMain);
    expect(await qty(f.annex.id, f.sugar.variant.id)).toBe(openingAnnex);

    // One return document per originating store.
    const docs = await prismaUnscoped.productionMaterialReturn.findMany({
      where: { productionOrderId: order.id },
      include: { lines: true },
    });
    expect(docs).toHaveLength(2);
    expect(
      docs
        .map((d) => [d.warehouseId, Number(d.lines[0]!.receivedQuantity)])
        .sort((a, b) => Number(a[1]) - Number(b[1])),
    ).toEqual([
      [f.main.id, 2],
      [f.annex.id, 4],
    ]);
  });

  it('is idempotent: a second delete moves nothing', async () => {
    const recipe = await createRecipe(f);
    const order = await raiseOrder(f, recipe.id);
    const opening = await qty(f.main.id, f.sugar.variant.id);
    await issueFrom(order.id, [{ variantId: f.sugar.variant.id, quantity: 10 }]);

    const first = await asUser(f.owner, () =>
      productionOrdersService.remove(order.id, { reason: 'duplicate', returnMaterials: true }),
    );
    const second = await asUser(f.owner, () =>
      productionOrdersService.remove(order.id, { reason: 'duplicate', returnMaterials: true }),
    );

    expect(first.alreadyDeleted).toBe(false);
    expect(second.alreadyDeleted).toBe(true);
    expect(second.returnedQuantity).toBe(0);
    // The sugar came back once, not twice.
    expect(await qty(f.main.id, f.sugar.variant.id)).toBe(opening);
    expect(
      await prismaUnscoped.productionMaterialReturn.count({ where: { productionOrderId: order.id } }),
    ).toBe(1);
  });

  it('takes the order out of every read, and records who removed it and why', async () => {
    const recipe = await createRecipe(f);
    const order = await raiseOrder(f, recipe.id);
    await asUser(f.owner, () =>
      productionOrdersService.remove(order.id, { reason: 'wrong product', returnMaterials: true }),
    );

    const list = await asTenant(f.organizationId, () =>
      productionOrdersService.list({ limit: 50, includeArchived: true } as never),
    );
    expect(list.map((o) => o.id)).not.toContain(order.id);
    await expect(asTenant(f.organizationId, () => productionOrdersService.get(order.id))).rejects.toThrow();

    const row = await prismaUnscoped.productionOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(row.deletedAt).toBeInstanceOf(Date);
    expect(row.deletedByUserId).toBe(f.userId);
    expect(row.deletionReason).toBe('wrong product');

    const entry = await prismaUnscoped.auditLog.findFirstOrThrow({
      where: { organizationId: f.organizationId, action: 'production_order.deleted' },
    });
    expect(entry.actorUserId).toBe(f.userId);
    expect(entry.reason).toBe('wrong product');
  });

  it('refuses an order that has started, and says to cancel it instead', async () => {
    const recipe = await createRecipe(f);
    const order = await raiseOrder(f, recipe.id);
    await issueFrom(order.id, [
      { variantId: f.sugar.variant.id, quantity: 10 },
      { variantId: f.flour.variant.id, quantity: 20 },
    ]);
    // Received by production, then started — the real status, not a flag.
    await prismaUnscoped.productionMaterial.updateMany({
      where: { productionOrderId: order.id },
      data: { receivedQuantity: 10 },
    });
    await asUser(f.owner, () =>
      productionOrdersService.transition(order.id, 'IN_PROGRESS'),
    );

    await expect(
      asUser(f.owner, () =>
        productionOrdersService.remove(order.id, { reason: 'changed my mind', returnMaterials: true }),
      ),
    ).rejects.toThrow(/in progress.*Cancel it instead/s);
  });

  it('refuses an order with consumption against it even when its status looks safe', async () => {
    const recipe = await createRecipe(f);
    const order = await raiseOrder(f, recipe.id);
    await issueFrom(order.id, [{ variantId: f.sugar.variant.id, quantity: 10 }]);
    // Consumption is a fact about the world; the status is only an intention.
    await prismaUnscoped.productionMaterial.updateMany({
      where: { productionOrderId: order.id, variantId: f.sugar.variant.id },
      data: { consumedQuantity: 4 },
    });

    await expect(
      asUser(f.owner, () =>
        productionOrdersService.remove(order.id, { reason: 'tidy up', returnMaterials: true }),
      ),
    ).rejects.toThrow(/material consumed/);
  });

  it('refuses to delete without returning while material is still out', async () => {
    const recipe = await createRecipe(f);
    const order = await raiseOrder(f, recipe.id);
    const opening = await qty(f.main.id, f.sugar.variant.id);
    await issueFrom(order.id, [{ variantId: f.sugar.variant.id, quantity: 10 }]);

    await expect(
      asUser(f.owner, () =>
        productionOrdersService.remove(order.id, { reason: 'leave the stock', returnMaterials: false }),
      ),
    ).rejects.toThrow(/out of store/);

    // Nothing happened at all: the order is still there and so is the shortfall.
    expect(await qty(f.main.id, f.sugar.variant.id)).toBe(opening - 10);
    const row = await prismaUnscoped.productionOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(row.deletedAt).toBeNull();
  });

  it('deletes an order that never had material issued, without a return document', async () => {
    const recipe = await createRecipe(f);
    const order = await raiseOrder(f, recipe.id);

    const result = await asUser(f.owner, () =>
      productionOrdersService.remove(order.id, { reason: 'duplicate entry', returnMaterials: true }),
    );
    expect(result.returnedQuantity).toBe(0);
    expect(result.returns).toHaveLength(0);
    expect(
      await prismaUnscoped.productionMaterialReturn.count({ where: { productionOrderId: order.id } }),
    ).toBe(0);
  });

  it('closes the warehouse paperwork the order leaves behind', async () => {
    const recipe = await createRecipe(f);
    const order = await raiseOrder(f, recipe.id);
    await asUser(f.owner, () =>
      productionOrdersService.transition(order.id, 'APPROVED'),
    );
    const requisition = await asUser(f.owner, async () => {
      const { materialRequisitionsService } = await import(
        '../../src/application/manufacturing/material-requisitions.service'
      );
      return materialRequisitionsService.create(order.id, {} as never);
    });

    await asUser(f.owner, () =>
      productionOrdersService.remove(order.id, { reason: 'abandoned', returnMaterials: true }),
    );

    const after = await prismaUnscoped.productionMaterialRequisition.findUniqueOrThrow({
      where: { id: requisition.id },
    });
    expect(after.status).toBe('CANCELLED');
    const issues = await prismaUnscoped.productionMaterialIssue.findMany({
      where: { productionOrderId: order.id },
    });
    expect(issues.every((i) => i.status === 'CANCELLED')).toBe(true);
  });

  it('hands a plan back so it can be raised again', async () => {
    const recipe = await createRecipe(f);
    const plan = await asUser(f.owner, () =>
      productionPlanningService.create({
        productId: f.finished.product.id,
        bomId: recipe.id,
        quantity: 100,
        productionDate: new Date(),
        priority: 'NORMAL',
      } as never),
    );
    await asUser(f.owner, () =>
      productionPlanningService.transition(plan.id, 'PLANNED'),
    );
    await asUser(f.owner, () =>
      productionPlanningService.transition(plan.id, 'APPROVED'),
    );
    const order = await asUser(f.owner, () =>
      productionPlanningService.raiseOrder(plan.id),
    );
    expect(
      (await prismaUnscoped.productionPlan.findUniqueOrThrow({ where: { id: plan.id } })).status,
    ).toBe('IN_PROGRESS');

    // The order was raised without a finished-goods warehouse, so give it one
    // the way a planner would before deleting it again.
    await asUser(f.owner, () =>
      productionOrdersService.remove(order.id, { reason: 'wrong quantity', returnMaterials: true }),
    );

    expect(
      (await prismaUnscoped.productionPlan.findUniqueOrThrow({ where: { id: plan.id } })).status,
    ).toBe('APPROVED');
  });

  it('previews what would move without moving it', async () => {
    const recipe = await createRecipe(f);
    const order = await raiseOrder(f, recipe.id);
    const opening = await qty(f.main.id, f.sugar.variant.id);
    await issueFrom(order.id, [{ variantId: f.sugar.variant.id, quantity: 10 }]);

    const preview = await asUser(f.owner, () =>
      productionOrdersService.removalPreview(order.id),
    );
    expect(preview.canDelete).toBe(true);
    expect(preview.blockedReason).toBeNull();
    expect(preview.returns).toEqual([
      expect.objectContaining({ warehouseId: f.main.id, variantId: f.sugar.variant.id, quantity: 10 }),
    ]);
    // Looking changed nothing.
    expect(await qty(f.main.id, f.sugar.variant.id)).toBe(opening - 10);
  });

  it('cannot reach another tenant’s order', async () => {
    const recipe = await createRecipe(f);
    const order = await raiseOrder(f, recipe.id);
    const other = await createOrgFixture('Intruder');

    await expect(
      asUser({ organizationId: other.org.id, userId: other.user.id, membershipId: other.membership.id }, () =>
        productionOrdersService.remove(order.id, { reason: 'not mine', returnMaterials: true }),
      ),
    ).rejects.toThrow(/not found/i);
    await expect(
      asUser({ organizationId: other.org.id, userId: other.user.id, membershipId: other.membership.id }, () => productionOrdersService.archive(order.id)),
    ).rejects.toThrow(/not found/i);

    expect(
      (await prismaUnscoped.productionOrder.findUniqueOrThrow({ where: { id: order.id } })).deletedAt,
    ).toBeNull();
  });
});

describe.skipIf(!HAS_TEST_DB)('manufacturing: archiving a production order', () => {
  let f: Factory;

  beforeEach(async () => {
    await resetDb();
    f = await createFactory('OrderArchive');
  });

  afterAll(async () => {
    await disconnectDatabase();
  });

  it('takes a closed order off the working list and keeps every number', async () => {
    const recipe = await createRecipe(f);
    const order = await raiseOrder(f, recipe.id);
    await asUser(f.owner, () =>
      productionOrdersService.transition(order.id, 'CANCELLED', 'customer pulled out'),
    );

    await asUser(f.owner, () => productionOrdersService.archive(order.id));

    const working = await asTenant(f.organizationId, () =>
      productionOrdersService.list({ limit: 50 } as never),
    );
    expect(working.map((o) => o.id)).not.toContain(order.id);

    const archived = await asTenant(f.organizationId, () =>
      productionOrdersService.list({ limit: 50, archived: true } as never),
    );
    expect(archived.map((o) => o.id)).toEqual([order.id]);

    const all = await asTenant(f.organizationId, () =>
      productionOrdersService.list({ limit: 50, includeArchived: true } as never),
    );
    expect(all.map((o) => o.id)).toContain(order.id);

    // Still fully readable, with its requirement intact.
    const read = await asTenant(f.organizationId, () => productionOrdersService.get(order.id));
    expect(read.status).toBe('CANCELLED');
    expect(read.materials).toHaveLength(2);
    expect(read.capabilities.unarchive).toBe(true);
  });

  it('refuses to archive a run that is going on', async () => {
    const recipe = await createRecipe(f);
    const order = await raiseOrder(f, recipe.id);
    await asUser(f.owner, () =>
      productionOrdersService.transition(order.id, 'APPROVED'),
    );
    await prismaUnscoped.productionMaterial.updateMany({
      where: { productionOrderId: order.id },
      data: { issuedQuantity: 20, receivedQuantity: 20 },
    });
    await asUser(f.owner, () =>
      productionOrdersService.transition(order.id, 'IN_PROGRESS'),
    );

    await expect(
      asUser(f.owner, () => productionOrdersService.archive(order.id)),
    ).rejects.toThrow(/still running/);
  });

  it('restores an archived order, and archiving twice is not an error', async () => {
    const recipe = await createRecipe(f);
    const order = await raiseOrder(f, recipe.id);
    const first = await asUser(f.owner, () =>
      productionOrdersService.archive(order.id, { reason: 'tidying' }),
    );
    const second = await asUser(f.owner, () =>
      productionOrdersService.archive(order.id),
    );
    expect(first.alreadyArchived).toBe(false);
    expect(second.alreadyArchived).toBe(true);

    const restored = await asUser(f.owner, () =>
      productionOrdersService.unarchive(order.id),
    );
    expect(restored.archivedAt).toBeNull();
    const working = await asTenant(f.organizationId, () =>
      productionOrdersService.list({ limit: 50 } as never),
    );
    expect(working.map((o) => o.id)).toContain(order.id);
  });

  it('cancels a started run and hands its leftover material back when asked', async () => {
    const recipe = await createRecipe(f);
    const order = await raiseOrder(f, recipe.id);
    const opening = await qty(f.main.id, f.sugar.variant.id);

    await asUser(f.owner, () =>
      productionOrdersService.transition(order.id, 'APPROVED'),
    );
    await asUser(f.owner, () =>
      materialConsumptionService.issue(
        order.id,
        {
          warehouseId: f.main.id,
          items: [{ variantId: f.sugar.variant.id, quantity: 10 }],
          idempotencyKey: randomUUID(),
        } as never,
        f.userId,
      ),
    );
    await prismaUnscoped.productionMaterial.updateMany({
      where: { productionOrderId: order.id },
      data: { receivedQuantity: 10 },
    });
    await asUser(f.owner, () =>
      productionOrdersService.transition(order.id, 'IN_PROGRESS'),
    );
    // Four kilos went into the mix; six are still on the bench.
    await prismaUnscoped.productionMaterial.updateMany({
      where: { productionOrderId: order.id, variantId: f.sugar.variant.id },
      data: { consumedQuantity: 4 },
    });

    const result = (await asUser(f.owner, () =>
      productionOrdersService.transition(order.id, 'CANCELLED', 'line broke down', {
        returnMaterials: true,
      }),
    )) as { materialsReturned: number; returns: string[] };

    // Only the unconsumed six come back — the rest is in the product.
    expect(result.materialsReturned).toBe(6);
    expect(await qty(f.main.id, f.sugar.variant.id)).toBe(opening - 4);
    expect(result.returns).toHaveLength(1);
  });
});
