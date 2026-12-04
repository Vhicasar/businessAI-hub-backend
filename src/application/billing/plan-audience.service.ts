import { z } from 'zod';
import { prismaUnscoped } from '../../infrastructure/database/prisma';
import { logger } from '../../shared/logger';
import { AppError } from '../../shared/errors';

/**
 * Who may see a PRIVATE plan.
 *
 * ── Why this exists ──────────────────────────────────────────────────────
 * `Plan.isPublic` has always meant "bought self-serve, or contact sales" — it
 * never hid anything, so every organisation could see every plan including the
 * negotiated ones. A private plan needs an audience: an explicit list of the
 * organisations it was negotiated for. That list is what
 * billingService.listPlans and .checkout consult.
 *
 * ── Why it lives here and not in the admin ───────────────────────────────
 * Organisations exist in this database, not the admin's. The admin can only
 * name them, so it sends organisation ids over the service API and this module
 * resolves and stores them. Grants are therefore always made by an admin
 * operator; no local user can grant themselves a cheaper plan.
 *
 * ── Revoking ─────────────────────────────────────────────────────────────
 * Removing an organisation from the audience hides the plan from it and stops
 * it checking out again. It deliberately does NOT touch an existing
 * subscription: cancelling someone's live billing as a side effect of an
 * audience edit would be a much worse surprise than a plan lingering on their
 * account until it is deliberately migrated or cancelled.
 */

export const audienceSchema = z.object({
  /** The complete audience after this call — not a delta. */
  organizationIds: z.array(z.string().min(1)).max(500),
  /** Admin user id that made the change, for the record. */
  grantedBy: z.string().trim().min(1).max(200).default('service'),
  note: z.string().trim().max(500).optional(),
});
export type AudienceDto = z.infer<typeof audienceSchema>;

/**
 * Plans are addressed by slug, not id.
 *
 * The admin has its own Plan table with its own cuids; the two systems only
 * agree on the slug, which is what plan-sync upserts by. An id from the admin
 * would match nothing here.
 */
async function planOrThrow(slug: string) {
  const plan = await prismaUnscoped.plan.findUnique({
    where: { slug },
    select: { id: true, name: true, slug: true, visibility: true, isActive: true, isPublic: true },
  });
  /*
   * Not a plain 404. The admin reaches this route for a plan that exists in
   * its own table, so "not found here" almost always means the catalog sync
   * hasn't run since the plan was created — a waiting state with an obvious
   * remedy, not a missing route. The admin turns a bare 404 from the service
   * API into "the service API isn't available", which would send an operator
   * to check URLs and keys for no reason.
   */
  if (!plan) {
    throw new AppError(
      'PLAN_NOT_SYNCED',
      409,
      `No plan with slug "${slug}" exists here yet. It is created in Vhicasar Admin and arrives on the next catalog sync — run Sync plans and try again.`,
    );
  }
  return plan;
}

export const planAudienceService = {
  /** The organisations granted this plan, with who granted each and when. */
  async list(slug: string) {
    const plan = await planOrThrow(slug);
    const rows = await prismaUnscoped.planAudience.findMany({
      where: { planId: plan.id },
      orderBy: { grantedAt: 'desc' },
      select: {
        organizationId: true,
        grantedBy: true,
        grantedAt: true,
        note: true,
        organization: { select: { name: true, slug: true, status: true } },
      },
    });
    return {
      plan,
      // A grant on a PUBLIC plan is stored but never consulted. Say so rather
      // than letting an operator believe they have restricted something.
      effective: plan.visibility === 'PRIVATE',
      organizations: rows.map((r) => ({
        organizationId: r.organizationId,
        name: r.organization.name,
        slug: r.organization.slug,
        status: r.organization.status,
        grantedBy: r.grantedBy,
        grantedAt: r.grantedAt,
        note: r.note,
      })),
    };
  },

  /**
   * Replace the audience with exactly `organizationIds`.
   *
   * Replace rather than add/remove because the admin drives this from a
   * checkbox list: sending the whole intended state means a dropped request
   * can never leave a half-applied audience.
   */
  async replace(slug: string, dto: AudienceDto) {
    const plan = await planOrThrow(slug);
    const planId = plan.id;
    const wanted = [...new Set(dto.organizationIds)];

    // Ids come from the admin, which reads this roster over the service API —
    // but it may be working from a stale list, and a vanished organisation
    // would otherwise fail the whole call on a foreign key.
    const known = await prismaUnscoped.organization.findMany({
      where: { id: { in: wanted }, deletedAt: null },
      select: { id: true },
    });
    const knownIds = new Set(known.map((o) => o.id));
    const unknown = wanted.filter((id) => !knownIds.has(id));

    const existing = await prismaUnscoped.planAudience.findMany({
      where: { planId },
      select: { organizationId: true },
    });
    const existingIds = new Set(existing.map((r) => r.organizationId));

    const toAdd = [...knownIds].filter((id) => !existingIds.has(id));
    const toRemove = [...existingIds].filter((id) => !knownIds.has(id));

    await prismaUnscoped.$transaction([
      ...(toRemove.length
        ? [prismaUnscoped.planAudience.deleteMany({ where: { planId, organizationId: { in: toRemove } } })]
        : []),
      ...(toAdd.length
        ? [
            prismaUnscoped.planAudience.createMany({
              data: toAdd.map((organizationId) => ({
                planId,
                organizationId,
                grantedBy: dto.grantedBy,
                note: dto.note ?? null,
              })),
            }),
          ]
        : []),
    ]);

    logger.info(
      { plan: plan.slug, granted: toAdd.length, revoked: toRemove.length, by: dto.grantedBy, unknown: unknown.length },
      'Plan audience updated from Vhicasar Admin',
    );

    return {
      plan,
      effective: plan.visibility === 'PRIVATE',
      total: knownIds.size,
      granted: toAdd.length,
      revoked: toRemove.length,
      /** Ids the admin sent that no longer match a live organisation. */
      unknown,
    };
  },
};
