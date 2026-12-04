import type { Prisma } from '@prisma/client';
import { prismaUnscoped } from '../../infrastructure/database/prisma';
import { env } from '../../shared/config/env';
import { logger } from '../../shared/logger';
import { FEATURE_KEYS, PLAN_CATALOG, type FeatureKey } from '../../shared/plans';
import { toPriceBook } from '../../shared/billing-currency';
import { createVersion, sameTerms, termsOfPlan, termsOfVersion } from './plan-versions';

/**
 * Unifies pricing with the Vhicasar Admin: the admin is the single source of
 * truth for commercial terms (prices) and quota limits (AI credits, seats,
 * channels, contacts). Those are synced into the local Plan table so all
 * existing entitlement/enforcement logic keeps running unchanged.
 *
 * Feature-gate KEYS (`inbox`, `marketing`, `api`, …) stay code-owned — they are
 * functional, not commercial — and are matched to each plan by slug from
 * PLAN_CATALOG. If the admin is unreachable the local catalog is used as-is.
 */

interface AdminPlan {
  name: string;
  slug: string;
  description: string | null;
  priceMonthly: number;
  priceYearly: number;
  currency: string;
  /** Per-currency price book: { "USD": { "monthly": 9, "yearly": 86 } }. */
  prices?: unknown;
  /**
   * Marketing bullets for the pricing page ("3 users", "1,000 AI
   * responses/month"). NOT feature-gate keys — see `capabilities`, which is
   * the functional list. Conflating the two would hand `inbox` to nobody and
   * "3 users" to the gate.
   */
  features: string[];
  /**
   * The functional feature keys an administrator ticked for this plan. Absent
   * or empty means "the admin has not decided", and the local catalog by slug
   * is used instead, so an admin that has never visited the screen cannot
   * silently strip every customer's entitlements.
   */
  capabilities?: string[];
  limits: Record<string, number | null> | null;
  isPublic: boolean;
  /**
   * Absent on an older admin, which only ever served public plans — so an
   * absent value must leave the local column alone rather than resetting a
   * plan somebody deliberately made private.
   */
  visibility?: 'PUBLIC' | 'PRIVATE';
  position: number;
}

const FEATURE_KEYS_BY_SLUG = new Map<string, FeatureKey[]>(PLAN_CATALOG.map((p) => [p.slug, p.features]));
const VALID_FEATURE_KEYS = new Set<string>(FEATURE_KEYS);

/**
 * The feature keys this plan should unlock, or null for "leave them alone".
 *
 * An administrator's ticked list wins when there is one — that is the whole
 * point of the screen. Unknown keys are dropped rather than trusted: a typo
 * or a key from a newer deployment must not become an entitlement, and must
 * not fail the sync either.
 *
 * With nothing ticked we fall back to the local catalog for a slug we know,
 * and otherwise return null so the plan's existing keys stand. That matters
 * for a privately negotiated plan: it has no entry in PLAN_CATALOG, and
 * writing `[]` for it would leave the business paying for a plan that unlocks
 * nothing.
 */
function featuresFor(p: AdminPlan): FeatureKey[] | null {
  if (Array.isArray(p.capabilities) && p.capabilities.length > 0) {
    const chosen = p.capabilities.filter((k): k is FeatureKey => VALID_FEATURE_KEYS.has(k));
    const unknown = p.capabilities.filter((k) => !VALID_FEATURE_KEYS.has(k));
    if (unknown.length > 0) {
      logger.warn({ plan: p.slug, unknown }, 'Admin plan lists feature keys this deployment does not have — ignored');
    }
    if (chosen.length > 0) return chosen;
  }
  return FEATURE_KEYS_BY_SLUG.get(p.slug) ?? null;
}

/**
 * Functional feature keys are code-owned, so reconcile them even when the
 * remote commercial catalog is disabled. This also upgrades existing plan
 * rows after a deployment instead of requiring a manual reseed.
 */
