import { z } from 'zod';
import { prismaUnscoped } from '../../infrastructure/database/prisma';
import { logger } from '../../shared/logger';
import { AppError, NotFoundError } from '../../shared/errors';
import { billingService } from './billing.service';

/**
 * Putting a business on a plan, by decision rather than by checkout.
 *
 * ── Why this is not the entitlement override ─────────────────────────────
 * The admin could already override a business's planSlug, but that is a
 * support tool: it expires, it leaves the business's billing page showing
 * the plan they used to be on, and nothing records it as a subscription. A
 * negotiated deal is not a temporary adjustment — the business IS on that
 * plan, and their own billing page, history and entitlements should all say
 * so. That means a Subscription row, which is what this writes.
 *
 * ── Why no payment is taken ──────────────────────────────────────────────
 * `amount: 0` makes `activate` leave the gateway out entirely, so nothing is
 * charged and no Paystack subscription is created. That is deliberate: these
 * are the deals invoiced outside the product. A business that should pay
 * through the gateway uses self-serve checkout instead, which is exactly what
 * a private plan's audience grant enables.
 *
 * ── Why it may grant audience as a side effect ───────────────────────────
 * Assigning a PRIVATE plan to a business that cannot see it would leave them
 * subscribed to something absent from their own billing page. So the grant is
 * made with the assignment unless the caller explicitly declines it.
 */

export const assignPlanSchema = z.object({
  planSlug: z.string().trim().min(1),
  interval: z.enum(['MONTHLY', 'YEARLY']).default('MONTHLY'),
  /** Why this business is on a plan nobody paid for. Recorded, not optional. */
  reason: z.string().trim().min(3).max(500),
  assignedBy: z.string().trim().min(1).max(200).default('service'),
  /**
   * When the assignment should lapse. Left out, it runs for one interval and
   * then expires like any other unrenewed subscription — which for an
   * invoiced annual deal is rarely what anyone means, so the admin sets it.
   */
  endsAt: z.coerce.date().optional(),
  /** Also grant sight of the plan when it is private. Default true. */
  grantAudience: z.boolean().default(true),
});
export type AssignPlanDto = z.infer<typeof assignPlanSchema>;

export const planAssignmentService = {
  async assign(organizationId: string, dto: AssignPlanDto) {
    const org = await prismaUnscoped.organization.findFirst({
      where: { id: organizationId, deletedAt: null },
      select: { id: true, name: true, slug: true },
    });
    if (!org) throw new NotFoundError('Organization');

    const plan = await prismaUnscoped.plan.findUnique({ where: { slug: dto.planSlug } });
    if (!plan) {
      throw new AppError(
        'PLAN_NOT_SYNCED',
        409,
        `No plan with slug "${dto.planSlug}" exists here yet. It is created in Vhicasar Admin and arrives on the next catalog sync — run Sync plans and try again.`,
      );
    }
    if (!plan.isActive) {
      throw new AppError('PLAN_INACTIVE', 409, `${plan.name} is not active, so nobody can be put on it.`);
    }

    let audienceGranted = false;
    if (plan.visibility === 'PRIVATE') {
      const existing = await prismaUnscoped.planAudience.findUnique({
        where: { planId_organizationId: { planId: plan.id, organizationId } },
        select: { id: true },
      });
      if (!existing) {
        if (!dto.grantAudience) {
          throw new AppError(
            'NOT_IN_PLAN_AUDIENCE',
            409,
            `${plan.name} is private and ${org.name} has not been granted it. Grant access first, or allow this assignment to grant it.`,
          );
        }
        await prismaUnscoped.planAudience.create({
          data: { planId: plan.id, organizationId, grantedBy: dto.assignedBy, note: dto.reason },
        });
        audienceGranted = true;
      }
    }

    const subscription = await billingService.activate({
      orgId: organizationId,
      planId: plan.id,
      interval: dto.interval,
      amount: 0, // assigned, not charged — see the note above
    });

    // `activate` dates the term from the interval; an invoiced deal usually
    // runs to a date somebody agreed instead.
    const finalised = dto.endsAt
      ? await prismaUnscoped.subscription.update({
          where: { id: subscription.id },
          data: { currentPeriodEnd: dto.endsAt },
          include: { plan: true },
        })
      : subscription;

    logger.info(
      { organizationId, plan: plan.slug, by: dto.assignedBy, endsAt: finalised.currentPeriodEnd, audienceGranted },
      'Plan assigned to an organisation from Vhicasar Admin',
    );

    return {
      organization: { id: org.id, name: org.name, slug: org.slug },
      plan: { id: plan.id, name: plan.name, slug: plan.slug, visibility: plan.visibility },
      subscription: {
        id: finalised.id,
        status: finalised.status,
        interval: finalised.interval,
        currentPeriodStart: finalised.currentPeriodStart,
        currentPeriodEnd: finalised.currentPeriodEnd,
      },
      /** True when this call also gave them sight of a private plan. */
      audienceGranted,
      reason: dto.reason,
    };
  },
};
