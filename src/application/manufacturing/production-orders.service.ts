import { z } from 'zod';
import { prisma } from '../../infrastructure/database/prisma';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../shared/errors';
import { auditDiff, auditService } from '../audit/audit.service';
import { currentOrgId } from '../billing/entitlements';
import { callerHasPermission } from '../roles/role-permissions';
import { bomService } from './bom.service';
import { availableIn } from './stock-ledger';
import type { ProductionOrderStatus } from '@prisma/client';
import { assertCanRead } from '../inventory/warehouse-access';
import { canCompleteProduction, canStartProduction, enforceGuard } from './production-guards';
import { requestContext } from '../../shared/context';
import {
  cancelOpenMaterialDocuments,
  outstandingMaterials,
  reverseMaterialIssues,
  type ReversalOrder,
} from './production-order-removal';

const actor = () => requestContext.get()?.userId ?? null;

/**
 * Production orders — a committed decision to make something.
 *
 * The requirement is worked out from the BOM when the order is raised and then
 * frozen onto the order. A recipe edited next month must not silently rewrite
 * what a run in progress was supposed to use, and a completed run has to stay
 * explicable against the recipe it was actually made to.
 */

export const createProductionOrderSchema = z.object({
  productId: z.string().min(1),
  /** Omitted, the product's active BOM is used. */
  bomId: z.string().min(1).optional(),
  plannedQuantity: z.coerce.number().positive(),
  planId: z.string().min(1).optional(),
  productionLineId: z.string().min(1).nullable().optional(),
  /** Where materials are drawn from. */
  /** Optional preference; allocation may use several warehouses. */
  warehouseId: z.string().min(1).nullable().optional(),
  /** Where finished goods are booked in. */
  finishedWarehouseId: z.string().min(1, 'A finished-goods warehouse is required'),
  startDate: z.coerce.date().nullable().optional(),
  expectedCompletionDate: z.coerce.date().nullable().optional(),
  responsibleEmployeeId: z.string().min(1).nullable().optional(),
  priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']).default('NORMAL'),
  notes: z.string().trim().max(2000).nullable().optional(),
});

export const updateProductionOrderSchema = createProductionOrderSchema
  .omit({ productId: true, bomId: true, planId: true })
  .partial();

