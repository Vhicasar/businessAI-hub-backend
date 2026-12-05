import { randomBytes } from 'node:crypto';
import { requestContext } from '../../shared/context';
import { ValidationError } from '../../shared/errors';
import { nextManufacturingDocumentNumber } from '../documents/document-number.service';
import { applyMovement, type Tx } from './stock-ledger';

/**
 * Handing a production order's materials back to the stores it took them from.
 *
 * Used when an order is deleted, and offered when one is cancelled. Kept apart
 * from `production-orders.service` because it is the only piece of the delete
 * that touches stock, and it has one rule it must not break: **inventory and
 * valuation have to end up exactly where they would have been had the order
 * never been raised.**
 *
 * ## Why the quantities are read from stock movements, not from the order
 *
 * `ProductionMaterial.issuedQuantity` says HOW MUCH left a store; it does not
 * say WHICH store. And an order can draw from several — the managed
 * requisition flow deliberately splits one requisition into a
 * `ProductionMaterialIssue` per warehouse, each decrementing its own balance.
 * Returning everything to `order.warehouseId` would put sugar back in a store
 * it never came out of: the business-wide total would look right and both
 * stores' counts would be wrong, which is worse than a visible error.
 *
 * So the originating location is recovered from the ledger — the `StockMovement`
 * rows this order caused — and netted per (warehouse, variant). A negative net
 * means that much of that material is still out of that store. This is also
 * what makes the operation naturally idempotent: once reversed, the net is
 * zero, and a second attempt moves nothing.
 *
 * ## Why it is capped by what has not been consumed
 *
 * Consumption records material going INTO the product and moves no stock, so
 * the ledger alone cannot tell "still sitting on the line" from "already in the
 * mix". Each material's return is therefore capped at
 * `issuedQuantity - consumedQuantity`, the same figure
 * `materialConsumptionService.returnToStore` uses. For a delete that cap is the
 * whole issued quantity, because an order that has not started cannot have
 * consumed anything; for a cancel mid-run it is what is genuinely left over.
 *
 * ## Why all-or-nothing
 *
 * Every caller runs this inside its own transaction, and a partial return is
 * never the right answer: the order is going away (or being abandoned), so
 * either everything it is still holding goes back or nothing does and the
 * person is told which line is in the way. A half-returned order would leave
 * inventory wrong in a way nobody would notice until a stock count.
 */

const actor = () => requestContext.get()?.userId ?? null;
const n = (value: unknown) => Number(value ?? 0);
/** Decimal(12,3) in the database, so a thousandth is the smallest real unit. */
const TOLERANCE = 1e-4;
const round3 = (value: number) => Math.round(value * 1000) / 1000;

export interface ReversalOrder {
  id: string;
  organizationId: string;
  orderNumber: string;
  warehouseId: string | null;
  materials: Array<{
    id: string;
    variantId: string;
    issuedQuantity: unknown;
    consumedQuantity: unknown;
    receivedQuantity: unknown;
    variant?: { sku: string } | null;
  }>;
}

export interface ReturnedLine {
  warehouseId: string;
  variantId: string;
  quantity: number;
}

export interface ReversalResult {
  /** One document per originating warehouse, already marked received. */
  returnIds: string[];
  returnNumbers: string[];
  lines: ReturnedLine[];
  totalQuantity: number;
}

/**
 * What this order is still holding, and where each part of it came from.
 *
 * Exported so the delete and cancel endpoints can show a person what would
 * move before they agree to it — a GET must never be the thing that moves
 * stock.
 */
export async function outstandingMaterials(
  tx: Tx,
  order: ReversalOrder,
): Promise<{ lines: ReturnedLine[]; unattributed: Array<{ variantId: string; quantity: number }> }> {
  const displacement = await netDisplacement(tx, order.id);
  const lines: ReturnedLine[] = [];
  const unattributed: Array<{ variantId: string; quantity: number }> = [];

  for (const material of order.materials) {
    let remaining = n(material.issuedQuantity) - n(material.consumedQuantity);
    if (remaining <= TOLERANCE) continue;

    /*
     * Largest debt first.
     *
     * With several stores involved the split only matters when the cap bites —
     * a partly consumed order cannot give every store all of its material
     * back. Settling the biggest outstanding balance first keeps the small
     * stores whole, which is the way round a stock controller would do it by
     * hand, and makes the outcome deterministic rather than dependent on row
     * order.
     */
    const sources = [...(displacement.get(material.variantId)?.entries() ?? [])]
      .filter(([, net]) => net < -TOLERANCE)
      .sort((a, b) => a[1] - b[1]);

    for (const [warehouseId, net] of sources) {
      if (remaining <= TOLERANCE) break;
      const take = Math.min(remaining, -net);
      lines.push({ warehouseId, variantId: material.variantId, quantity: round3(take) });
      remaining -= take;
    }

    if (remaining > TOLERANCE) {
      /*
       * The order says material went out, but no movement says from where.
       *
       * Only reachable if a balance was changed without a movement beside it,
       * which `applyMovement` exists to prevent. Reported rather than guessed:
       * putting the stock in the order's own warehouse would be inventing a
       * location, and silently dropping it would lose the stock.
       */
      unattributed.push({ variantId: material.variantId, quantity: round3(remaining) });
    }
  }
  return { lines, unattributed };
}

