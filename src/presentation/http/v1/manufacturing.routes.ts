import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';

import { validate } from '../middleware/validate';
import { authenticate, requireTenant } from '../middleware/authenticate';
import { requirePermission } from '../middleware/require-permission';
import { requireModule } from '../middleware/require-module';

import {
  manufacturingSettings,
  manufacturingSettingsSchema,
} from '../../../application/manufacturing/settings.service';
import {
  archiveBomSchema,
  bomService,
  createBomSchema,
  listBomsSchema,
  reviseBomSchema,
  updateBomSchema,
} from '../../../application/manufacturing/bom.service';
import {
  createPlanSchema,
  listPlansSchema,
  productionPlanningService,
  updatePlanSchema,
} from '../../../application/manufacturing/production-planning.service';
import {
  archiveProductionOrderSchema,
  createProductionOrderSchema,
  deleteProductionOrderSchema,
  listProductionOrdersSchema,
  productionOrdersService,
  returnMaterialsFlag,
  updateProductionOrderSchema,
} from '../../../application/manufacturing/production-orders.service';
import {
  consumeMaterialSchema,
  issueMaterialSchema,
  materialConsumptionService,
  returnMaterialSchema,
} from '../../../application/manufacturing/material-consumption.service';
import {
  productionOutputService,
  recordOutputSchema,
} from '../../../application/manufacturing/production-output.service';
import {
  actOnRecommendationSchema,
  procurementRecommendationsService,
  requisitionFromShortageSchema,
} from '../../../application/manufacturing/procurement-recommendations.service';
import {
  calculateCostSchema,
  costingService,
} from '../../../application/manufacturing/costing.service';
import {
  dashboardFiltersSchema,
  manufacturingDashboard,
} from '../../../application/manufacturing/dashboard.service';
import {
  analyticsRangeSchema,
  manufacturingAnalytics,
} from '../../../application/manufacturing/analytics.service';
import { manufacturingAi } from '../../../application/manufacturing/manufacturing-ai.service';
import { manufacturingAlerts } from '../../../application/manufacturing/manufacturing-alerts.service';
import {
  createMaterialRequisitionSchema, issueMaterialDocumentSchema,
  materialRequisitionsService, receiveMaterialIssueSchema, createMaterialReturnSchema,
  receiveMaterialReturnSchema,
} from '../../../application/manufacturing/material-requisitions.service';
import {
  allocateFinishedGoodsSchema, finishedGoodsReceiptsService, receiveFinishedGoodsSchema,
} from '../../../application/manufacturing/finished-goods-receipts.service';
import { productionJobCardService } from '../../../application/manufacturing/production-job-card.service';