async function syncLocalFeatureKeys(): Promise<void> {
  await Promise.all(
    [...FEATURE_KEYS_BY_SLUG.entries()].map(([slug, features]) =>
      prismaUnscoped.plan.updateMany({ where: { slug }, data: { features } }),
    ),
  );
}

function num(v: number | null | undefined): number | null {
  return v === undefined ? null : v;
}

// Read-through freshness: any sync attempt opens a short window during which
// reads won't re-sync, so the product billing page reflects admin edits almost
// immediately without hammering the admin.
const READ_TTL_MS = 10_000;
let lastSyncAt = 0;
let inflight: Promise<unknown> | null = null;

/**
 * Ensures plans are fresh before a read (billing page). Cheap: only re-syncs
 * when the TTL window has elapsed, and coalesces concurrent callers.
 */
/**
 * Why a plan the admin shows is not here yet.
 *
 * The remedy differs, and getting it wrong wastes an operator's afternoon.
 * A PRIVATE plan is excluded from the admin's PUBLIC pricing feed on purpose —
 * that feed is readable by anyone, and a negotiated price must not be. So a
 * deployment without SERVICE_API_KEY reads the public feed and can NEVER learn
 * about a private plan, however many times somebody presses Sync plans.
 */
export function planNotSyncedReason(slug: string): string {
  const base = `No plan with slug "${slug}" exists here yet.`;
  if (!env.service.apiKey) {
    return `${base} This deployment reads the admin's public pricing feed, which leaves private plans out by design, so a private plan can never arrive this way. Set SERVICE_API_KEY on this product (matching the admin's PRODUCT_SERVICE_KEY) so the catalog is fetched over the authenticated feed, then run Sync plans.`;
  }
  return `${base} It is created in Vhicasar Admin and arrives on the next catalog sync — run Sync plans and try again. If it still does not appear, check that it is active in the admin.`;
}

export async function ensureFreshPlans(): Promise<void> {
  if (!env.adminCatalog.enabled) return;
  if (Date.now() - lastSyncAt < READ_TTL_MS) return;
  if (inflight) {
    await inflight.catch(() => undefined);
    return;
  }
  inflight = syncPlansFromAdmin().finally(() => {
    inflight = null;
  });
  await inflight.catch(() => undefined);
}