export const listProductionOrdersSchema = z.object({
  status: z.enum([
    'DRAFT', 'APPROVED', 'READY', 'IN_PROGRESS', 'PAUSED', 'COMPLETED', 'CANCELLED',
  ]).optional(),
  productId: z.string().optional(),
  productionLineId: z.string().optional(),
  search: z.string().trim().max(120).optional(),
  createdFrom: z.coerce.date().optional(),
  createdTo: z.coerce.date().optional(),
  /**
   * The working list hides archived orders. Three states rather than two
   * because all three are things somebody actually asks for: what is on my
   * plate (default), everything including the tidied-away (`includeArchived`),
   * and the archive itself (`archived`), which is the screen you go to in order
   * to restore something.
   */
  includeArchived: z.coerce.boolean().default(false),
  archived: z.coerce.boolean().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

/**
 * Why a reason is required to delete and optional to archive.
 *
 * Deleting returns materials to store and takes an order off the books; a large
 * manufacturer will be asked, at audit, why. Archiving changes nothing about
 * what happened and is the tidying-up a one-person business does twenty times a
 * month — demanding a justification for it would be the nagging the whole
 * design is trying to avoid.
 */
/**
 * A boolean that honours `false`.
 *
 * `z.coerce.boolean()` is the convention in this codebase for query flags, and
 * it is fine for every one of them because they all default to false and are
 * only ever SENT in order to turn something on. It cannot be used here:
 * coercion is `Boolean(value)`, so the string `"false"` arrives as `true`, and
 * a flag that defaults to true would quietly ignore the one value anybody would
 * bother to send it. Getting this wrong means material silently not returned
 * to store, which is the kind of silent behaviour that costs a stock count to
 * find.
 */
const honestFlag = (fallback: boolean) =>
  z
    .union([z.boolean(), z.string(), z.number()])
    .optional()
    .transform((value) => {
      if (value === undefined || value === '') return fallback;
      if (typeof value === 'boolean') return value;
      if (typeof value === 'number') return value !== 0;
      return !['false', '0', 'no', 'off'].includes(value.trim().toLowerCase());
    });

export const deleteProductionOrderSchema = z.object({
  reason: z.string().trim().min(3, 'Say why this order is being deleted').max(500),
  /**
   * Defaults to returning materials, because leaving them out of the store
   * with no order to account for them is never what anybody wants. Set false
   * only when the stock has already been put back by hand — the response says
   * what moved either way.
   */
  returnMaterials: honestFlag(true),
});

export const archiveProductionOrderSchema = z.object({
  reason: z.string().trim().max(500).nullable().optional(),
});

/** Cancel may return materials too; same flag, same reason it is not coerced. */
export const returnMaterialsFlag = honestFlag(false);

const orderSelect = {
  id: true, orderNumber: true, status: true, priority: true,
  plannedQuantity: true, actualQuantity: true, rejectedQuantity: true,
  startDate: true, expectedCompletionDate: true, actualCompletionDate: true,
  responsibleEmployeeId: true, notes: true, createdAt: true,
  product: { select: { id: true, name: true, unit: true } },
  bom: { select: { id: true, bomNumber: true, version: true, status: true } },
  // The version frozen onto the order at creation. Read in preference to
  // `bom.version` by anything reporting on history: the BOM row is a live
  // record that may since have been superseded, this one cannot move.
  bomVersion: true,
  archivedAt: true,
  productionLine: { select: { id: true, name: true, code: true, status: true } },
  // Scalars, not relations: ProductionOrder holds warehouse ids without a
  // declared relation, and a printed label is not worth a foreign-key
  // migration — the client already has the warehouse list to resolve them.
  warehouseId: true,
  finishedWarehouseId: true,
  // Printed onto the job card so the operator can scan it at the machine.
  scanToken: true,
} as const;

/**
 * What may follow what.
 *
 * Written out rather than left to each handler because the order of a
 * production run is the thing that makes its numbers mean anything: material
 * cannot be consumed by a run that has not started, and a completed run cannot
 * quietly go back to being a draft.
 */
const TRANSITIONS: Record<ProductionOrderStatus, ProductionOrderStatus[]> = {
  DRAFT: ['APPROVED', 'CANCELLED'],
  APPROVED: ['READY', 'IN_PROGRESS', 'CANCELLED'],
  READY: ['IN_PROGRESS', 'CANCELLED'],
  IN_PROGRESS: ['PAUSED', 'COMPLETED', 'CANCELLED'],
  PAUSED: ['IN_PROGRESS', 'CANCELLED'],
  COMPLETED: [],
  CANCELLED: [],
};

/** The permission each transition actually requires. */
const STATUS_PERMISSION: Partial<Record<ProductionOrderStatus, string>> = {
  APPROVED: 'production.approve',
  READY: 'production.approve',
  IN_PROGRESS: 'production.start',
  // Pausing a running line is part of running it.
  PAUSED: 'production.start',
  COMPLETED: 'production.complete',
  CANCELLED: 'production.cancel',
};

const TRANSITION_VERB: Record<ProductionOrderStatus, string> = {
  DRAFT: 'edit', APPROVED: 'approve', READY: 'approve', IN_PROGRESS: 'start',
  PAUSED: 'pause', COMPLETED: 'complete', CANCELLED: 'cancel',
};

export const productionOrdersService = {
  async list(dto: z.infer<typeof listProductionOrdersSchema>) {
    return prisma.productionOrder.findMany({
      where: {
        deletedAt: null,
        ...(dto.archived
          ? { archivedAt: { not: null } }
          : dto.includeArchived
            ? {}
            : { archivedAt: null }),
        ...(dto.status ? { status: dto.status } : {}),
        ...(dto.productId ? { productId: dto.productId } : {}),
        ...(dto.productionLineId ? { productionLineId: dto.productionLineId } : {}),
        ...(dto.createdFrom || dto.createdTo ? { createdAt: { ...(dto.createdFrom ? { gte: dto.createdFrom } : {}), ...(dto.createdTo ? { lte: dto.createdTo } : {}) } } : {}),
        ...(dto.search
          ? {
              OR: [
                { orderNumber: { contains: dto.search, mode: 'insensitive' as const } },
                { product: { name: { contains: dto.search, mode: 'insensitive' as const } } },
              ],
            }
          : {}),
      },
      select: orderSelect,
      orderBy: { createdAt: 'desc' },
      take: dto.limit,
    });
  },

  async get(id: string) {
    const order = await prisma.productionOrder.findFirst({
      where: { id, deletedAt: null },
      select: {
        ...orderSelect,
        warehouseId: true,
        finishedWarehouseId: true,
        materials: {
          select: {
            id: true, requiredQuantity: true, issuedQuantity: true,
            consumedQuantity: true, receivedQuantity: true, unit: true,
            variant: {
              select: {
                id: true, sku: true,
                product: { select: { id: true, name: true, unit: true } },
              },
            },
          },
        },
      },
    });
    if (!order) throw new NotFoundError('Production order');
    const start = canStartProduction(order);
    const complete = canCompleteProduction(order);
    /*
     * Hints, not the enforcement.
     *
     * The UI uses these to decide which buttons to draw; `remove` and `archive`
     * each re-derive the same answer from the record when actually called, so a
     * caller that ignores them gets a 409 rather than a deleted run.
     */
    const running = order.status === 'IN_PROGRESS' || order.status === 'PAUSED';
    const started =
      running ||
      order.status === 'COMPLETED' ||
      Number(order.actualQuantity) > 0 ||
      order.materials.some((m) => Number(m.consumedQuantity) > 0);
    return {
      ...order,
      setupRequired: !order.warehouseId || !order.finishedWarehouseId,
      capabilities: {
        start,
        recordOutput: start,
        complete,
        /** Only an order that never ran may be deleted. */
        delete: !started,
        /** Archive is for an order nobody is working on right now. */
        archive: !running && order.archivedAt === null,
        unarchive: order.archivedAt !== null,
      },
    };
  },

  /**
   * Raise an order and freeze what it needs.
   *
   * The requirement is computed here, once, and stored. Recomputing it on
   * every read would mean a run's own history changed whenever the recipe did.
   */
  async create(dto: z.infer<typeof createProductionOrderSchema>) {
    const product = await prisma.product.findFirst({
      where: { id: dto.productId, deletedAt: null },
      select: { id: true, name: true, manufacturingEnabled: true, manufacturingType: true },
    });
    if (!product) throw new NotFoundError('Product');
    if (product.manufacturingType === 'RAW_MATERIAL') {
      throw new ValidationError('A raw material cannot be the finished output of a production order.');
    }
    await Promise.all([
      ...(dto.warehouseId ? [assertProductionWarehouse(dto.warehouseId, 'preferred raw-material')] : []),
      assertProductionWarehouse(dto.finishedWarehouseId, 'finished-goods'),
    ]);

    const bom = dto.bomId
      ? await prisma.billOfMaterial.findFirst({
          where: { id: dto.bomId, deletedAt: null },
          select: { id: true, productId: true, status: true, version: true, bomNumber: true },
        })
      : await bomService.activeFor(dto.productId);

    if (!bom) {
      throw new ValidationError(
        `${product.name} has no active bill of materials, so there is no way to know what making it needs.`,
      );
    }
    if (bom.productId !== dto.productId) {
      throw new ValidationError('That bill of materials is for a different product.');
    }
    /*
     * An archived recipe is history, not a choice.
     *
     * Checked here rather than left to the UI hiding it: this is the server-side
     * half of what archiving means, and without it the recipe stays selectable
     * by anyone who kept the id — a stale browser tab is enough. The message
     * names the remedy, because "that recipe is archived" on its own leaves
     * somebody stuck in front of a product they need to make.
     */
    if (bom.status === 'ARCHIVED') {
      const current = await bomService.activeFor(dto.productId);
      throw new ValidationError(
        `${bom.bomNumber} (v${bom.version}) is archived and cannot be used for a new order. ` +
          (current
            ? `Use the current recipe ${current.bomNumber} (v${current.version}) instead.`
            : `Restore it, or activate a recipe for ${product.name}, first.`),
      );
    }

    const requirements = await bomService.requirementsFor(bom.id, dto.plannedQuantity);
    const orderNumber = await nextOrderNumber();

    const order = await prisma.$transaction(async (tx) =>
      tx.productionOrder.create({
        data: {
          organizationId: currentOrgId(),
          orderNumber,
          planId: dto.planId ?? null,
          productId: dto.productId,
          bomId: bom.id,
          bomVersion: bom.version,
          plannedQuantity: dto.plannedQuantity,
          productionLineId: dto.productionLineId ?? null,
          warehouseId: dto.warehouseId ?? null,
          finishedWarehouseId: dto.finishedWarehouseId,
          startDate: dto.startDate ?? null,
          expectedCompletionDate: dto.expectedCompletionDate ?? null,
          responsibleEmployeeId: dto.responsibleEmployeeId ?? null,
          priority: dto.priority,
          notes: dto.notes ?? null,
          materials: {
            create: requirements.items.map((item) => ({
              organizationId: currentOrgId(),
              variantId: item.variantId,
              requiredQuantity: item.requiredQuantity,
              unit: item.unit ?? null,
            })),
          },
        },
        select: orderSelect,
      }),
    );

    await auditService
      .record({
        action: 'production_order.created',
        entityType: 'PRODUCTION_ORDER',
        entityId: order.id,
        after: {
          orderNumber, product: product.name,
          plannedQuantity: dto.plannedQuantity,
          bom: requirements.bomNumber, bomVersion: requirements.version,
          materials: requirements.items.length,
        },
      })
      .catch(() => {});
    return order;
  },

  async update(id: string, dto: z.infer<typeof updateProductionOrderSchema>) {
    const before = await prisma.productionOrder.findFirst({
      where: { id, deletedAt: null },
      select: {
        id: true, status: true, orderNumber: true,
        // Read so the audit entry can say what actually changed rather than
        // merely that something did.
        plannedQuantity: true, productionLineId: true, warehouseId: true,
        finishedWarehouseId: true, startDate: true, expectedCompletionDate: true,
        responsibleEmployeeId: true, priority: true, notes: true,
      },
    });
    if (!before) throw new NotFoundError('Production order');
    if (before.status === 'COMPLETED' || before.status === 'CANCELLED') {
      throw new ValidationError(`A ${before.status.toLowerCase()} production order cannot be changed.`);
    }
    if (dto.warehouseId) await assertProductionWarehouse(dto.warehouseId, 'raw-material');
    if (dto.finishedWarehouseId) await assertProductionWarehouse(dto.finishedWarehouseId, 'finished-goods');

    const order = await prisma.productionOrder.update({
      where: { id },
      data: {
        ...(dto.plannedQuantity !== undefined ? { plannedQuantity: dto.plannedQuantity } : {}),
        ...(dto.productionLineId !== undefined ? { productionLineId: dto.productionLineId } : {}),
        ...(dto.warehouseId !== undefined ? { warehouseId: dto.warehouseId } : {}),
        ...(dto.finishedWarehouseId !== undefined ? { finishedWarehouseId: dto.finishedWarehouseId } : {}),
        ...(dto.startDate !== undefined ? { startDate: dto.startDate } : {}),
        ...(dto.expectedCompletionDate !== undefined ? { expectedCompletionDate: dto.expectedCompletionDate } : {}),
        ...(dto.responsibleEmployeeId !== undefined ? { responsibleEmployeeId: dto.responsibleEmployeeId } : {}),
        ...(dto.priority !== undefined ? { priority: dto.priority } : {}),
        ...(dto.notes !== undefined ? { notes: dto.notes } : {}),
      },
      select: orderSelect,
    });
    const diff = auditDiff(before as never, order as never, [
      'plannedQuantity', 'productionLineId', 'warehouseId', 'finishedWarehouseId',
      'startDate', 'expectedCompletionDate', 'responsibleEmployeeId', 'priority', 'notes',
    ]);
    // A save that changed nothing is not worth an audit entry.
    if (diff) {
      await auditService
        .record({
          action: 'production_order.updated',
          entityType: 'PRODUCTION_ORDER',
          entityId: id,
          before: diff.before,
          after: { orderNumber: before.orderNumber, ...diff.after },
        })
        .catch(() => {});
    }
    return order;
  },

  /**
   * Can this run actually go ahead? (§7)
   *
   * Compares what the order froze against what is really on the shelf, and
   * says so per material. Deliberately reports rather than refuses: a shortage
   * is information a planner acts on — by buying, by requisitioning from
   * another store, or by running a smaller batch — not an error.
   */
  async materialCheck(id: string) {
    const order = await prisma.productionOrder.findFirst({
      where: { id, deletedAt: null },
      select: {
        id: true, orderNumber: true, warehouseId: true, plannedQuantity: true,
        product: { select: { id: true, name: true } },
        materials: {
          select: {
            requiredQuantity: true, issuedQuantity: true, unit: true,
            variant: {
              select: {
                id: true, sku: true,
                product: { select: { id: true, name: true, unit: true, safetyStock: true } },
              },
            },
          },
        },
      },
    });
    if (!order) throw new NotFoundError('Production order');

    const lines = await Promise.all(
      order.materials.map(async (material) => {
        const variantId = material.variant.id;
        const required = Number(material.requiredQuantity);
        const alreadyIssued = Number(material.issuedQuantity);
        const outstanding = Math.max(0, required - alreadyIssued);

        // Stock in the order's own store when it has one; across the business
        // when it does not, since that is the honest answer to "do we have it".
        const stock = order.warehouseId
          ? await availableIn(prisma as never, order.warehouseId, variantId)
          : await totalAvailable(variantId);

        // What is already on its way in, from purchase orders not yet received.
        const incoming = await incomingQuantity(variantId);
        const shortfall = Math.max(0, outstanding - stock.available);
        const afterIncoming = stock.available + incoming;
        const safety = Number(material.variant.product.safetyStock ?? 0);

        return {
          variantId,
          sku: material.variant.sku,
          name: material.variant.product.name,
          unit: material.unit ?? material.variant.product.unit,
          requiredQuantity: round3(required),
          issuedQuantity: round3(alreadyIssued),
          outstandingQuantity: round3(outstanding),
          availableQuantity: round3(stock.available),
          reservedQuantity: round3(stock.reserved),
          incomingQuantity: round3(incoming),
          availableAfterIncoming: round3(afterIncoming),
          shortfallQuantity: round3(shortfall),
          status: statusFor({ outstanding, available: stock.available, incoming, safety }),
        };
      }),
    );

    const shortages = lines.filter((l) => l.shortfallQuantity > 0);
    return {
      productionOrderId: order.id,
      orderNumber: order.orderNumber,
      product: order.product,
      plannedQuantity: Number(order.plannedQuantity),
      /** True when every material is there — the only case that needs no thought. */
      canProceed: shortages.length === 0,
      shortageCount: shortages.length,
      items: lines,
    };
  },

  /**
   * Move an order along, refusing anything the lifecycle does not allow.
   *
   * `returnMaterials` is honoured only for a cancel, and it is the answer to the
   * complaint that follows deletion: a run that HAS started cannot be deleted,
   * so it gets cancelled — and cancelling it used to leave whatever was issued
   * sitting on the line, out of the store, against an order nobody will ever
   * finish. Opt in and the unconsumed material goes back where it came from, by
   * the same reversal the delete path uses. Not the default, because a cancelled
   * run is often cancelled with material genuinely still at the machine, and
   * booking it back into a store it is not physically in would be a lie the
   * stock count later has to unpick.
   */
  async transition(
    id: string,
    to: ProductionOrderStatus,
    reason?: string,
    options: { returnMaterials?: boolean } = {},
  ) {
    /*
     * Approving, starting, completing and cancelling share one endpoint, and
     * the route guard is ANY-of — so without this check somebody trusted only
     * to cancel a run could approve and start one instead. The permission is
     * chosen by what is actually being asked for.
     */
    const needed = STATUS_PERMISSION[to];
    if (needed && !(await callerHasPermission(needed))) {
      throw new ForbiddenError(`You do not have permission to ${TRANSITION_VERB[to]} a production order`);
    }

    const order = await prisma.productionOrder.findFirst({
      where: { id, deletedAt: null },
      select: {
        id: true, status: true, orderNumber: true, warehouseId: true,
        finishedWarehouseId: true, plannedQuantity: true, actualQuantity: true,
        materials: { select: { requiredQuantity: true, issuedQuantity: true, receivedQuantity: true } },
      },
    });
    if (!order) throw new NotFoundError('Production order');

    const allowed = TRANSITIONS[order.status];
    if (!allowed.includes(to)) {
      throw new ConflictError(
        allowed.length === 0
          ? `${order.orderNumber} is ${order.status.toLowerCase()} and cannot change.`
          : `A ${order.status.toLowerCase()} order can only become ${allowed
              .map((s) => s.toLowerCase())
              .join(' or ')}.`,
      );
    }
    if (to === 'IN_PROGRESS') enforceGuard(canStartProduction(order));
    if (to === 'COMPLETED') enforceGuard(canCompleteProduction(order));

    const returnMaterials = to === 'CANCELLED' && options.returnMaterials === true;
    const { updated, reversal } = await prisma.$transaction(async (tx) => {
      const row = await tx.productionOrder.update({
        where: { id },
        data: {
          status: to,
          ...(to === 'IN_PROGRESS' && !order.status.startsWith('PAUSED')
            ? { startDate: new Date() }
            : {}),
          ...(to === 'COMPLETED' ? { actualCompletionDate: new Date() } : {}),
        },
        select: orderSelect,
      });
      if (!returnMaterials) return { updated: row, reversal: null };

      // Re-read inside the transaction: the reversal needs the material rows
      // and the ids of its own documents, and both have to be the state the
      // cancel is committing against.
      const full = await tx.productionOrder.findFirstOrThrow({
        where: { id },
        select: {
          id: true, organizationId: true, orderNumber: true, warehouseId: true,
          materials: {
            select: {
              id: true, variantId: true, issuedQuantity: true,
              consumedQuantity: true, receivedQuantity: true,
              variant: { select: { sku: true } },
            },
          },
        },
      });
      const result = await reverseMaterialIssues(
        tx,
        full,
        `Production order ${full.orderNumber} cancelled: ${reason ?? 'no reason given'}`,
      );
      await cancelOpenMaterialDocuments(tx, id);
      return { updated: row, reversal: result };
    });

    await auditService
      .record({
        action: `production_order.${to.toLowerCase()}`,
        entityType: 'PRODUCTION_ORDER',
        entityId: id,
        before: { status: order.status },
        after: {
          status: to,
          ...(reversal
            ? {
                materialsReturned: reversal.totalQuantity,
                returnDocuments: reversal.returnNumbers,
              }
            : {}),
        },
        reason: reason ?? null,
      })
      .catch(() => {});
    return reversal
      ? {
          ...updated,
          materialsReturned: reversal.totalQuantity,
          returns: reversal.returnNumbers,
        }
      : updated;
  },

  /**
   * What deleting this order would do, without doing any of it.
   *
   * The screen somebody reads before agreeing: whether the order may be deleted
   * at all, and exactly which material goes back to which store. A GET, so
   * looking never moves stock — the same reasoning as the procurement
   * recommendations endpoint.
   */
  async removalPreview(id: string) {
    const order = await loadForRemoval(id);
    const blocked = startedEvidence(order);
    const { lines, unattributed } = await prisma.$transaction((tx) =>
      outstandingMaterials(tx, toReversalOrder(order)),
    );

    const variants = lines.length
      ? await prisma.productVariant.findMany({
          where: { id: { in: [...new Set(lines.map((l) => l.variantId))] } },
          select: { id: true, sku: true, product: { select: { name: true, unit: true } } },
        })
      : [];
    const warehouses = lines.length
      ? await prisma.warehouse.findMany({
          where: { id: { in: [...new Set(lines.map((l) => l.warehouseId))] } },
          select: { id: true, name: true, code: true },
        })
      : [];

    return {
      productionOrderId: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      archivedAt: order.archivedAt,
      canDelete: blocked === null,
      /** Why not, and what to do instead. Null when deletion is allowed. */
      blockedReason: blocked,
      /** Archive is the answer whenever delete is refused. */
      canArchive: order.status !== 'IN_PROGRESS' && order.status !== 'PAUSED',
      returns: lines.map((line) => ({
        ...line,
        warehouse: warehouses.find((w) => w.id === line.warehouseId) ?? null,
        sku: variants.find((v) => v.id === line.variantId)?.sku ?? null,
        name: variants.find((v) => v.id === line.variantId)?.product.name ?? null,
        unit: variants.find((v) => v.id === line.variantId)?.product.unit ?? null,
      })),
      /** Issued with no movement to say from where; blocks an automatic return. */
      unattributed,
    };
  },

  /**
   * Delete an order that has not started, giving its materials back.
   *
   * ### "Has not started" is decided here, from the record
   *
   * Not from the status alone, and certainly not from whichever button the UI
   * chose to show. An order has started if its status says so, if any output
   * was recorded against it, if any material was consumed, or if a batch or an
   * inspection exists for it — any one of those is a fact about the world that
   * deleting the order would make inexplicable. A cancelled order that never
   * ran has none of them, and may go.
   *
   * ### Why the deletion is soft
   *
   * The `StockMovement` rows this order caused reference it by id, including
   * the returns written a few lines below. Removing the row would orphan them
   * and leave an inventory movement nobody could trace to a cause, which is
   * exactly what the ledger exists to prevent — and the cascade would also take
   * the consumption, output and costing history with it. So the row stays,
   * carrying who removed it and why, and every read filters it out. To the
   * person who asked, it is gone.
   *
   * ### Idempotent
   *
   * A repeat of the same request returns the same answer instead of a 404: a
   * double-tapped button, or a retried request, must not read as a failure. The
   * material reversal is independently idempotent — once reversed, the net
   * displacement is zero and nothing moves.
   */
  async remove(id: string, dto: z.infer<typeof deleteProductionOrderSchema>) {
    const existing = await prisma.productionOrder.findFirst({
      where: { id },
      select: { id: true, orderNumber: true, deletedAt: true, planId: true },
    });
    if (!existing) throw new NotFoundError('Production order');
    if (existing.deletedAt) {
      return {
        deleted: true as const,
        alreadyDeleted: true as const,
        orderNumber: existing.orderNumber,
        returns: [] as string[],
        returnedQuantity: 0,
        cancelledDocuments: { requisitions: 0, issues: 0, returns: 0 },
      };
    }

    const order = await loadForRemoval(id);
    const blocked = startedEvidence(order);
    if (blocked) throw new ConflictError(blocked);

    const result = await prisma.$transaction(async (tx) => {
      const reversal = dto.returnMaterials
        ? await reverseMaterialIssues(
            tx,
            toReversalOrder(order),
            `Production order ${order.orderNumber} deleted: ${dto.reason}`,
          )
        : { returnIds: [], returnNumbers: [], lines: [], totalQuantity: 0 };

      /*
       * Refuse rather than strand the stock.
       *
       * Opting out of the return is for the case where somebody has already put
       * the material back by hand. If material is still out and they asked not
       * to return it, the order would disappear and the stock would have no
       * reason to be missing — so say so instead, and name the two ways out.
       */
      if (!dto.returnMaterials) {
        const { lines } = await outstandingMaterials(tx, toReversalOrder(order));
        if (lines.length > 0) {
          const total = lines.reduce((sum, line) => sum + line.quantity, 0);
          throw new ValidationError(
            `${order.orderNumber} still has ${round3(total)} of material out of store. ` +
              'Delete it with materials returned, or record the return yourself first — ' +
              'deleting it now would leave that stock unaccounted for.',
          );
        }
      }

      const cancelledDocuments = await cancelOpenMaterialDocuments(tx, id);

      await tx.productionOrder.update({
        where: { id },
        data: {
          deletedAt: new Date(),
          deletedByUserId: actor(),
          deletionReason: dto.reason,
        },
      });

      /*
       * A plan whose only order has gone should be raisable again.
       *
       * `raiseOrder` moves an APPROVED plan to IN_PROGRESS and then refuses any
       * status but APPROVED or IN_PROGRESS, so a plan left IN_PROGRESS with no
       * surviving order is a dead end: it cannot be raised again and it cannot
       * be re-approved. Standing it back down to APPROVED is the state it was
       * in before the order existed, which is the whole point of unwinding one.
       */
      if (order.planId) {
        const remaining = await tx.productionOrder.count({
          where: { planId: order.planId, deletedAt: null, id: { not: id } },
        });
        if (remaining === 0) {
          await tx.productionPlan.updateMany({
            where: { id: order.planId, status: 'IN_PROGRESS' },
            data: { status: 'APPROVED' },
          });
        }
      }

      return { reversal, cancelledDocuments };
    });

    await auditService
      .record({
        action: 'production_order.deleted',
        entityType: 'PRODUCTION_ORDER',
        entityId: id,
        before: {
          orderNumber: order.orderNumber,
          status: order.status,
          plannedQuantity: String(order.plannedQuantity),
          bom: order.bom?.bomNumber ?? null,
          bomVersion: order.bomVersion,
        },
        after: {
          deleted: true,
          materialsReturned: result.reversal.totalQuantity,
          returnDocuments: result.reversal.returnNumbers,
          cancelledDocuments: result.cancelledDocuments,
        },
        reason: dto.reason,
      })
      .catch(() => {});

    return {
      deleted: true as const,
      alreadyDeleted: false as const,
      orderNumber: order.orderNumber,
      returns: result.reversal.returnNumbers,
      returnedQuantity: result.reversal.totalQuantity,
      cancelledDocuments: result.cancelledDocuments,
    };
  },

  /**
   * Take a finished or abandoned order out of the working list.
   *
   * Nothing about what happened changes: the output, the consumption, the cost
   * and the stock movements all stay exactly as they are, and the order is
   * still readable and still reportable. This is the tidying-up that keeps a
   * production list usable after a few hundred runs, which is why it needs no
   * reason and returns no materials.
   *
   * Refused for a run that is actually going on. Hiding a job in progress from
   * the list people work off is how a run gets forgotten with material sitting
   * on the line — pause or cancel it first, which is a decision somebody makes
   * knowingly.
   */
  async archive(id: string, dto: z.infer<typeof archiveProductionOrderSchema> = {}) {
    const order = await prisma.productionOrder.findFirst({
      where: { id, deletedAt: null },
      select: { id: true, orderNumber: true, status: true, archivedAt: true },
    });
    if (!order) throw new NotFoundError('Production order');
    if (order.archivedAt) return { ...(await this.get(id)), alreadyArchived: true as const };
    if (order.status === 'IN_PROGRESS' || order.status === 'PAUSED') {
      throw new ConflictError(
        `${order.orderNumber} is still running. Complete or cancel it before archiving — ` +
          'an order taken off the working list while material is on the line is one nobody comes back to.',
      );
    }

    await prisma.productionOrder.update({
      where: { id },
      data: { archivedAt: new Date(), archivedByUserId: actor() },
    });
    await auditService
      .record({
        action: 'production_order.archived',
        entityType: 'PRODUCTION_ORDER',
        entityId: id,
        before: { archived: false },
        after: { archived: true, orderNumber: order.orderNumber, status: order.status },
        reason: dto.reason ?? null,
      })
      .catch(() => {});
    return { ...(await this.get(id)), alreadyArchived: false as const };
  },

  /** Put an archived order back on the working list. */
  async unarchive(id: string) {
    const order = await prisma.productionOrder.findFirst({
      where: { id, deletedAt: null },
      select: { id: true, orderNumber: true, archivedAt: true },
    });
    if (!order) throw new NotFoundError('Production order');
    if (!order.archivedAt) return this.get(id);

    await prisma.productionOrder.update({
      where: { id },
      data: { archivedAt: null, archivedByUserId: null },
    });
    await auditService
      .record({
        action: 'production_order.unarchived',
        entityType: 'PRODUCTION_ORDER',
        entityId: id,
        before: { archived: true },
        after: { archived: false, orderNumber: order.orderNumber },
      })
      .catch(() => {});
    return this.get(id);
  },
};

/**
 * Everything the delete path needs to decide, in one read.
 *
 * Including the evidence of a start, because that decision must not depend on
 * a second query that could see a different moment.
 */
async function loadForRemoval(id: string) {
  const order = await prisma.productionOrder.findFirst({
    where: { id, deletedAt: null },
    select: {
      id: true, organizationId: true, orderNumber: true, status: true,
      planId: true, warehouseId: true, plannedQuantity: true, actualQuantity: true,
      archivedAt: true, bomVersion: true,
      bom: { select: { bomNumber: true, version: true } },
      materials: {
        select: {
          id: true, variantId: true, issuedQuantity: true,
          consumedQuantity: true, receivedQuantity: true,
          variant: { select: { sku: true } },
        },
      },
      _count: { select: { outputs: true, batches: true, inspections: true } },
    },
  });
  if (!order) throw new NotFoundError('Production order');
  return order;
}

type RemovalCandidate = Awaited<ReturnType<typeof loadForRemoval>>;

const toReversalOrder = (order: RemovalCandidate): ReversalOrder => ({
  id: order.id,
  organizationId: order.organizationId,
  orderNumber: order.orderNumber,
  warehouseId: order.warehouseId,
  materials: order.materials,
});

/**
 * Has this run begun, in any sense that matters?
 *
 * Returns the message explaining why it cannot be deleted, or null if it can.
 * Deliberately a list of independent facts rather than a status check: the
 * status is the intention, and these are the traces a run leaves behind. Any
 * one of them means deleting the order would leave something — a batch, an
 * inspection, consumed material — pointing at a run that officially never
 * happened.
 *
 * `startDate` is NOT evidence. It is set when an order is raised from a plan,
 * as the date production is *meant* to begin, so treating it as proof of a
 * start would block deleting exactly the orders most likely to be raised in
 * error.
 */
function startedEvidence(order: RemovalCandidate): string | null {
  const remedy =
    `Cancel it instead, and archive it once it is closed — deleting a run that has begun ` +
    `would leave its output, batches or consumption pointing at an order that no longer exists.`;

  if (order.status === 'IN_PROGRESS' || order.status === 'PAUSED') {
    return `${order.orderNumber} is in progress. ${remedy}`;
  }
  if (order.status === 'COMPLETED') {
    return `${order.orderNumber} is completed. ${remedy}`;
  }
  if (Number(order.actualQuantity) > 0) {
    return `${order.orderNumber} has ${Number(order.actualQuantity)} units of output recorded. ${remedy}`;
  }
  if (order._count.outputs > 0) {
    return `${order.orderNumber} has production output recorded against it. ${remedy}`;
  }
  if (order.materials.some((m) => Number(m.consumedQuantity) > 0)) {
    return `${order.orderNumber} has material consumed against it. ${remedy}`;
  }
  if (order._count.batches > 0) {
    return `${order.orderNumber} has batches raised against it. ${remedy}`;
  }
  if (order._count.inspections > 0) {
    return `${order.orderNumber} has quality inspections against it. ${remedy}`;
  }
  return null;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * How worried to be about one material.
 *
 * `LOW_STOCK` exists so that "you have exactly enough, and nothing spare"
 * does not read the same as "you are comfortable" — running a business to
 * zero is how the next order becomes an emergency.
 */
function statusFor(input: {
  outstanding: number;
  available: number;
  incoming: number;
  safety: number;
}): 'AVAILABLE' | 'LOW_STOCK' | 'INCOMING' | 'SHORTAGE' | 'UNAVAILABLE' {
  if (input.outstanding <= 0) return 'AVAILABLE';
  if (input.available >= input.outstanding + input.safety) return 'AVAILABLE';
  if (input.available >= input.outstanding) return 'LOW_STOCK';
  if (input.available + input.incoming >= input.outstanding) return 'INCOMING';
  if (input.available > 0) return 'SHORTAGE';
  return 'UNAVAILABLE';
}

/** Usable stock of one material across every warehouse. */
async function totalAvailable(variantId: string) {
  const levels = await prisma.stockLevel.findMany({
    where: { variantId },
    select: { quantity: true, reserved: true },
  });
  const quantity = levels.reduce((sum, l) => sum + Number(l.quantity), 0);
  const reserved = levels.reduce((sum, l) => sum + Number(l.reserved), 0);
  return { quantity, reserved, available: quantity - reserved };
}

/**
 * What is already bought but not yet arrived.
 *
 * Read from the existing purchase orders rather than a manufacturing-specific
 * table: an order placed by the buying team is the same fact whether or not it
 * was placed for a production run.
 */
async function incomingQuantity(variantId: string): Promise<number> {
  const items = await prisma.purchaseOrderItem.findMany({
    where: {
      variantId,
      // Only orders actually outstanding: a draft is not incoming stock, and a
      // received or cancelled one is not either.
      purchaseOrder: { status: { in: ['ORDERED', 'PARTIALLY_RECEIVED'] } },
    },
    select: { quantity: true, receivedQty: true },
  });
  return items.reduce(
    (sum, item) => sum + Math.max(0, Number(item.quantity) - Number(item.receivedQty)),
    0,
  );
}

async function nextOrderNumber(): Promise<string> {
  const count = await prisma.productionOrder.count();
  for (let attempt = 0; attempt < 50; attempt++) {
    const candidate = `PROD-${String(count + 1 + attempt).padStart(5, '0')}`;
    const clash = await prisma.productionOrder.findFirst({
      where: { orderNumber: candidate },
      select: { id: true },
    });
    if (!clash) return candidate;
  }
  throw new ConflictError('Could not allocate a production order number.');
}

async function assertProductionWarehouse(id: string, label: string): Promise<void> {
  await assertCanRead(id);
  const warehouse = await prisma.warehouse.findFirst({
    where: { id, deletedAt: null, isActive: true },
    select: { id: true },
  });
  if (!warehouse) throw new ValidationError(`Select an active ${label} warehouse belonging to this business.`);
}