const wrap =
  (fn: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  (req, res, next) => {
    fn(req, res).catch(next);
  };

/**
 * Manufacturing & Operations — planning, recipes, runs and what they cost.
 *
 * Two gates on every route, and they answer different questions. `requireModule`
 * asks whether this kind of business has manufacturing at all; `requirePermission`
 * asks whether this person may do the thing. A production manager at an estate
 * agency fails the first; a cashier at a bottling plant fails the second.
 *
 * The module gate is applied once at the router rather than repeated per route,
 * because forgetting it on one endpoint is how an estate agency ends up able to
 * create a bill of materials by URL.
 */
export const manufacturingRoutes = Router();
manufacturingRoutes.use(authenticate, requireTenant, requireModule('manufacturing'));

// ── Settings ───────────────────────────────────────────────────────────────
manufacturingRoutes.get(
  '/settings',
  requirePermission('manufacturing.read'),
  wrap(async (_req, res) => {
    res.json({ success: true, data: await manufacturingSettings.get() });
  }),
);

manufacturingRoutes.patch(
  '/settings',
  requirePermission('manufacturing.manage_settings'),
  validate({ body: manufacturingSettingsSchema }),
  wrap(async (req, res) => {
    res.json({ success: true, data: await manufacturingSettings.update(req.body) });
  }),
);

// ── Bills of material ──────────────────────────────────────────────────────
manufacturingRoutes.get(
  '/boms',
  requirePermission('bom.read'),
  validate({ query: listBomsSchema }),
  wrap(async (req, res) => {
    res.json({ success: true, data: await bomService.list(req.query as never) });
  }),
);

manufacturingRoutes.get(
  '/boms/:id',
  requirePermission('bom.read'),
  wrap(async (req, res) => {
    res.json({ success: true, data: await bomService.get(req.params.id as string) });
  }),
);

/** What making a given quantity would need. Read-only — nothing is reserved. */
manufacturingRoutes.get(
  '/boms/:id/requirements',
  requirePermission('bom.read'),
  validate({ query: z.object({ quantity: z.coerce.number().positive() }) }),
  wrap(async (req, res) => {
    res.json({
      success: true,
      data: await bomService.requirementsFor(
        req.params.id as string,
        Number(req.query.quantity),
      ),
    });
  }),
);

manufacturingRoutes.post(
  '/boms',
  requirePermission('bom.create'),
  validate({ body: createBomSchema }),
  wrap(async (req, res) => {
    res.status(201).json({ success: true, data: await bomService.create(req.body) });
  }),
);

/**
 * Change a recipe.
 *
 * `bom.update` and nothing stronger, even though this may cut a new version:
 * the person is editing a recipe, which is what this permission is for.
 * Versioning is how the system keeps the edit honest, not a separate decision
 * somebody has to be trusted with. The response carries `versioned` and
 * `supersededBomId` so the caller knows which recipe their change landed on.
 */
manufacturingRoutes.patch(
  '/boms/:id',
  requirePermission('bom.update'),
  validate({ body: updateBomSchema }),
  wrap(async (req, res) => {
    res.json({ success: true, data: await bomService.update(req.params.id as string, req.body) });
  }),
);

/**
 * Cut a new version deliberately, with or without changes.
 *
 * `PATCH` already does this when the recipe is locked; this is the explicit
 * "new version" button — for copying a recipe forward before anything has been
 * made to it, which a PATCH would quite correctly edit in place instead.
 */
manufacturingRoutes.post(
  '/boms/:id/revise',
  requirePermission('bom.update'),
  validate({ body: reviseBomSchema }),
  wrap(async (req, res) => {
    res.status(201).json({
      success: true,
      data: await bomService.revise(req.params.id as string, req.body),
    });
  }),
);

/**
 * Making a recipe live is its own permission.
 *
 * Writing a draft is drafting; activating one changes what the factory
 * actually makes tomorrow, and those are not the same decision.
 */
manufacturingRoutes.post(
  '/boms/:id/activate',
  requirePermission('bom.activate'),
  wrap(async (req, res) => {
    res.json({ success: true, data: await bomService.activate(req.params.id as string) });
  }),
);

/**
 * Take a recipe out of circulation, keeping it readable.
 *
 * `bom.archive`, not `bom.delete`. Archiving is a routine production decision —
 * we do not make this any more; deleting is a data decision. Granting the first
 * without the second is the common case in a factory, and was impossible while
 * they shared a key.
 */
manufacturingRoutes.post(
  '/boms/:id/archive',
  requirePermission('bom.archive'),
  validate({ body: archiveBomSchema }),
  wrap(async (req, res) => {
    res.json({
      success: true,
      data: await bomService.archive(req.params.id as string, req.body),
    });
  }),
);

/** Put an archived recipe back, as a draft. Activating it stays a separate act. */
manufacturingRoutes.post(
  '/boms/:id/unarchive',
  requirePermission('bom.archive'),
  wrap(async (req, res) => {
    res.json({ success: true, data: await bomService.unarchive(req.params.id as string) });
  }),
);

/** Delete a recipe outright. Refused while an order or plan still cites it. */
manufacturingRoutes.delete(
  '/boms/:id',
  requirePermission('bom.delete'),
  wrap(async (req, res) => {
    res.json({ success: true, data: await bomService.remove(req.params.id as string) });
  }),
);

// ── Production plans ───────────────────────────────────────────────────────
manufacturingRoutes.get(
  '/plans',
  requirePermission('production.read'),
  validate({ query: listPlansSchema }),
  wrap(async (req, res) => {
    res.json({ success: true, data: await productionPlanningService.list(req.query as never) });
  }),
);

manufacturingRoutes.get(
  '/plans/:id',
  requirePermission('production.read'),
  wrap(async (req, res) => {
    res.json({ success: true, data: await productionPlanningService.get(req.params.id as string) });
  }),
);

manufacturingRoutes.get(
  '/plans/:id/requirements',
  requirePermission('production.read'),
  wrap(async (req, res) => {
    res.json({
      success: true,
      data: await productionPlanningService.requirements(req.params.id as string),
    });
  }),
);

manufacturingRoutes.post(
  '/plans',
  requirePermission('production.plan'),
  validate({ body: createPlanSchema }),
  wrap(async (req, res) => {
    res.status(201).json({ success: true, data: await productionPlanningService.create(req.body) });
  }),
);

manufacturingRoutes.patch(
  '/plans/:id',
  requirePermission('production.plan'),
  validate({ body: updatePlanSchema }),
  wrap(async (req, res) => {
    res.json({
      success: true,
      data: await productionPlanningService.update(req.params.id as string, req.body),
    });
  }),
);

manufacturingRoutes.post(
  '/plans/:id/status',
  requirePermission('production.approve'),
  validate({
    body: z.object({
      status: z.enum(['DRAFT', 'PLANNED', 'APPROVED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED']),
      reason: z.string().trim().max(500).optional(),
    }),
  }),
  wrap(async (req, res) => {
    res.json({
      success: true,
      data: await productionPlanningService.transition(
        req.params.id as string,
        req.body.status,
        req.body.reason,
      ),
    });
  }),
);

/** Commit the plan: turn it into a production order. */
manufacturingRoutes.post(
  '/plans/:id/raise-order',
  requirePermission('production.create'),
  wrap(async (req, res) => {
    res.status(201).json({
      success: true,
      data: await productionPlanningService.raiseOrder(req.params.id as string),
    });
  }),
);

// ── Production orders ──────────────────────────────────────────────────────
manufacturingRoutes.get(
  '/orders',
  requirePermission('production.read'),
  validate({ query: listProductionOrdersSchema }),
  wrap(async (req, res) => {
    res.json({ success: true, data: await productionOrdersService.list(req.query as never) });
  }),
);

manufacturingRoutes.get(
  '/orders/:id',
  requirePermission('production.read'),
  wrap(async (req, res) => {
    res.json({ success: true, data: await productionOrdersService.get(req.params.id as string) });
  }),
);

/** §7: can this run actually go ahead? Reports; never refuses. */
manufacturingRoutes.get(
  '/orders/:id/material-check',
  requirePermission('production.read'),
  wrap(async (req, res) => {
    res.json({
      success: true,
      data: await productionOrdersService.materialCheck(req.params.id as string),
    });
  }),
);

/**
 * §8: what would fix each shortage.
 *
 * A GET on purpose — this is the screen a planner reads while deciding, and
 * looking at options must never itself commit to one.
 */
manufacturingRoutes.get(
  '/orders/:id/procurement-recommendations',
  requirePermission('production.read'),
  wrap(async (req, res) => {
    res.json({
      success: true,
      data: await procurementRecommendationsService.forProductionOrder(req.params.id as string),
    });
  }),
);

/**
 * Act on the recommendation by raising draft purchase orders.
 *
 * Drafts only, and only when asked — §8 is explicit that nothing is ordered
 * without a person agreeing to it. Needs the purchasing permission, not a
 * production one: this is spending money.
 */
manufacturingRoutes.post(
  '/orders/:id/create-purchase-drafts',
  requirePermission('purchasing.create'),
  validate({ body: actOnRecommendationSchema }),
  wrap(async (req, res) => {
    res.status(201).json({
      success: true,
      data: await procurementRecommendationsService.createDraftPurchaseOrders(
        req.params.id as string,
        req.body,
      ),
    });
  }),
);

/** §11: ask another warehouse for what is short. */
manufacturingRoutes.post(
  '/orders/:id/request-materials',
  requirePermission('inventory.requisition_create'),
  validate({ body: requisitionFromShortageSchema }),
  wrap(async (req, res) => {
    res.status(201).json({
      success: true,
      data: await procurementRecommendationsService.requestFromWarehouse(
        req.params.id as string,
        req.body,
      ),
    });
  }),
);

manufacturingRoutes.post(
  '/orders',
  requirePermission('production.create'),
  validate({ body: createProductionOrderSchema }),
  wrap(async (req, res) => {
    res.status(201).json({ success: true, data: await productionOrdersService.create(req.body) });
  }),
);

manufacturingRoutes.patch(
  '/orders/:id',
  requirePermission('production.create'),
  validate({ body: updateProductionOrderSchema }),
  wrap(async (req, res) => {
    res.json({
      success: true,
      data: await productionOrdersService.update(req.params.id as string, req.body),
    });
  }),
);

/**
 * Move a run along.
 *
 * Approving, starting, completing and cancelling are separate permissions in
 * the catalogue but share one endpoint, so the guard is chosen by what is
 * being asked for rather than by which URL was called.
 */
manufacturingRoutes.post(
  '/orders/:id/status',
  requirePermission('production.approve', 'production.start', 'production.complete', 'production.cancel'),
  validate({
    body: z.object({
      status: z.enum(['APPROVED', 'READY', 'IN_PROGRESS', 'PAUSED', 'COMPLETED', 'CANCELLED']),
      reason: z.string().trim().max(500).optional(),
      /** Honoured for a cancel only: hand unconsumed material back to store. */
      returnMaterials: returnMaterialsFlag,
    }),
  }),
  wrap(async (req, res) => {
    res.json({
      success: true,
      data: await productionOrdersService.transition(
        req.params.id as string,
        req.body.status,
        req.body.reason,
        { returnMaterials: req.body.returnMaterials },
      ),
    });
  }),
);

/**
 * What deleting this order would do. Read-only.
 *
 * `production.delete`, not `production.read`: it is the delete confirmation
 * screen, and it tells you which stores are owed what — not something to show
 * somebody who cannot act on it.
 */
manufacturingRoutes.get(
  '/orders/:id/removal-preview',
  requirePermission('production.delete'),
  wrap(async (req, res) => {
    res.json({
      success: true,
      data: await productionOrdersService.removalPreview(req.params.id as string),
    });
  }),
);

/**
 * Delete an order that never started, returning its materials.
 *
 * Its own permission, separately grantable from `production.cancel` and
 * `production.archive`, because the three differ in consequence: cancelling
 * stops a run, archiving tidies it away, and this one moves stock and takes the
 * order off the books. A reason is required — the response and the audit entry
 * both record what went back to which store.
 */
manufacturingRoutes.delete(
  '/orders/:id',
  requirePermission('production.delete'),
  wrap(async (req, res) => {
    /*
     * Reason and options read from the query as well as the body.
     *
     * A DELETE carrying a body is legal but not universally delivered — some
     * proxies and HTTP clients drop it — and a required reason that silently
     * arrives empty would fail validation for a caller who did send it. Merging
     * the two sources means `?reason=...` always works, which is also what a
     * job card scanned at a machine can manage.
     */
    const dto = deleteProductionOrderSchema.parse({
      ...(req.query as Record<string, unknown>),
      ...(req.body as Record<string, unknown> | undefined),
    });
    res.json({
      success: true,
      data: await productionOrdersService.remove(req.params.id as string, dto),
    });
  }),
);

/** Out of the working list, record untouched. No reason needed. */
manufacturingRoutes.post(
  '/orders/:id/archive',
  requirePermission('production.archive'),
  validate({ body: archiveProductionOrderSchema }),
  wrap(async (req, res) => {
    res.json({
      success: true,
      data: await productionOrdersService.archive(req.params.id as string, req.body),
    });
  }),
);

manufacturingRoutes.post(
  '/orders/:id/unarchive',
  requirePermission('production.archive'),
  wrap(async (req, res) => {
    res.json({ success: true, data: await productionOrdersService.unarchive(req.params.id as string) });
  }),
);

// ── Materials on the line ──────────────────────────────────────────────────
manufacturingRoutes.get('/orders/:id/material-allocation', requirePermission('material_request.view'), wrap(async (req, res) => {
  res.json({ success: true, data: await materialRequisitionsService.allocate(req.params.id as string) });
}));
manufacturingRoutes.post('/orders/:id/material-requisition', requirePermission('material_request.create'), validate({ body: createMaterialRequisitionSchema }), wrap(async (req, res) => {
  res.status(201).json({ success: true, data: await materialRequisitionsService.create(req.params.id as string, req.body) });
}));
manufacturingRoutes.get('/orders/:id/material-requisition', requirePermission('material_request.view'), wrap(async (req, res) => {
  res.json({ success: true, data: await materialRequisitionsService.forOrder(req.params.id as string) });
}));
manufacturingRoutes.get('/material-requisitions/:id', requirePermission('material_request.view'), wrap(async (req, res) => {
  res.json({ success: true, data: await materialRequisitionsService.get(req.params.id as string) });
}));
manufacturingRoutes.post('/material-requisitions/:id/approve', requirePermission('material_request.approve'), wrap(async (req, res) => {
  res.json({ success: true, data: await materialRequisitionsService.approve(req.params.id as string) });
}));
manufacturingRoutes.get('/material-issues', requirePermission('material_issue.view'), validate({ query: z.object({ warehouseId: z.string().optional(), status: z.string().optional(), search: z.string().trim().optional(), createdFrom: z.coerce.date().optional(), createdTo: z.coerce.date().optional() }) }), wrap(async (req, res) => {
  res.json({ success: true, data: await materialRequisitionsService.listIssues(req.query as never) });
}));
manufacturingRoutes.get('/material-issues/lookup', requirePermission('material_issue.view'), validate({ query: z.object({ code: z.string().trim().min(1) }) }), wrap(async (req, res) => {
  res.json({ success: true, data: await materialRequisitionsService.lookup(String(req.query.code)) });
}));
manufacturingRoutes.get('/material-issues/:id', requirePermission('material_issue.view'), wrap(async (req, res) => {
  res.json({ success: true, data: await materialRequisitionsService.getIssue(req.params.id as string) });
}));
manufacturingRoutes.get('/material-issues/scan/:token', requirePermission('material_issue.view'), wrap(async (req, res) => {
  res.json({ success: true, data: await materialRequisitionsService.byScanToken(req.params.token as string) });
}));
manufacturingRoutes.post('/material-issues/:id/start-picking', requirePermission('material_issue.pick'), wrap(async (req, res) => {
  res.json({ success: true, data: await materialRequisitionsService.startPicking(req.params.id as string) });
}));
manufacturingRoutes.post('/material-issues/:id/finish-picking', requirePermission('material_issue.pick'), validate({ body: z.object({ items: z.array(z.object({ lineId: z.string(), quantity: z.coerce.number().min(0) })).optional() }) }), wrap(async (req, res) => {
  res.json({ success: true, data: await materialRequisitionsService.finishPicking(req.params.id as string, req.body.items) });
}));
manufacturingRoutes.post('/material-issues/:id/confirm-issue', requirePermission('material_issue.issue'), validate({ body: issueMaterialDocumentSchema }), wrap(async (req, res) => {
  res.json({ success: true, data: await materialRequisitionsService.confirmIssue(req.params.id as string, req.body) });
}));
manufacturingRoutes.post('/material-issues/:id/confirm-receipt', requirePermission('material_issue.receive'), validate({ body: receiveMaterialIssueSchema }), wrap(async (req, res) => {
  res.json({ success: true, data: await materialRequisitionsService.confirmReceipt(req.params.id as string, req.body) });
}));
manufacturingRoutes.post('/orders/:id/material-returns', requirePermission('material_return.create'), validate({ body: createMaterialReturnSchema }), wrap(async (req, res) => {
  res.status(201).json({ success: true, data: await materialRequisitionsService.createReturn(req.params.id as string, req.body) });
}));
manufacturingRoutes.post('/material-returns/:id/confirm', requirePermission('material_return.receive'), validate({ body: receiveMaterialReturnSchema }), wrap(async (req, res) => {
  res.json({ success: true, data: await materialRequisitionsService.confirmReturn(req.params.id as string, req.body) });
}));

manufacturingRoutes.get('/finished-goods-receipts', requirePermission('finished_goods_receipt.view'), validate({ query: z.object({ warehouseId: z.string().optional(), status: z.string().optional(), productionOrderId: z.string().optional(), search: z.string().trim().optional(), createdFrom: z.coerce.date().optional(), createdTo: z.coerce.date().optional() }) }), wrap(async (req, res) => {
  res.json({ success: true, data: await finishedGoodsReceiptsService.list(req.query as never) });
}));
manufacturingRoutes.get('/orders/:id/job-card', requirePermission('production.read'), wrap(async (req, res) => {
  res.json({ success: true, data: await productionJobCardService.get(req.params.id as string) });
}));
manufacturingRoutes.get('/finished-goods-receipts/:id', requirePermission('finished_goods_receipt.view'), wrap(async (req, res) => {
  res.json({ success: true, data: await finishedGoodsReceiptsService.get(req.params.id as string) });
}));
manufacturingRoutes.post('/finished-goods-receipts/:id/allocate', requirePermission('finished_goods_receipt.allocate'), validate({ body: allocateFinishedGoodsSchema }), wrap(async (req, res) => {
  res.json({ success: true, data: await finishedGoodsReceiptsService.allocate(req.params.id as string, req.body) });
}));
manufacturingRoutes.get('/finished-goods-tasks', requirePermission('finished_goods_receipt.view'), validate({ query: z.object({ warehouseId: z.string().optional(), status: z.string().optional(), search: z.string().trim().optional(), createdFrom: z.coerce.date().optional(), createdTo: z.coerce.date().optional() }) }), wrap(async (req, res) => {
  res.json({ success: true, data: await finishedGoodsReceiptsService.listTasks(req.query as never) });
}));
manufacturingRoutes.get('/finished-goods-tasks/lookup', requirePermission('finished_goods_receipt.view'), validate({ query: z.object({ code: z.string().trim().min(1) }) }), wrap(async (req, res) => {
  res.json({ success: true, data: await finishedGoodsReceiptsService.lookup(String(req.query.code)) });
}));
manufacturingRoutes.get('/finished-goods-tasks/:id', requirePermission('finished_goods_receipt.view'), wrap(async (req, res) => {
  res.json({ success: true, data: await finishedGoodsReceiptsService.getTask(req.params.id as string) });
}));
manufacturingRoutes.post('/finished-goods-tasks/:id/receive', requirePermission('finished_goods_receipt.receive'), validate({ body: receiveFinishedGoodsSchema }), wrap(async (req, res) => {
  res.json({ success: true, data: await finishedGoodsReceiptsService.receive(req.params.id as string, req.body) });
}));

manufacturingRoutes.get(
  '/orders/:id/material-history',
  requirePermission('production.read'),
  wrap(async (req, res) => {
    res.json({
      success: true,
      data: await materialConsumptionService.history(req.params.id as string),
    });
  }),
);

manufacturingRoutes.post(
  '/orders/:id/issue-materials',
  requirePermission('production.issue_material'),
  validate({ body: issueMaterialSchema }),
  wrap(async (req, res) => {
    res.status(201).json({
      success: true,
      data: await materialConsumptionService.issue(
        req.params.id as string,
        req.body,
        req.auth!.userId,
      ),
    });
  }),
);

manufacturingRoutes.post(
  '/orders/:id/consume-materials',
  requirePermission('production.issue_material'),
  validate({ body: consumeMaterialSchema }),
  wrap(async (req, res) => {
    res.status(201).json({
      success: true,
      data: await materialConsumptionService.consume(
        req.params.id as string,
        req.body,
        req.auth!.userId,
      ),
    });
  }),
);

manufacturingRoutes.post(
  '/orders/:id/return-materials',
  requirePermission('production.issue_material'),
  validate({ body: returnMaterialSchema }),
  wrap(async (req, res) => {
    res.status(201).json({
      success: true,
      data: await materialConsumptionService.returnToStore(
        req.params.id as string,
        req.body,
        req.auth!.userId,
      ),
    });
  }),
);

// ── Finished production ────────────────────────────────────────────────────
manufacturingRoutes.get(
  '/orders/:id/output',
  requirePermission('production.read'),
  wrap(async (req, res) => {
    res.json({
      success: true,
      data: await productionOutputService.listForOrder(req.params.id as string),
    });
  }),
);

manufacturingRoutes.post(
  '/orders/:id/output',
  requirePermission('production.record_output'),
  validate({ body: recordOutputSchema }),
  wrap(async (req, res) => {
    res.status(201).json({
      success: true,
      data: await productionOutputService.record(
        req.params.id as string,
        req.body,
        req.auth!.userId,
      ),
    });
  }),
);

// ── Costing and variance ───────────────────────────────────────────────────
manufacturingRoutes.get(
  '/orders/:id/cost',
  requirePermission('production.read'),
  wrap(async (req, res) => {
    res.json({ success: true, data: await costingService.forOrder(req.params.id as string) });
  }),
);

manufacturingRoutes.post(
  '/orders/:id/cost',
  requirePermission('production.complete'),
  validate({ body: calculateCostSchema }),
  wrap(async (req, res) => {
    res.json({
      success: true,
      data: await costingService.calculate(req.params.id as string, req.body),
    });
  }),
);

// ── Dashboard and analytics ────────────────────────────────────────────────
/**
 * §23. Read-only, and gated on `manufacturing.read` rather than on each of the
 * things it summarises: a dashboard that shows some panels and hides others
 * depending on the reader is harder to act on than one that is either
 * available or not.
 */
manufacturingRoutes.get(
  '/dashboard',
  requirePermission('manufacturing.read'),
  validate({ query: dashboardFiltersSchema }),
  wrap(async (req, res) => {
    res.json({ success: true, data: await manufacturingDashboard.overview(req.query as never) });
  }),
);

manufacturingRoutes.get(
  '/dashboard/inventory-value',
  requirePermission('manufacturing.read', 'inventory.read'),
  validate({ query: z.object({ warehouseId: z.string().optional() }) }),
  wrap(async (req, res) => {
    res.json({
      success: true,
      data: await manufacturingDashboard.inventoryValue(req.query as never),
    });
  }),
);

/**
 * §24. Five separate reports rather than one payload — they are read on
 * different screens by different people, and computing all five to show one is
 * waste.
 */
manufacturingRoutes.get(
  '/analytics/production',
  requirePermission('analytics.view', 'production.read'),
  validate({ query: analyticsRangeSchema }),
  wrap(async (req, res) => {
    res.json({ success: true, data: await manufacturingAnalytics.production(req.query as never) });
  }),
);

manufacturingRoutes.get(
  '/analytics/inventory',
  requirePermission('analytics.view', 'inventory.read'),
  validate({ query: analyticsRangeSchema }),
  wrap(async (req, res) => {
    res.json({ success: true, data: await manufacturingAnalytics.inventory(req.query as never) });
  }),
);

manufacturingRoutes.get(
  '/analytics/procurement',
  requirePermission('analytics.view', 'purchasing.read'),
  validate({ query: analyticsRangeSchema }),
  wrap(async (req, res) => {
    res.json({ success: true, data: await manufacturingAnalytics.procurement(req.query as never) });
  }),
);

manufacturingRoutes.get(
  '/analytics/quality',
  requirePermission('analytics.view', 'qc.read'),
  validate({ query: analyticsRangeSchema }),
  wrap(async (req, res) => {
    res.json({ success: true, data: await manufacturingAnalytics.quality(req.query as never) });
  }),
);

manufacturingRoutes.get(
  '/analytics/maintenance',
  requirePermission('analytics.view', 'maintenance.read'),
  validate({ query: analyticsRangeSchema }),
  wrap(async (req, res) => {
    res.json({ success: true, data: await manufacturingAnalytics.maintenance(req.query as never) });
  }),
);

// ── AI assistant (§25, §26) ────────────────────────────────────────────────
/**
 * Answer a manufacturing question from the business's own data.
 *
 * Every figure is queried and totalled in the database before the assistant
 * sees it, so the answer cannot drift from what the tables say. Returns null
 * when the question is not one this module knows, and the caller falls through
 * to the general assistant rather than this guessing.
 *
 * Read-only, and gated on `manufacturing.read`: the answer can contain stock,
 * cost and supplier figures, so it is not more open than the screens showing
 * the same things.
 */
manufacturingRoutes.post(
  '/assistant/ask',
  requirePermission('manufacturing.read'),
  validate({ body: z.object({ prompt: z.string().trim().min(3).max(500) }) }),
  wrap(async (req, res) => {
    const answer = await manufacturingAi.answer(req.body.prompt);
    res.json({
      success: true,
      data: answer ?? {
        intent: null,
        summary: null,
        // Said plainly rather than answered badly. A confident wrong figure is
        // worse than "I do not know that one".
        message: 'That is not a manufacturing question this assistant can answer from your data.',
        knownIntents: manufacturingAi.intents,
      },
    });
  }),
);

/**
 * What the assistant may offer to do about a production order.
 *
 * Proposals only. Each names an endpoint the client calls *after* the person
 * agrees, and carries `requiresConfirmation`, so nothing can treat one as
 * automatic (§26).
 */
manufacturingRoutes.get(
  '/orders/:id/suggested-actions',
  requirePermission('production.read'),
  wrap(async (req, res) => {
    res.json({
      success: true,
      data: await manufacturingAi.actionsForProductionOrder(req.params.id as string),
    });
  }),
);

// ── Alerts (§27) ───────────────────────────────────────────────────────────
/**
 * Look for the things that are true rather than the things that just happened.
 *
 * Overdue runs and machines past their service date are states — nothing fires
 * at the instant they become true — so somebody has to look. Exposed as an
 * endpoint so a scheduler, or an administrator, can run it.
 */
manufacturingRoutes.post(
  '/alerts/sweep',
  requirePermission('manufacturing.manage_settings'),
  wrap(async (req, res) => {
    res.json({
      success: true,
      data: await manufacturingAlerts.runSweep(req.auth!.organizationId!),
    });
  }),
);