export async function syncPlansFromAdmin(): Promise<{ synced: number } | null> {
  if (!env.adminCatalog.enabled) return null;
  lastSyncAt = Date.now(); // open the freshness window even if the fetch fails

  /*
   * Private plans are deliberately absent from the admin's PUBLIC pricing feed
   * — a negotiated price should not be readable by anyone who fetches the
   * marketing site's data. They are served only on the service feed, behind
   * the shared key, so use that whenever this deployment has the key.
   *
   * Without a key we fall back to the public feed and simply never learn about
   * private plans. That is safe: the sync only upserts, so a private plan row
   * already here is left as it is rather than deactivated.
   */
  const authed = Boolean(env.service.apiKey);
  const url = authed
    ? `${env.adminCatalog.apiUrl}/api/v1/service/${env.adminCatalog.tenantSlug}/pricing`
    : `${env.adminCatalog.apiUrl}/api/v1/public/${env.adminCatalog.tenantSlug}/pricing`;
  let plans: AdminPlan[];
  try {
    const res = await fetch(url, authed ? { headers: { 'x-service-key': env.service.apiKey } } : undefined);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as { data?: AdminPlan[] };
    if (!Array.isArray(json.data) || json.data.length === 0) throw new Error('empty catalog');
    plans = json.data;
  } catch (err) {
    logger.warn({ err: (err as Error).message, url }, 'Admin plan sync skipped — using local catalog');
    return null;
  }

  for (const p of plans) {
    const limits = p.limits ?? {};
    const featureKeys = featuresFor(p);
    const commercial = {
      name: p.name,
      description: p.description ?? null,
      priceMonthly: p.priceMonthly,
      priceYearly: p.priceYearly,
      currency: p.currency,
      // The admin owns commercial terms, and that now includes what we charge
      // in each currency. Normalised here so junk in the admin can't reach
      // checkout; an absent book means "charge the base price", as before.
      prices: (toPriceBook(p.prices) as Prisma.InputJsonValue) ?? undefined,
      maxUsers: num(limits.users),
      maxChannels: num(limits.channels),
      maxContacts: num(limits.contacts),
      maxMarketingReach: num(limits.marketingReach),
      aiCreditsMonthly: num(limits.aiCredits),
      /*
       * Products and branches are written ONLY when the admin names them.
       *
       * `num(undefined)` is null, which means unlimited — so syncing these
       * unconditionally would quietly lift the caps on every plan whose admin
       * limits predate these keys, which is the opposite of what a limit is
       * for. Absent stays absent and whatever the plan row has stands.
       */
      ...(limits.products !== undefined ? { maxProducts: num(limits.products) } : {}),
      ...(limits.branches !== undefined ? { maxBranches: num(limits.branches) } : {}),
      isPublic: p.isPublic,
      // Only written when the admin actually said so (see AdminPlan.visibility).
      ...(p.visibility ? { visibility: p.visibility } : {}),
      isActive: true,
      position: p.position,
    };
    const plan = await prismaUnscoped.plan.upsert({
      where: { slug: p.slug },
      // Keep functional feature keys; only refresh them for slugs we know.
      update: featureKeys ? { ...commercial, features: featureKeys } : commercial,
      create: {
        slug: p.slug,
        maxBranches: null,
        maxProducts: null,
        ...commercial,
        features: featureKeys ?? [],
      },
    });

    /*
     * An edit in the admin cuts a new version; it does not rewrite the old one.
     *
     * This used to be the most dangerous line in the billing system. The plan
     * row is upserted by slug every few minutes, so changing a price or a seat
     * limit in the admin silently re-priced and re-limited every business
     * already subscribed — retroactively, with no record, and without anybody
     * choosing it.
     *
     * The plan row still holds the current terms, because that is what new
     * subscribers and the pricing page read. What changed is that existing
     * subscriptions point at a version instead, so they keep what they
     * subscribed to until an administrator deliberately migrates them.
     */
    const terms = termsOfPlan(plan);
    const current = plan.currentVersionId
      ? await prismaUnscoped.planVersion.findUnique({ where: { id: plan.currentVersionId } })
      : null;
    if (!current) {
      await createVersion(plan.id, terms, { notes: 'First version, created from the admin catalog.' });
    } else if (!sameTerms(termsOfVersion(current), terms)) {
      const version = await createVersion(plan.id, terms, {
        notes: 'Created automatically because the plan changed in Vhicasar Admin.',
      });
      const kept = await prismaUnscoped.subscription.count({
        where: { planVersionId: current.id, status: { in: ['ACTIVE', 'TRIALING', 'PAST_DUE'] } },
      });
      logger.info(
        { plan: p.slug, from: current.version, to: version.version, subscribersKept: kept },
        'Plan changed in the admin — new version cut; existing subscribers keep their current terms',
      );
    }
  }

  logger.info({ count: plans.length, tenant: env.adminCatalog.tenantSlug }, 'Synced plan catalog from Vhicasar Admin');
  return { synced: plans.length };
}

/** Runs an initial sync (best-effort) and schedules periodic refreshes. */
export function startPlanSync(): void {
  void syncLocalFeatureKeys().catch((err) => {
    logger.warn({ err: (err as Error).message }, 'Local plan feature reconciliation failed');
  });
  if (!env.adminCatalog.enabled) return;
  void syncPlansFromAdmin();
  const ms = env.adminCatalog.intervalMin * 60_000;
  if (ms > 0) setInterval(() => void syncPlansFromAdmin(), ms).unref();
}