/**
 * Put it all back, as proper documents.
 *
 * Runs inside the caller's transaction, so the returns, the movements, the
 * balances and the order's own state commit together or not at all.
 */
export async function reverseMaterialIssues(
  tx: Tx,
  order: ReversalOrder,
  reason: string,
): Promise<ReversalResult> {
  const { lines, unattributed } = await outstandingMaterials(tx, order);

  if (unattributed.length > 0) {
    const skus = unattributed
      .map((item) => {
        const sku = order.materials.find((m) => m.variantId === item.variantId)?.variant?.sku;
        return `${sku ?? item.variantId} (${item.quantity})`;
      })
      .join(', ');
    throw new ValidationError(
      `${order.orderNumber} records material issued with no stock movement saying which store it ` +
        `came from, so it cannot be returned automatically: ${skus}. ` +
        'Record a material return against the right warehouse first, then try again.',
    );
  }
  if (lines.length === 0) {
    return { returnIds: [], returnNumbers: [], lines: [], totalQuantity: 0 };
  }

  const byWarehouse = new Map<string, ReturnedLine[]>();
  for (const line of lines) {
    const bucket = byWarehouse.get(line.warehouseId);
    if (bucket) bucket.push(line);
    else byWarehouse.set(line.warehouseId, [line]);
  }

  const returnIds: string[] = [];
  const returnNumbers: string[] = [];

  // Sorted so two runs of the same reversal allocate document numbers in the
  // same order, which keeps the numbers readable rather than arbitrary.
  for (const warehouseId of [...byWarehouse.keys()].sort()) {
    const warehouseLines = byWarehouse.get(warehouseId)!;
    const number = await nextManufacturingDocumentNumber(tx, order.organizationId, 'RT');

    /*
     * Created already RECEIVED, unlike an ordinary return.
     *
     * A return raised by a production manager waits for the warehouse to
     * confirm what physically came back, because the two can differ. Here the
     * stock is not being counted back in — it is being put back exactly as the
     * ledger says it went out, because the order that took it is being
     * unwound. Leaving these sitting in AWAITING_WAREHOUSE_RECEIPT would also
     * mean the balances did not move until somebody cleared a queue of tasks
     * for an order that no longer exists.
     */
    const created = await tx.productionMaterialReturn.create({
      data: {
        organizationId: order.organizationId,
        number,
        productionOrderId: order.id,
        warehouseId,
        status: 'RECEIVED',
        requestedByUserId: actor(),
        receivedByUserId: actor(),
        receivedAt: new Date(),
        scanToken: randomBytes(24).toString('hex'),
        notes: reason,
        lines: {
          create: warehouseLines.map((line) => ({
            organizationId: order.organizationId,
            variantId: line.variantId,
            requestedQuantity: line.quantity,
            receivedQuantity: line.quantity,
          })),
        },
      },
      select: { id: true, number: true },
    });

    for (const line of warehouseLines) {
      await applyMovement(tx, {
        organizationId: order.organizationId,
        warehouseId,
        variantId: line.variantId,
        quantityChange: line.quantity,
        type: 'MATERIAL_RETURN',
        referenceType: 'PRODUCTION_MATERIAL_RETURN',
        referenceId: created.id,
        reason,
        actorUserId: actor(),
      });
    }
    returnIds.push(created.id);
    returnNumbers.push(created.number);
  }

  /*
   * Bring the order's own running totals back in line.
   *
   * Decremented by what went back rather than zeroed, so the figures stay true
   * for a cancelled run that really did consume some of its materials —
   * `issuedQuantity` after this means "still out on the line", which for a
   * fully reversed order is the consumed quantity, and for a never-started one
   * is zero.
   */
  for (const material of order.materials) {
    const returned = lines
      .filter((line) => line.variantId === material.variantId)
      .reduce((sum, line) => sum + line.quantity, 0);
    if (returned <= 0) continue;
    await tx.productionMaterial.update({
      where: { id: material.id },
      data: {
        issuedQuantity: { decrement: returned },
        // Never below zero: the direct issue path increments `issuedQuantity`
        // without ever touching `receivedQuantity`, so an order issued that way
        // has nothing recorded as received to take away.
        receivedQuantity: { decrement: Math.min(returned, n(material.receivedQuantity)) },
      },
    });
  }

  return {
    returnIds,
    returnNumbers,
    lines,
    totalQuantity: round3(lines.reduce((sum, line) => sum + line.quantity, 0)),
  };
}

