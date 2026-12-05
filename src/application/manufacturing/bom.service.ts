import { z } from 'zod';
import { prisma } from '../../infrastructure/database/prisma';
import { ConflictError, NotFoundError, ValidationError } from '../../shared/errors';
import { auditDiff, auditService } from '../audit/audit.service';
import { currentOrgId } from '../billing/entitlements';
import { requestContext } from '../../shared/context';
import { manufacturingSettings } from './settings.service';

const actor = () => requestContext.get()?.userId ?? null;

/**
 * Bills of material — what it takes to make one product.
 *
 * A BOM is written for a batch size, not a unit: "650kg of sugar" means
 * nothing without "per 1,000 cases". Everything downstream scales from
 * `outputQuantity`, which is why it is required and why it cannot be zero.
 *
 * Versions exist because recipes change and old production runs must still be
 * explicable. A new version supersedes rather than edits, and exactly one
 * version is active per product unless the business has deliberately said
 * otherwise — two active recipes means production picks one arbitrarily, and
 * nobody can tell afterwards which was used.
 *
 * ## Why a version row and not a snapshot blob (the decision, written down)
 *
 * The obvious alternative was to copy the whole recipe onto each production
 * order as JSON and let the recipe row stay mutable. That was rejected:
 *
 *  - `BillOfMaterial` ALREADY is the version table. It carries `version`,
 *    incremented per product, with one ACTIVE at a time. Adding a parallel
 *    `BomVersion` child, or a blob on the order, would be a second answer to a
 *    question this schema already answers — and two answers drift.
 *  - The operative content of a recipe, once an order exists, is already
 *    snapshotted: `productionOrdersService.create` explodes the recipe through
 *    `requirementsFor()` and writes the scrap-grossed requirement onto
 *    `ProductionMaterial`. Costing reads that, never the recipe. So a run's
 *    quantities and costs are already immune to a later edit.
 *  - What was missing was not storage, it was *immutability*. A recipe nothing
 *    has been made to is a draft and may be edited freely; the moment a plan or
 *    an order cites it, it is a historical document. `isLocked` below is that
 *    line, and `revise` is how you get past it.
 *
 * So: edit in place while nothing has used it, cut a new version once something
 * has. `ProductionOrder.bomVersion` denormalises the version used, so an order
 * can name its recipe without joining to a row that may yet be archived.
 *
 * ## Why editing an active recipe does not simply fail
 *
 * It used to. The remedy was "create a new version", which meant retyping every
 * component into a fresh `POST /boms` — fine for a plant with a process
 * engineer, absurd for one person who has decided to use less sugar. `update`
 * now does the versioning itself and says so in the response (`versioned:
 * true`, plus the id of the recipe it superseded). One call for the solo
 * operator; a complete, immutable version chain for the auditor.
 */

export const bomItemSchema = z.object({
  variantId: z.string().min(1),
  quantity: z.coerce.number().positive(),
  unit: z.string().trim().max(24).nullable().optional(),
  /** Expected handling loss. Requirements are grossed up by this. */
  scrapPercent: z.coerce.number().min(0).max(100).default(0),
  notes: z.string().trim().max(500).nullable().optional(),
});

export const createBomSchema = z.object({
  productId: z.string().min(1),
  outputQuantity: z.coerce.number().positive(),
  effectiveFrom: z.coerce.date().nullable().optional(),
  warehouseId: z.string().min(1).nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
  items: z.array(bomItemSchema).min(1, 'A bill of materials needs at least one component'),
  /** Activate immediately rather than leaving it as a draft. */
  activate: z.boolean().optional(),
});

export const updateBomSchema = createBomSchema
  .omit({ productId: true, activate: true })
  .partial();