/**
 * Close out the warehouse paperwork an unwound order leaves behind.
 *
 * A requisition or a pick list for an order that no longer exists is worse
 * than clutter: it is a job somebody will walk into a store and do. Only
 * documents that have not already moved stock are cancelled — an issue that
 * was genuinely issued stays as the record of that, and its stock came back
 * through the returns above.
 */
export async function cancelOpenMaterialDocuments(
  tx: Tx,
  productionOrderId: string,
): Promise<{ requisitions: number; issues: number; returns: number }> {
  const issues = await tx.productionMaterialIssue.updateMany({
    where: {
      productionOrderId,
      status: { in: ['READY_FOR_PICKING', 'PICKING', 'READY_FOR_HANDOVER'] },
    },
    data: { status: 'CANCELLED' },
  });
  const requisitions = await tx.productionMaterialRequisition.updateMany({
    where: {
      productionOrderId,
      status: { notIn: ['REJECTED', 'CANCELLED'] },
    },
    data: { status: 'CANCELLED' },
  });
  // An outstanding return request is superseded by the reversal above, which
  // already put the stock back.
  const returns = await tx.productionMaterialReturn.updateMany({
    where: { productionOrderId, status: 'AWAITING_WAREHOUSE_RECEIPT' },
    data: { status: 'CANCELLED' },
  });
  return {
    requisitions: requisitions.count,
    issues: issues.count,
    returns: returns.count,
  };
}

/**
 * Net stock change this order caused, per variant and warehouse.
 *
 * Reads the three reference shapes the two issue paths and the two return
 * paths write:
 *  - `PRODUCTION_ORDER` — the direct issue and direct return
 *    (`material-consumption.service`);
 *  - `PRODUCTION_MATERIAL_ISSUE` — the managed, per-warehouse issue;
 *  - `PRODUCTION_MATERIAL_RETURN` — a return document, including the ones
 *    written above.
 *
 * Restricted to the two material movement types, so a finished-goods receipt
 * or a quality decision against the same order can never be mistaken for
 * material owed back to a store.
 */
async function netDisplacement(
  tx: Tx,
  productionOrderId: string,
): Promise<Map<string, Map<string, number>>> {
  const [issues, returns] = await Promise.all([
    tx.productionMaterialIssue.findMany({
      where: { productionOrderId },
      select: { id: true },
    }),
    tx.productionMaterialReturn.findMany({
      where: { productionOrderId },
      select: { id: true },
    }),
  ]);

  const movements = await tx.stockMovement.findMany({
    where: {
      type: { in: ['MATERIAL_ISSUE', 'MATERIAL_RETURN'] },
      OR: [
        { referenceType: 'PRODUCTION_ORDER', referenceId: productionOrderId },
        ...(issues.length
          ? [{ referenceType: 'PRODUCTION_MATERIAL_ISSUE', referenceId: { in: issues.map((i) => i.id) } }]
          : []),
        ...(returns.length
          ? [{ referenceType: 'PRODUCTION_MATERIAL_RETURN', referenceId: { in: returns.map((r) => r.id) } }]
          : []),
      ],
    },
    select: { warehouseId: true, variantId: true, quantity: true },
  });

  const net = new Map<string, Map<string, number>>();
  for (const movement of movements) {
    const perWarehouse = net.get(movement.variantId) ?? new Map<string, number>();
    perWarehouse.set(
      movement.warehouseId,
      (perWarehouse.get(movement.warehouseId) ?? 0) + n(movement.quantity),
    );
    net.set(movement.variantId, perWarehouse);
  }
  return net;
}