export const listBomsSchema = z.object({
  productId: z.string().optional(),
  status: z.enum(['DRAFT', 'ACTIVE', 'ARCHIVED']).optional(),
  search: z.string().trim().max(120).optional(),
  /**
   * Archived recipes are out of the working list by default.
   *
   * Superseding a recipe archives the version it replaced, so a product edited
   * a few times would otherwise bury its live recipe under its own history.
   * Asking for `status=ARCHIVED` explicitly still works — that is the history
   * screen, and it does not need this flag.
   */
  includeArchived: z.coerce.boolean().default(false),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const archiveBomSchema = z.object({
  reason: z.string().trim().max(500).nullable().optional(),
});

/** A revision may change anything an update may, or nothing at all. */
export const reviseBomSchema = updateBomSchema.extend({
  reason: z.string().trim().max(500).nullable().optional(),
});

const bomSelect = {
  id: true, bomNumber: true, version: true, status: true, effectiveFrom: true,
  // Exposed so a caller can confirm a BOM belongs to the product it is about
  // to be used for, without a second query.
  productId: true,
  outputQuantity: true, notes: true, createdAt: true, updatedAt: true,
  archivedAt: true, replacedByBomId: true,
  product: { select: { id: true, name: true, unit: true } },
  warehouse: { select: { id: true, name: true, code: true } },
} as const;

const itemSelect = {
  id: true, quantity: true, unit: true, scrapPercent: true, notes: true,
  variant: {
    select: {
      id: true, sku: true, name: true,
      product: { select: { id: true, name: true, unit: true, manufacturingType: true } },
    },
  },
} as const;

export const bomService = {
  async list(dto: z.infer<typeof listBomsSchema>) {
    return prisma.billOfMaterial.findMany({
      where: {
        deletedAt: null,
        ...(dto.productId ? { productId: dto.productId } : {}),
        ...(dto.status
          ? { status: dto.status }
          : dto.includeArchived
            ? {}
            : { status: { not: 'ARCHIVED' as const } }),
        ...(dto.search
          ? {
              OR: [
                { bomNumber: { contains: dto.search, mode: 'insensitive' as const } },
                { product: { name: { contains: dto.search, mode: 'insensitive' as const } } },
              ],
            }
          : {}),
      },
      select: { ...bomSelect, _count: { select: { items: true } } },
      orderBy: [{ createdAt: 'desc' }],
      take: dto.limit,
    });
  },

  async get(id: string) {
    const bom = await prisma.billOfMaterial.findFirst({
      where: { id, deletedAt: null },
      select: { ...bomSelect, items: { select: itemSelect } },
    });
    if (!bom) throw new NotFoundError('Bill of materials');
    return bom;
  },

  /**
   * The recipe production should use for a product right now.
   *
   * Null rather than an error when there is none: a product with no BOM is an
   * ordinary state (nobody has written the recipe yet), and the caller says so
   * far better than a 404 from here would.
   */
  async activeFor(productId: string) {
    return prisma.billOfMaterial.findFirst({
      where: { productId, status: 'ACTIVE', deletedAt: null },
      select: { ...bomSelect, items: { select: itemSelect } },
      orderBy: { version: 'desc' },
    });
  },

  async create(dto: z.infer<typeof createBomSchema>) {
    const product = await prisma.product.findFirst({
      where: { id: dto.productId, deletedAt: null },
      select: { id: true, name: true, manufacturingType: true },
    });
    if (!product) throw new NotFoundError('Product');
    if (product.manufacturingType === 'RAW_MATERIAL') {
      throw new ValidationError('A raw material cannot be the finished output of a recipe.');
    }

    await assertComponentsExist(dto.items, dto.productId);

    // Versions are per product and run upwards, so the newest is obvious
    // without comparing dates.
    const latest = await prisma.billOfMaterial.findFirst({
      where: { productId: dto.productId },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    const version = (latest?.version ?? 0) + 1;
    const bomNumber = await nextBomNumber();

    /*
     * Writing a recipe for something is the business saying it makes it.
     *
     * `manufacturingEnabled` defaults to false — most products are bought, not
     * made — and nothing ever set it, so it stayed false even for products
     * with a recipe and a production history. Setting it here means the flag
     * finally describes something true.
     */
    await prisma.product.update({
      where: { id: dto.productId },
      data: { manufacturingEnabled: true },
    }).catch(() => undefined);

    const bom = await prisma.$transaction(async (tx) => {
      if (dto.activate) await deactivateOthers(tx, dto.productId, null);
      return tx.billOfMaterial.create({
        data: {
          organizationId: currentOrgId(),
          bomNumber,
          productId: dto.productId,
          version,
          status: dto.activate ? 'ACTIVE' : 'DRAFT',
          effectiveFrom: dto.effectiveFrom ?? (dto.activate ? new Date() : null),
          outputQuantity: dto.outputQuantity,
          warehouseId: dto.warehouseId ?? null,
          notes: dto.notes ?? null,
          items: {
            create: dto.items.map((item) => ({
              organizationId: currentOrgId(),
              variantId: item.variantId,
              quantity: item.quantity,
              unit: item.unit ?? null,
              scrapPercent: item.scrapPercent,
              notes: item.notes ?? null,
            })),
          },
        },
        select: { ...bomSelect, items: { select: itemSelect } },
      });
    });

    await auditService
      .record({
        action: 'bom.created',
        entityType: 'BILL_OF_MATERIAL',
        entityId: bom.id,
        after: {
          bomNumber, version, product: product.name,
          components: dto.items.length, status: bom.status,
        },
      })
      .catch(() => {});
    return bom;
  },

  /**
   * Change a recipe.
   *
   * Edits in place while nothing has been made to it. Once a plan or an order
   * cites it the recipe is a historical document, so the change is applied to a
   * NEW version instead and the old one is superseded — see `revise`. Either
   * way the caller gets back the recipe their change now lives on, and
   * `versioned` says which of the two happened.
   */
  async update(id: string, dto: z.infer<typeof updateBomSchema>) {
    const before = await prisma.billOfMaterial.findFirst({
      where: { id, deletedAt: null },
      select: {
        id: true, status: true, bomNumber: true, productId: true, version: true,
        outputQuantity: true, effectiveFrom: true, warehouseId: true, notes: true,
        // Counted, not compared field by field: a recipe's components are
        // replaced wholesale, and "12 components became 9" is the fact an
        // auditor needs.
        _count: { select: { items: true } },
      },
    });
    if (!before) throw new NotFoundError('Bill of materials');

    /*
     * The one thing that decides which of the two paths runs. Read from the
     * real references rather than from `status`: a DRAFT recipe an order was
     * raised against is just as historical as an active one, and editing it
     * in place would rewrite what that order says it was made to.
     */
    if (await isLocked(id)) {
      return this.revise(id, dto);
    }

    if (dto.items) await assertComponentsExist(dto.items, before.productId);

    const bom = await prisma.$transaction(async (tx) => {
      if (dto.items) {
        await tx.billOfMaterialItem.deleteMany({ where: { bomId: id } });
        await tx.billOfMaterialItem.createMany({
          data: dto.items.map((item) => ({
            organizationId: currentOrgId(),
            bomId: id,
            variantId: item.variantId,
            quantity: item.quantity,
            unit: item.unit ?? null,
            scrapPercent: item.scrapPercent,
            notes: item.notes ?? null,
          })),
        });
      }
      return tx.billOfMaterial.update({
        where: { id },
        data: {
          ...(dto.outputQuantity !== undefined ? { outputQuantity: dto.outputQuantity } : {}),
          ...(dto.effectiveFrom !== undefined ? { effectiveFrom: dto.effectiveFrom } : {}),
          ...(dto.warehouseId !== undefined ? { warehouseId: dto.warehouseId } : {}),
          ...(dto.notes !== undefined ? { notes: dto.notes } : {}),
        },
        select: { ...bomSelect, items: { select: itemSelect } },
      });
    });

    const diff = auditDiff(before as never, bom as never, [
      'outputQuantity', 'effectiveFrom', 'warehouseId', 'notes',
    ]);
    const componentsChanged = dto.items !== undefined && bom.items.length !== before._count.items;
    if (diff || componentsChanged) {
      await auditService
        .record({
          action: 'bom.updated',
          entityType: 'BILL_OF_MATERIAL',
          entityId: id,
          before: {
            ...(diff?.before ?? {}),
            ...(componentsChanged ? { componentCount: before._count.items } : {}),
          },
          after: {
            bomNumber: before.bomNumber,
            ...(diff?.after ?? {}),
            ...(componentsChanged ? { componentCount: bom.items.length } : {}),
          },
        })
        .catch(() => {});
    }
    return { ...bom, versioned: false as const, supersededBomId: null };
  },

  /**
   * Supersede a recipe with a new version carrying the given changes.
   *
   * The copy is the point: a solo operator changing one ingredient should not
   * have to retype the other eleven, and an auditor should still be able to
   * read exactly what the previous version said.
   *
   * What the new version inherits, and what it does not:
   *  - components, batch size, warehouse and notes are copied, then overridden
   *    by whatever the caller sent;
   *  - the version number is the product's next, so `v4 replaced v3` reads off
   *    the numbers without comparing dates;
   *  - if the source was ACTIVE the new version becomes ACTIVE in its place, so
   *    production never falls into a gap with no live recipe. If it was not,
   *    the new one is a DRAFT — reviving an archived recipe is a decision, and
   *    `activate` is where that decision is made.
   *
   * The source is archived rather than deleted, and gains a `replacedByBomId`
   * pointer, so the orders that cite it stay explicable.
   */
  async revise(id: string, dto: z.infer<typeof reviseBomSchema> = {}) {
    const source = await prisma.billOfMaterial.findFirst({
      where: { id, deletedAt: null },
      select: {
        id: true, bomNumber: true, version: true, status: true, productId: true,
        outputQuantity: true, effectiveFrom: true, warehouseId: true, notes: true,
        items: {
          select: {
            variantId: true, quantity: true, unit: true, scrapPercent: true, notes: true,
          },
        },
      },
    });
    if (!source) throw new NotFoundError('Bill of materials');

    const items = dto.items
      ? dto.items
      : source.items.map((item) => ({
          variantId: item.variantId,
          quantity: Number(item.quantity),
          unit: item.unit,
          scrapPercent: Number(item.scrapPercent),
          notes: item.notes,
        }));
    if (items.length === 0) {
      throw new ValidationError('A bill of materials needs at least one component.');
    }
    await assertComponentsExist(items, source.productId);

    const latest = await prisma.billOfMaterial.findFirst({
      where: { productId: source.productId },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    const version = (latest?.version ?? source.version) + 1;
    const bomNumber = await nextBomNumber();
    const goLive = source.status === 'ACTIVE';
    const settings = goLive ? await manufacturingSettings.get() : null;

    const created = await prisma.$transaction(async (tx) => {
      const next = await tx.billOfMaterial.create({
        data: {
          organizationId: currentOrgId(),
          bomNumber,
          productId: source.productId,
          version,
          status: goLive ? 'ACTIVE' : 'DRAFT',
          effectiveFrom:
            dto.effectiveFrom !== undefined
              ? dto.effectiveFrom
              : goLive
                ? new Date()
                : null,
          outputQuantity:
            dto.outputQuantity !== undefined ? dto.outputQuantity : Number(source.outputQuantity),
          warehouseId: dto.warehouseId !== undefined ? dto.warehouseId : source.warehouseId,
          notes: dto.notes !== undefined ? dto.notes : source.notes,
          items: {
            create: items.map((item) => ({
              organizationId: currentOrgId(),
              variantId: item.variantId,
              quantity: item.quantity,
              unit: item.unit ?? null,
              scrapPercent: item.scrapPercent ?? 0,
              notes: item.notes ?? null,
            })),
          },
        },
        select: { ...bomSelect, items: { select: itemSelect } },
      });

      /*
       * Stand the old version down INSIDE the transaction.
       *
       * Two active versions of one recipe means the next order picks one
       * arbitrarily and nobody can say afterwards which, so the window in which
       * both are live must not exist at all — not even for the duration of a
       * second write. `deactivateOthers` skips the new row by id, and is only
       * called at all when the business has not opted into several live
       * recipes per product.
       */
      if (goLive && !settings?.allowMultipleActiveBoms) {
        await deactivateOthers(tx, source.productId, next.id);
      } else if (source.status !== 'ARCHIVED') {
        // Already-archived sources keep the timestamp they were archived with —
        // re-stamping it would claim the archiving happened now.
        await tx.billOfMaterial.update({
          where: { id: source.id },
          data: {
            status: 'ARCHIVED',
            archivedAt: new Date(),
            archivedByUserId: actor(),
          },
        });
      }
      await tx.billOfMaterial.update({
        where: { id: source.id },
        data: { replacedByBomId: next.id },
      });
      return next;
    });

    await auditService
      .record({
        action: 'bom.revised',
        entityType: 'BILL_OF_MATERIAL',
        entityId: created.id,
        before: {
          bomNumber: source.bomNumber,
          version: source.version,
          status: source.status,
          componentCount: source.items.length,
          outputQuantity: String(source.outputQuantity),
        },
        after: {
          bomNumber,
          version,
          status: created.status,
          componentCount: created.items.length,
          outputQuantity: String(created.outputQuantity),
          supersededBomId: source.id,
        },
        reason: dto.reason ?? null,
      })
      .catch(() => {});

    return {
      ...created,
      /** True when the change landed on a new version rather than this row. */
      versioned: true as const,
      supersededBomId: source.id,
      supersededVersion: source.version,
    };
  },

  /**
   * Make this the recipe production uses.
   *
   * Deactivates the other versions unless the business has allowed several at
   * once — which is a deliberate setting, because the cost of getting it wrong
   * is a run made to a recipe nobody can identify afterwards.
   */
  async activate(id: string) {
    const bom = await prisma.billOfMaterial.findFirst({
      where: { id, deletedAt: null },
      select: { id: true, productId: true, bomNumber: true, version: true, status: true, items: { select: { id: true } } },
    });
    if (!bom) throw new NotFoundError('Bill of materials');
    if (bom.items.length === 0) {
      throw new ValidationError('A bill of materials with no components cannot be activated.');
    }
    if (bom.status === 'ACTIVE') return this.get(id);

    const settings = await manufacturingSettings.get();
    const updated = await prisma.$transaction(async (tx) => {
      if (!settings.allowMultipleActiveBoms) {
        await deactivateOthers(tx, bom.productId, id);
      }
      return tx.billOfMaterial.update({
        where: { id },
        data: { status: 'ACTIVE', effectiveFrom: new Date() },
        select: { ...bomSelect, items: { select: itemSelect } },
      });
    });

    await auditService
      .record({
        action: 'bom.activated',
        entityType: 'BILL_OF_MATERIAL',
        entityId: id,
        before: { status: bom.status },
        after: { status: 'ACTIVE', version: bom.version },
      })
      .catch(() => {});
    return updated;
  },

  /**
   * Take a recipe out of circulation, keeping the record.
   *
   * An archived recipe cannot be chosen for a new order and does not appear in
   * the recipe list — but it is still readable, still returns its components,
   * and the orders that cite it still resolve. That last part is the whole
   * point, and it is why this no longer sets `deletedAt`: it used to, whenever
   * no order referenced the recipe, which made "archive" mean "make
   * unreadable" for exactly the recipes a person was most likely to archive by
   * mistake.
   *
   * ### Why in-progress orders do not block this
   *
   * They were considered and deliberately allowed. Archiving says "stop using
   * this for new runs", which is precisely the decision somebody makes while
   * last month's run is still finishing — and that run cannot be affected,
   * because its requirement was frozen onto the order when it was raised.
   * Refusing would block the normal case on work already under way. Instead the
   * count of live orders comes back in the response and goes into the audit
   * entry, so the UI can say "3 runs are still using this" and the record shows
   * that whoever archived it was told.
   */
  async archive(id: string, dto: z.infer<typeof archiveBomSchema> = {}) {
    const bom = await prisma.billOfMaterial.findFirst({
      where: { id, deletedAt: null },
      select: { id: true, status: true, bomNumber: true, version: true, productId: true },
    });
    if (!bom) throw new NotFoundError('Bill of materials');
    if (bom.status === 'ARCHIVED') {
      // Idempotent: archiving twice is the same request arriving twice, not an
      // error worth showing somebody.
      return {
        ...(await this.get(id)),
        alreadyArchived: true as const,
        openOrderCount: await openOrderCount(id),
      };
    }

    const openOrders = await openOrderCount(id);
    const updated = await prisma.billOfMaterial.update({
      where: { id },
      data: { status: 'ARCHIVED', archivedAt: new Date(), archivedByUserId: actor() },
      select: bomSelect,
    });

    await auditService
      .record({
        action: 'bom.archived',
        entityType: 'BILL_OF_MATERIAL',
        entityId: id,
        before: { status: bom.status },
        after: {
          status: 'ARCHIVED',
          bomNumber: bom.bomNumber,
          version: bom.version,
          /** Recorded so the entry shows the archiver was told. */
          openOrderCount: openOrders,
        },
        reason: dto.reason ?? null,
      })
      .catch(() => {});

    return {
      ...updated,
      alreadyArchived: false as const,
      /** Runs still citing this recipe. They keep their own frozen requirement. */
      openOrderCount: openOrders,
      warning:
        openOrders > 0
          ? `${openOrders} production order${openOrders === 1 ? '' : 's'} still use this recipe. ` +
            'They keep the recipe as it was and will finish normally; it simply cannot be chosen for a new order.'
          : null,
    };
  },

  /**
   * Put an archived recipe back.
   *
   * Comes back as a DRAFT, never straight to ACTIVE. Restoring a record and
   * deciding what the factory makes tomorrow are different decisions, and
   * `activate` is where the second one is made — it is also what stands the
   * current version down, which an unarchive has no business doing silently.
   *
   * Refused once the recipe has been superseded: v3 cannot come back while v4
   * exists and replaced it, because then the history says two different things.
   * Revise v4 instead.
   */
  async unarchive(id: string) {
    const bom = await prisma.billOfMaterial.findFirst({
      where: { id, deletedAt: null },
      select: { id: true, status: true, bomNumber: true, replacedByBomId: true },
    });
    if (!bom) throw new NotFoundError('Bill of materials');
    if (bom.status !== 'ARCHIVED') return this.get(id);
    if (bom.replacedByBomId) {
      const successor = await prisma.billOfMaterial.findFirst({
        where: { id: bom.replacedByBomId },
        select: { bomNumber: true, version: true },
      });
      throw new ConflictError(
        `${bom.bomNumber} was superseded by ${successor?.bomNumber ?? 'a later version'}` +
          `${successor ? ` (v${successor.version})` : ''} and cannot be restored. ` +
          'Revise the current version instead.',
      );
    }

    const updated = await prisma.billOfMaterial.update({
      where: { id },
      data: { status: 'DRAFT', archivedAt: null, archivedByUserId: null },
      select: { ...bomSelect, items: { select: itemSelect } },
    });
    await auditService
      .record({
        action: 'bom.unarchived',
        entityType: 'BILL_OF_MATERIAL',
        entityId: id,
        before: { status: 'ARCHIVED' },
        after: { status: 'DRAFT', bomNumber: bom.bomNumber },
      })
      .catch(() => {});
    return updated;
  },

  /**
   * What making `quantity` of the product needs.
   *
   * The scaling everything downstream depends on: production planning, the
   * shortage check and the procurement recommendation all ask this and then
   * compare the answer with stock. Scrap is included, because a recipe that
   * needs 100 bottles and loses 2% needs 102 to be bought.
   */
  /**
   * Delete a recipe outright.
   *
   * Archiving keeps a recipe that was used to make something, which is the
   * right default — a production order citing version 3 should still be able
   * to show what version 3 said. So this refuses whenever an order or a plan
   * points at it, and the message says which.
   *
   * Its own lines go with it: a `BillOfMaterialItem` has no meaning apart from
   * the recipe it belongs to.
   */
  async remove(id: string) {
    const bom = await prisma.billOfMaterial.findFirst({
      where: { id },
      select: { id: true, bomNumber: true, version: true, productId: true, product: { select: { name: true } } },
    });
    if (!bom) throw new NotFoundError('Recipe');

    const [orders, plans] = await Promise.all([
      prisma.productionOrder.count({ where: { bomId: id } }),
      prisma.productionPlan.count({ where: { bomId: id } }),
    ]);
    if (orders > 0 || plans > 0) {
      const used = [
        orders > 0 ? `${orders} production order${orders === 1 ? '' : 's'}` : '',
        plans > 0 ? `${plans} production plan${plans === 1 ? '' : 's'}` : '',
      ].filter(Boolean).join(' and ');
      throw new ConflictError(
        `${bom.bomNumber} cannot be deleted because ${used} refer to it. Archive it instead.`,
        { orders, plans },
      );
    }

    await prisma.$transaction(async (tx) => {
      await tx.billOfMaterialItem.deleteMany({ where: { bomId: id } });
      await tx.billOfMaterial.delete({ where: { id } });
    });

    /*
     * If that was the last recipe for the product, it is no longer something
     * the business makes — leaving the flag on would keep it in every "what do
     * you want to produce?" list with no recipe behind it.
     */
    const remaining = await prisma.billOfMaterial.count({ where: { productId: bom.productId } });
    if (remaining === 0) {
      await prisma.product.update({
        where: { id: bom.productId },
        data: { manufacturingEnabled: false },
      }).catch(() => undefined);
    }

    await auditService.record({
      action: 'bom.deleted',
      entityType: 'BILL_OF_MATERIAL',
      entityId: id,
      before: { bomNumber: bom.bomNumber, version: bom.version, product: bom.product?.name },
    }).catch(() => undefined);

    return { deleted: true, bomNumber: bom.bomNumber };
  },

  async requirementsFor(bomId: string, quantity: number) {
    const bom = await prisma.billOfMaterial.findFirst({
      where: { id: bomId, deletedAt: null },
      select: {
        id: true, outputQuantity: true, bomNumber: true, version: true,
        product: { select: { id: true, name: true } },
        items: { select: itemSelect },
      },
    });
    if (!bom) throw new NotFoundError('Bill of materials');

    const batchSize = Number(bom.outputQuantity);
    if (batchSize <= 0) {
      throw new ValidationError('This recipe has no output quantity, so nothing can be scaled from it.');
    }
    const multiplier = quantity / batchSize;

    return {
      bomId: bom.id,
      bomNumber: bom.bomNumber,
      version: bom.version,
      product: bom.product,
      /** What was asked for, and what the recipe is written for. */
      requestedQuantity: quantity,
      batchSize,
      items: bom.items.map((item) => {
        const base = Number(item.quantity) * multiplier;
        const scrap = base * (Number(item.scrapPercent) / 100);
        return {
          variantId: item.variant.id,
          sku: item.variant.sku,
          name: item.variant.product.name,
          manufacturingType: item.variant.product.manufacturingType,
          unit: item.unit ?? item.variant.product.unit,
          perBatch: Number(item.quantity),
          scrapPercent: Number(item.scrapPercent),
          /** Before wastage — what the recipe literally says. */
          baseQuantity: round3(base),
          scrapQuantity: round3(scrap),
          /** What actually has to be available. */
          requiredQuantity: round3(base + scrap),
        };
      }),
    };
  },
};

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** Only one active version per product, unless the business allows more. */
async function deactivateOthers(
  tx: { billOfMaterial: { updateMany: (args: never) => Promise<unknown> } },
  productId: string,
  exceptId: string | null,
) {
  await tx.billOfMaterial.updateMany({
    where: {
      productId,
      status: 'ACTIVE',
      ...(exceptId ? { id: { not: exceptId } } : {}),
    },
    // Stamped, not just flagged: every filter and ordering that hides archived
    // recipes reads `archivedAt`, so a version stood down by a successor has to
    // carry the same timestamp one archived by hand does.
    data: { status: 'ARCHIVED', archivedAt: new Date(), archivedByUserId: actor() },
  } as never);
}

/**
 * Has anything been made to this recipe yet?
 *
 * The line between "a draft somebody is still writing" and "a historical
 * document". Read from the real references — plans and orders — rather than
 * from `status`, because an order raised against a DRAFT recipe pins that
 * recipe just as firmly as an active one.
 */
async function isLocked(bomId: string): Promise<boolean> {
  const [orders, plans] = await Promise.all([
    prisma.productionOrder.count({ where: { bomId } }),
    prisma.productionPlan.count({ where: { bomId } }),
  ]);
  return orders > 0 || plans > 0;
}

/** Runs still citing this recipe that have not finished or been abandoned. */
async function openOrderCount(bomId: string): Promise<number> {
  return prisma.productionOrder.count({
    where: {
      bomId,
      deletedAt: null,
      status: { notIn: ['COMPLETED', 'CANCELLED'] },
    },
  });
}

/**
 * Components have to exist, and a product cannot be made out of itself.
 *
 * The self-reference check matters more than it looks: a BOM listing its own
 * output as an input produces a requirement calculation that never terminates
 * in any system that later tries to explode nested recipes.
 */
async function assertComponentsExist(
  items: { variantId: string }[],
  productId: string,
): Promise<void> {
  const ids = [...new Set(items.map((i) => i.variantId))];
  if (ids.length !== items.length) {
    throw new ValidationError('The same component is listed more than once.');
  }
  const found = await prisma.productVariant.findMany({
    where: { id: { in: ids }, deletedAt: null },
    select: { id: true, productId: true, sku: true },
  });
  if (found.length !== ids.length) {
    throw new ValidationError('One or more components no longer exist.');
  }
  const selfReference = found.find((v) => v.productId === productId);
  if (selfReference) {
    throw new ValidationError(
      `A product cannot be a component of itself (${selfReference.sku}).`,
    );
  }
}

async function nextBomNumber(): Promise<string> {
  const count = await prisma.billOfMaterial.count();
  for (let attempt = 0; attempt < 50; attempt++) {
    const candidate = `BOM-${String(count + 1 + attempt).padStart(5, '0')}`;
    const clash = await prisma.billOfMaterial.findFirst({
      where: { bomNumber: candidate },
      select: { id: true },
    });
    if (!clash) return candidate;
  }
  throw new ConflictError('Could not allocate a bill-of-materials number.');
}
