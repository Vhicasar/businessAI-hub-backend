import { z } from 'zod';
import type { Plan, Subscription } from '@prisma/client';
import { prismaUnscoped } from '../../infrastructure/database/prisma';
import { logger } from '../../shared/logger';
import { planMigrationService } from './plan-migration.service';
import { currentVersion } from './plan-versions';
import { AppError, NotFoundError } from '../../shared/errors';
import { getActivePaymentProvider, getChargeCurrencies } from '../../infrastructure/payments';
import type { NormalizedWebhookEvent, PaymentProvider } from '../../infrastructure/payments';
import { toPriceBook } from '../../shared/billing-currency';
import { exchangeRates, type MoneyConversion } from '../../shared/exchange-rates';
import { resolveEntitlements, currentOrgId } from './entitlements';
import { usageService, USAGE_METRICS } from './usage.service';
import { ensureFreshPlans } from './plan-sync';
import { smsWalletService } from './sms-wallet.service';
import { addOnsService } from './add-ons.service';
import { ensureFreshPaymentConfig } from './payment-config-sync';
import { getWorkspaceConfig } from '../settings/workspace-config';
import { mailer } from '../../infrastructure/mail/mailer';
import { env } from '../../shared/config/env';

export const checkoutSchema = z.object({
  planSlug: z.string().min(1),
  interval: z.enum(['MONTHLY', 'YEARLY']).default('MONTHLY'),
});
export type CheckoutDto = z.infer<typeof checkoutSchema>;

type Interval = 'MONTHLY' | 'YEARLY';

function addInterval(from: Date, interval: Interval): Date {
  const d = new Date(from);
  if (interval === 'YEARLY') d.setUTCFullYear(d.getUTCFullYear() + 1);
  else d.setUTCMonth(d.getUTCMonth() + 1);
  return d;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]!);
}

function failedPaymentReason(value?: string): string {
  const reason = value?.replace(/\s+/g, ' ').trim().slice(0, 300);
  return reason || 'The payment provider did not approve the scheduled subscription charge. Your bank or card issuer may have declined it, or the payment method may need to be updated.';
}

function planDto(p: Plan) {
  return {
    id: p.id,
    name: p.name,
    slug: p.slug,
    description: p.description,
    priceMonthly: Number(p.priceMonthly),
    priceYearly: Number(p.priceYearly),
    currency: p.currency,
    limits: {
      maxUsers: p.maxUsers,
      maxBranches: p.maxBranches,
      maxProducts: p.maxProducts,
      maxChannels: p.maxChannels,
      maxContacts: p.maxContacts,
      maxMarketingReach: p.maxMarketingReach,
      aiCreditsMonthly: p.aiCreditsMonthly,
    },
    features: Array.isArray(p.features) ? (p.features as string[]) : [],
    isPublic: p.isPublic,
    isActive: p.isActive,
    // Only ever sent for a plan this organisation is allowed to see, so it
    // tells the UI "this one was negotiated for you" — never that some other
    // private plan exists.
    visibility: p.visibility,
    position: p.position,
  };
}

async function preferredPlanDto(p: Plan, currency: string) {
  const book = toPriceBook(p.prices);
  const exact = book[currency];
  const monthly = exact
    ? exact.monthly
    : (await exchangeRates.convert(Number(p.priceMonthly), p.currency, currency)).amount;
  const yearly = exact
    ? exact.yearly
    : (await exchangeRates.convert(Number(p.priceYearly), p.currency, currency)).amount;
  return {
    ...planDto(p),
    priceMonthly: monthly,
    priceYearly: yearly,
    currency,
    sourceCurrency: p.currency,
    converted: p.currency !== currency && !exact,
  };
}

function subscriptionDto(s: Subscription & { plan?: Plan }) {
  return {
    id: s.id,
    status: s.status,
    interval: s.interval,
    currentPeriodStart: s.currentPeriodStart,
    currentPeriodEnd: s.currentPeriodEnd,
    cancelAtPeriodEnd: s.cancelAtPeriodEnd,
    trialEndsAt: s.trialEndsAt,
    plan: s.plan ? planDto(s.plan) : undefined,
  };
}

/**
 * Subscription statuses that count as "the business has this plan right now".
 * Mirrors the entitlements resolver — the two must not drift, or the app and
 * the billing service disagree about what was bought.
 */
const ACTIVE_SUBSCRIPTION_STATUSES = ['TRIALING', 'ACTIVE', 'PAST_DUE'] as const;

export const billingService = {
  /**
   * The plan catalog this organisation may see, ordered.
   *
   * PUBLIC plans plus any PRIVATE plan granted to this organisation. The
   * filter is the whole point: a negotiated plan must not appear in anybody
   * else's upgrade list, and this is a `prismaUnscoped` query, so nothing
   * scopes it for us.
   */
  async listPlans() {
    await ensureFreshPlans(); // reflect admin pricing edits on load
    const orgId = currentOrgId();
    const plans = await prismaUnscoped.plan.findMany({
      where: {
        isActive: true,
        OR: [
          { visibility: 'PUBLIC' },
          { visibility: 'PRIVATE', audience: { some: { organizationId: orgId } } },
        ],
      },
      orderBy: { position: 'asc' },
    });
    const org = await prismaUnscoped.organization.findUniqueOrThrow({
      where: { id: orgId },
      select: { currency: true },
    });
    return Promise.all(plans.map((plan) => preferredPlanDto(plan, org.currency)));
  },

  /** Current subscription + plan + live usage/limits for the billing page. */
  async getSummary() {
    await ensureFreshPaymentConfig();
    await ensureFreshPlans(); // reflect admin pricing edits on load
    const orgId = currentOrgId();
    const ent = await resolveEntitlements(orgId);

    const period = { organizationId: orgId, periodStart: ent.periodStart, periodEnd: ent.periodEnd };
    const [aiUsed, users, channels, contacts, products, smsCredits, marketingReach, plan, latestSubscription] = await Promise.all([
      usageService.get(USAGE_METRICS.AI_RESPONSE, period),
      prismaUnscoped.membership.count({ where: { organizationId: orgId, isActive: true, deletedAt: null } }),
      prismaUnscoped.channelAccount.count({ where: { organizationId: orgId, deletedAt: null, isActive: true, status: 'CONNECTED' } }),
      prismaUnscoped.customer.count({ where: { organizationId: orgId, deletedAt: null, isProvisional: false } }),
      prismaUnscoped.product.count({ where: { organizationId: orgId } }),
      smsWalletService.usage(orgId, ent.periodStart, ent.periodEnd),
      usageService.get(USAGE_METRICS.MARKETING_RECIPIENT, period),
      prismaUnscoped.plan.findUnique({ where: { id: ent.planId } }).catch(() => null),
      prismaUnscoped.subscription.findFirst({
        where: { organizationId: orgId },
        orderBy: { createdAt: 'desc' },
        include: { plan: true },
      }),
    ]);

    const org = await prismaUnscoped.organization.findUniqueOrThrow({
      where: { id: orgId },
      select: { currency: true },
    });
    return {
      plan: plan ? await preferredPlanDto(plan, org.currency) : { name: ent.planName, slug: ent.planSlug },
      status: ent.status,
      period: { start: ent.periodStart, end: ent.periodEnd },
      subscription: ent.subscription ? subscriptionDto(ent.subscription) : null,
      lastSubscription: !ent.subscription && latestSubscription ? subscriptionDto(latestSubscription) : null,
      features: [...ent.features],
      usage: {
        aiResponses: { used: aiUsed, limit: ent.limits.aiCreditsMonthly },
        users: { used: users, limit: ent.limits.maxUsers },
        channels: { used: channels, limit: ent.limits.maxChannels },
        contacts: { used: contacts, limit: ent.limits.maxContacts },
        products: { used: products, limit: ent.limits.maxProducts },
        smsCredits,
        marketingReach: { used: marketingReach, limit: ent.limits.maxMarketingReach },
      },
      // Active payment gateway (admin-selected, falling back to local env).
      paymentProvider: getActivePaymentProvider().name,
      paymentsEnabled: getActivePaymentProvider().enabled,
      // Back-compat alias for older web clients.
      paystackEnabled: getActivePaymentProvider().enabled,
    };
  },

  /** Billing history (paid invoices) for the current org. */
  async history() {
    const orgId = currentOrgId();
    const [records, org] = await Promise.all([
      prismaUnscoped.billingRecord.findMany({
        where: { subscription: { organizationId: orgId } },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      prismaUnscoped.organization.findUniqueOrThrow({
        where: { id: orgId },
        select: { currency: true },
      }),
    ]);
    return Promise.all(records.map(async (r) => {
      const converted = await exchangeRates.convert(Number(r.amount), r.currency, org.currency);
      return {
        id: r.id,
        amount: converted.amount,
        currency: converted.currency,
        chargedAmount: Number(r.amount),
        chargedCurrency: r.currency,
        status: r.status,
        periodStart: r.periodStart,
        periodEnd: r.periodEnd,
        provider: r.provider,
        paidAt: r.paidAt,
        createdAt: r.createdAt,
      };
    }));
  },

  /**
   * Begins a plan change. Free plans activate immediately; paid plans return a
   * Paystack checkout URL. Enterprise (non-public) must contact sales.
   */
  async checkout(dto: CheckoutDto) {
    await ensureFreshPaymentConfig();
    const orgId = currentOrgId();
    const plan = await prismaUnscoped.plan.findUnique({ where: { slug: dto.planSlug } });
    if (!plan || !plan.isActive) throw new NotFoundError('Plan');
    /*
     * A private plan is invisible to an organisation it was not granted to,
     * and a slug is guessable, so this check is what actually protects a
     * negotiated price — hiding it from listPlans is not enough.
     *
     * It answers 404, not 403, deliberately: a 403 would confirm that a plan
     * with that slug exists, which is itself the thing being kept private.
     */
    if (plan.visibility === 'PRIVATE') {
      const granted = await prismaUnscoped.planAudience.findUnique({
        where: { planId_organizationId: { planId: plan.id, organizationId: orgId } },
        select: { id: true },
      });
      if (!granted) throw new NotFoundError('Plan');
    }
    if (!plan.isPublic) {
      throw new AppError('CONTACT_SALES', 400, 'This plan is custom — please contact sales.');
    }

    const org = await prismaUnscoped.organization.findUnique({
      where: { id: orgId },
      select: { currency: true },
    });
    const preferredCurrency = org?.currency.toUpperCase() ?? plan.currency.toUpperCase();
    if (!getChargeCurrencies().includes(preferredCurrency)) {
      throw new AppError(
        'PREFERRED_CURRENCY_NOT_SETTLEABLE',
        400,
        `Checkout in ${preferredCurrency} is not enabled for this payment account. Ask an administrator to enable ${preferredCurrency} settlement or choose another preferred currency.`,
      );
    }
    const book = toPriceBook(plan.prices);
    const exact = book[preferredCurrency];
    const exactAmount = exact
      ? (dto.interval === 'YEARLY' ? exact.yearly : exact.monthly)
      : null;
    const baseAmount = dto.interval === 'YEARLY' ? Number(plan.priceYearly) : Number(plan.priceMonthly);
    const charge: MoneyConversion = exactAmount !== null
      ? {
          amount: exactAmount,
          currency: preferredCurrency,
          sourceAmount: exactAmount,
          sourceCurrency: preferredCurrency,
          rate: 1,
          snapshotId: null,
          asOf: new Date(),
        }
      : await exchangeRates.convert(baseAmount, plan.currency, preferredCurrency, { forCharge: true });
    const price = charge.amount;

    // Free plan → activate right away, no payment.
    if (price <= 0) {
      const sub = await this.activate({ orgId, planId: plan.id, interval: dto.interval, amount: 0 });
      return { type: 'activated' as const, subscription: subscriptionDto(sub) };
    }

    const provider = getActivePaymentProvider();
    if (!provider.enabled) {
      throw new AppError(
        'PAYMENTS_NOT_CONFIGURED',
        503,
        'Online payments are not configured. Contact the administrator to enable checkout.'
      );
    }

    const email = await this.billingEmail(orgId);
    const reference = `bh_${orgId.slice(0, 8)}_${Date.now().toString(36)}`;
    // Gateways take the smallest unit (kobo, cents, pesewas).
    const amountMinor = Math.round(price * 100);
    // Create/reuse a real gateway plan so the charge starts a recurring
    // Subscription (visible in the dashboard, auto-renewed). This is
    // deliberately fail-closed: silently omitting the plan turns a subscription
    // purchase into a one-off payment, which is never an acceptable fallback.
    const planCode = await this.ensureProviderPlan(provider, {
      plan,
      interval: dto.interval,
      currency: charge.currency,
      amountMinor,
    });
    const init = await provider.initializeTransaction({
      email,
      amount: amountMinor,
      reference,
      currency: charge.currency,
      planCode,
      metadata: {
        organizationId: orgId,
        planId: plan.id,
        interval: dto.interval,
        kind: 'subscription',
        chargeCurrency: charge.currency,
        sourceAmount: charge.sourceAmount,
        sourceCurrency: charge.sourceCurrency,
        exchangeRate: charge.rate,
        exchangeRateSnapshotId: charge.snapshotId,
        exchangeRateAsOf: charge.asOf.toISOString(),
      },
    });

    return {
      type: 'checkout' as const,
      authorizationUrl: init.authorizationUrl,
      reference: init.reference,
      // So the UI can say "charged in USD" before the customer is surprised.
      amount: price,
      currency: charge.currency,
    };
  },

  /**
   * Verifies a payment reference and activates the subscription. Idempotent —
   * safe to call from both the browser callback and the webhook. Routes to the
   * SMS-wallet / add-on flows by the transaction metadata `kind`.
   */
  async verifyReference(reference: string) {
    /*
     * Already processed?
     *
     * A billing record used to be treated as proof on its own, so once one
     * existed this reported success for ever — including in the one case that
     * matters, where the money was recorded and the subscription was left on
     * the old plan. The business then had a receipt, an unchanged plan, and a
     * verify endpoint cheerfully agreeing that everything was fine.
     *
     * So the receipt is checked against the outcome: settled only when the
     * subscription it belongs to is actually on an active paid plan. Add-ons
     * and wallet top-ups keep their own idempotency keys and are unaffected.
     */
    const existing = await prismaUnscoped.billingRecord.findFirst({
      where: { providerRef: reference },
      include: {
        subscription: { include: { plan: { select: { slug: true } } } },
      },
    });
    if (existing) {
      const sub = existing.subscription;
      const settled =
        sub !== null &&
        sub.plan.slug !== 'starter' &&
        (ACTIVE_SUBSCRIPTION_STATUSES as readonly string[]).includes(sub.status);
      if (settled) return { activated: true, alreadyProcessed: true };
      logger.warn(
        { reference, subscriptionId: sub?.id, plan: sub?.plan.slug, status: sub?.status },
        'Payment recorded but subscription is not on a paid plan — re-activating',
      );
    }

    const provider = getActivePaymentProvider();
    const txn = await provider.verifyTransaction(reference);
    if (txn.status !== 'success') {
      throw new AppError('PAYMENT_NOT_SUCCESSFUL', 400, `Payment not successful (${txn.status}).`);
    }

    const meta = (txn.metadata ?? {}) as Record<string, unknown>;
    if (meta.kind === 'sms_wallet') {
      return smsWalletService.verifyPurchase(reference);
    }
    if (meta.kind === 'add_on') {
      return addOnsService.verify(reference);
    }
    const organizationId = String(meta.organizationId ?? '');
    const planId = String(meta.planId ?? '');
    const interval = (meta.interval === 'YEARLY' ? 'YEARLY' : 'MONTHLY') as Interval;
    if (!organizationId || !planId) {
      throw new AppError('INVALID_REFERENCE', 400, 'Payment metadata is incomplete.');
    }

    // Best-effort: link the gateway's recurring Subscription so we can renew and
    // cancel it. Failure here must not block activation of a paid subscription.
    let providerSubscriptionCode: string | null = null;
    if (txn.subscriptionCode) {
      providerSubscriptionCode = txn.subscriptionCode;
    } else if (txn.customerCode && txn.planCode) {
      providerSubscriptionCode = await provider.findSubscriptionCode(txn.customerCode, txn.planCode);
    }

    await this.activate({
      orgId: organizationId,
      planId,
      interval,
      amount: txn.amount / 100,
      provider: provider.name,
      providerRef: reference,
      providerCustomerCode: txn.customerCode,
      providerSubscriptionCode,
      currency: txn.currency,
      sourceAmount: Number(meta.sourceAmount ?? txn.amount / 100),
      sourceCurrency: String(meta.sourceCurrency ?? txn.currency),
      exchangeRate: Number(meta.exchangeRate ?? 1),
      exchangeRateSnapshotId: meta.exchangeRateSnapshotId ? String(meta.exchangeRateSnapshotId) : null,
    });
    return { activated: true, alreadyProcessed: false };
  },

  /**
   * Handles a verified, normalized payment webhook event (any provider):
   *  - charge_success carrying our metadata → first charge or one-off purchase
   *    (routed by verifyReference).
   *  - charge_success on an existing recurring subscription (renewal) → extend
   *    the local period and record the invoice.
   *  - subscription_create → link the gateway subscription code.
   *  - subscription_disable → schedule cancellation at period end.
   */
  async handleWebhookEvent(event: NormalizedWebhookEvent) {
    try {
      if (event.type === 'charge_success' && event.reference) {
        try {
          await this.verifyReference(event.reference);
        } catch (err) {
          // Renewal charges carry no metadata of ours — settle them by the
          // subscription code instead of failing.
          if (event.subscriptionCode) {
            await this.recordRenewal(event);
          } else {
            throw err;
          }
        }
        return;
      }
      if (event.type === 'subscription_create' && event.subscriptionCode) {
        await this.linkSubscriptionCode(event);
        return;
      }
      if (event.type === 'charge_failed' && event.subscriptionCode) {
        await this.markPastDueByCode(event);
        return;
      }
      if (event.type === 'subscription_disable' && event.subscriptionCode) {
        await this.markCancelledByCode(event.subscriptionCode);
        return;
      }
    } catch (err) {
      logger.error({ err, event }, 'Failed to process payment webhook');
    }
  },

  /** Links the gateway's subscription code to the local subscription. */
  async linkSubscriptionCode(event: NormalizedWebhookEvent) {
    if (!event.customerEmail || !event.subscriptionCode) return;
    // Match by the billing email captured on the org owner/organization.
    const membership = await prismaUnscoped.membership.findFirst({
      where: { isOwner: true, isActive: true, user: { email: event.customerEmail } },
      select: { organizationId: true },
    });
    const orgId = membership?.organizationId
      ?? (await prismaUnscoped.organization.findFirst({ where: { email: event.customerEmail }, select: { id: true } }))?.id;
    if (!orgId) return;
    const sub = await prismaUnscoped.subscription.findFirst({
      where: { organizationId: orgId },
      orderBy: { createdAt: 'desc' },
    });
    if (!sub || sub.providerSubscriptionCode) return;
    await prismaUnscoped.subscription.update({
      where: { id: sub.id },
      data: { providerSubscriptionCode: event.subscriptionCode, provider: event.provider },
    });
  },

  /** Extends the period + records the invoice for a recurring renewal charge. */
  async recordRenewal(event: NormalizedWebhookEvent) {
    if (!event.subscriptionCode || !event.reference) return;
    const dup = await prismaUnscoped.billingRecord.findFirst({ where: { providerRef: event.reference } });
    if (dup) return;
    const sub = await prismaUnscoped.subscription.findFirst({
      where: { providerSubscriptionCode: event.subscriptionCode },
      include: { plan: true, planVersion: true },
    });
    if (!sub) {
      logger.warn({ event }, 'Renewal for unknown subscription code');
      return;
    }
    const now = new Date();
    const end = addInterval(now, sub.interval as Interval);
    /*
     * Renewal is where a scheduled migration lands.
     *
     * "At next renewal" is the safe default for a version that costs more or
     * takes something away, and this is the moment it becomes true. Applied
     * before the billing record is written so the business is charged the
     * version they are actually on.
     */
    const applied = await planMigrationService.applyPendingAtRenewal(sub.id);
    const terms = applied ?? sub.planVersion ?? sub.plan;
    await prismaUnscoped.subscription.update({
      where: { id: sub.id },
      data: { status: 'ACTIVE', pastDueAt: null, currentPeriodStart: now, currentPeriodEnd: end },
    });
    await prismaUnscoped.billingRecord.create({
      data: {
        subscriptionId: sub.id,
        amount: sub.interval === 'YEARLY' ? Number(terms.priceYearly) : Number(terms.priceMonthly),
        currency: terms.currency,
        status: 'PAID',
        periodStart: now,
        periodEnd: end,
        provider: event.provider,
        providerRef: event.reference,
        paidAt: now,
      },
    });
    logger.info({ subscriptionId: sub.id }, 'Subscription renewed from webhook');
  },

  async markPastDueByCode(event: NormalizedWebhookEvent) {
    const subscriptionCode = event.subscriptionCode!;
    const sub = await prismaUnscoped.subscription.findFirst({
      where: { providerSubscriptionCode: subscriptionCode },
      include: { plan: { select: { name: true } }, organization: { select: { name: true, email: true, timezone: true } } },
    });
    if (!sub) return;
    const pastDueAt = sub.pastDueAt ?? new Date();
    await prismaUnscoped.subscription.update({
      where: { id: sub.id },
      data: { status: 'PAST_DUE', pastDueAt },
    });
    logger.warn({ subscriptionId: sub.id, organizationId: sub.organizationId }, 'Subscription payment failed; grace period started');

    const noticeId = `${event.provider}:${event.reference ?? `${subscriptionCode}:${pastDueAt.toISOString()}`}`;
    const alreadyNotified = await prismaUnscoped.auditLog.findFirst({
      where: { organizationId: sub.organizationId, action: 'billing.subscription_payment_failed_notice', entityId: noticeId },
      select: { id: true },
    });
    if (alreadyNotified) return;

    const owners = await prismaUnscoped.membership.findMany({
      where: { organizationId: sub.organizationId, isOwner: true, isActive: true, deletedAt: null },
      select: { user: { select: { email: true, firstName: true } } },
    });
    const recipients = [...new Set([sub.organization.email, ...owners.map((owner) => owner.user.email)].filter((email): email is string => Boolean(email)))];
    const graceDays = Math.max(0, Math.floor(getWorkspaceConfig().billing.failedSubscriptionGraceDays));
    const graceEndsAt = new Date(pastDueAt.getTime() + graceDays * 86_400_000);
    const reason = failedPaymentReason(event.failureReason);
    const deadline = graceEndsAt.toLocaleString('en', {
      dateStyle: 'long', timeStyle: 'short', timeZone: sub.organization.timezone || 'UTC',
    });
    const billingUrl = `${env.WEB_APP_URL.replace(/\/$/, '')}/billing`;
    const body = `<p>We could not renew the <strong>${escapeHtml(sub.plan.name)}</strong> subscription for <strong>${escapeHtml(sub.organization.name)}</strong>.</p>
      <p><strong>Reason:</strong> ${escapeHtml(reason)}</p>
      <p>Your ${graceDays === 0 ? 'grace period has ended' : `${graceDays}-day grace period ends on ${escapeHtml(deadline)}`}. During the grace period your current plan remains available.</p>
      <p>If payment is not completed before the grace period ends, the workspace will automatically move to the free plan. Features and limits from the paid plan will be restricted, team members will temporarily lose workspace access, and contacts or products above the free-plan limits will be retained safely as subscription drafts.</p>
      <p><a href="${escapeHtml(billingUrl)}">Update billing and retry payment</a></p>
      <p style="font-size:12px;color:#6b778c">No business data is deleted when the workspace moves to the free plan.</p>`;
    const text = `We could not renew the ${sub.plan.name} subscription for ${sub.organization.name}.\n\nReason: ${reason}\n\nYour ${graceDays === 0 ? 'grace period has ended' : `${graceDays}-day grace period ends on ${deadline}`}. If payment is not completed, the workspace will automatically move to the free plan. Paid features and limits will be restricted, team members will temporarily lose access, and excess contacts/products will be retained as subscription drafts. No business data will be deleted.\n\nUpdate billing: ${billingUrl}`;
    await Promise.all(recipients.map((email) => mailer.sendNotice(email, `Action required: ${sub.organization.name} subscription payment failed`, 'Subscription payment failed', body, text, { organizationId: sub.organizationId })));
    await prismaUnscoped.auditLog.create({
      data: { organizationId: sub.organizationId, actorType: 'SYSTEM', action: 'billing.subscription_payment_failed_notice', entityType: 'Subscription', entityId: noticeId, after: { provider: event.provider, recipientCount: recipients.length, graceDays, graceEndsAt } },
    });
  },

  /** Schedules cancellation when the gateway reports a subscription disabled. */
  async markCancelledByCode(subscriptionCode: string) {
    const sub = await prismaUnscoped.subscription.findFirst({
      where: { providerSubscriptionCode: subscriptionCode },
    });
    if (!sub) return;
    await prismaUnscoped.subscription.update({
      where: { id: sub.id },
      data: { cancelAtPeriodEnd: true, cancelledAt: new Date() },
    });
  },

  /** Schedules cancellation at period end (org falls back to free plan after). */
  async cancel() {
    const orgId = currentOrgId();
    const sub = await prismaUnscoped.subscription.findFirst({
      where: { organizationId: orgId, status: { in: ['TRIALING', 'ACTIVE', 'PAST_DUE'] } },
      orderBy: { createdAt: 'desc' },
    });
    if (!sub) throw new NotFoundError('Active subscription');
    // Stop the gateway from auto-charging again; the org keeps access until the
    // period ends. Best-effort — a gateway error must not block cancellation.
    if (sub.providerSubscriptionCode) {
      const provider = getActivePaymentProvider();
      if (provider.name === sub.provider) {
        await provider.disableSubscription(sub.providerSubscriptionCode);
      }
    }
    const updated = await prismaUnscoped.subscription.update({
      where: { id: sub.id },
      data: { cancelAtPeriodEnd: true, cancelledAt: new Date() },
      include: { plan: true },
    });
    return subscriptionDto(updated);
  },

  /** Reverts a scheduled cancellation. */
  async resume() {
    const orgId = currentOrgId();
    const sub = await prismaUnscoped.subscription.findFirst({
      where: { organizationId: orgId, cancelAtPeriodEnd: true },
      orderBy: { createdAt: 'desc' },
    });
    if (!sub) throw new NotFoundError('Cancelling subscription');
    const updated = await prismaUnscoped.subscription.update({
      where: { id: sub.id },
      data: { cancelAtPeriodEnd: false, cancelledAt: null },
      include: { plan: true },
    });
    return subscriptionDto(updated);
  },

  // ---- internals ---------------------------------------------------------

  /**
   * Creates or reuses a recurring gateway plan for (plan × interval × currency),
   * caching its code in ProviderPlan. Recreated when the price changes.
   * Subscription checkout must fail if the provider plan cannot be created:
   * continuing without a plan would create a one-off dashboard payment.
   */
  async ensureProviderPlan(
    provider: PaymentProvider,
    input: { plan: Plan; interval: Interval; currency: string; amountMinor: number },
  ): Promise<string> {
    const { plan, interval, currency, amountMinor } = input;
    try {
      const existing = await prismaUnscoped.providerPlan.findUnique({
        where: {
          provider_planId_interval_currency: {
            provider: provider.name,
            planId: plan.id,
            interval,
            currency,
          },
        },
      });
      if (existing && existing.amountMinor === amountMinor) return existing.providerPlanCode;

      const { planCode } = await provider.ensurePlan({
        name: `${plan.name} (${interval === 'YEARLY' ? 'Yearly' : 'Monthly'}, ${currency})`,
        amount: amountMinor,
        currency,
        interval,
      });
      await prismaUnscoped.providerPlan.upsert({
        where: {
          provider_planId_interval_currency: {
            provider: provider.name,
            planId: plan.id,
            interval,
            currency,
          },
        },
        create: { provider: provider.name, planId: plan.id, interval, currency, amountMinor, providerPlanCode: planCode },
        update: { amountMinor, providerPlanCode: planCode },
      });
      return planCode;
    } catch (err) {
      logger.error({ err, provider: provider.name, planId: plan.id, interval, currency }, 'Recurring provider plan could not be created');
      throw new AppError(
        'RECURRING_PLAN_SETUP_FAILED',
        502,
        `Could not create the recurring ${provider.name === 'paystack' ? 'Paystack' : 'Flutterwave'} plan. No payment was started; check the gateway account, currency, and API permissions.`,
      );
    }
  },

  /** Creates or updates the org's single subscription and records payment. */
  async activate(params: {
    orgId: string;
    planId: string;
    interval: Interval;
    amount: number;
    provider?: string;
    providerRef?: string;
    providerCustomerCode?: string | null;
    providerSubscriptionCode?: string | null;
    currency?: string;
    sourceAmount?: number;
    sourceCurrency?: string;
    exchangeRate?: number;
    exchangeRateSnapshotId?: string | null;
  }): Promise<Subscription & { plan: Plan }> {
    const now = new Date();
    const end = addInterval(now, params.interval);
    const providerName = params.provider ?? getActivePaymentProvider().name;

    const existing = await prismaUnscoped.subscription.findFirst({
      where: { organizationId: params.orgId },
      orderBy: { createdAt: 'desc' },
    });

    /*
     * A new or changed subscription takes the version being sold today.
     *
     * Never an older one: a legacy version exists to protect the people
     * already on it, not to be handed out again. If a plan somehow has no
     * version the pointer is left null and entitlements fall back to the plan
     * row, which is the pre-versioning behaviour rather than a failure.
     */
    const version = await currentVersion(params.planId);
    const data = {
      planId: params.planId,
      planVersionId: version?.id ?? null,
      pendingPlanVersionId: null,
      grandfathered: false,
      interval: params.interval,
      status: 'ACTIVE' as const,
      currentPeriodStart: now,
      currentPeriodEnd: end,
      cancelAtPeriodEnd: false,
      cancelledAt: null,
      ...(params.amount > 0 ? { provider: providerName } : {}),
      ...(params.providerCustomerCode ? { providerCustomerCode: params.providerCustomerCode } : {}),
      ...(params.providerSubscriptionCode ? { providerSubscriptionCode: params.providerSubscriptionCode } : {}),
    };

    const sub = existing
      ? await prismaUnscoped.subscription.update({
          where: { id: existing.id },
          data,
          include: { plan: true },
        })
      : await prismaUnscoped.subscription.create({
          data: { organizationId: params.orgId, ...data },
          include: { plan: true },
        });

    /*
     * A line in the business's own history. Written here rather than inferred
     * later, because "what were they on in March" cannot be reconstructed
     * from a plan row that has been edited since.
     */
    await prismaUnscoped.subscriptionHistory.updateMany({
      where: { subscriptionId: sub.id, endedAt: null },
      data: { endedAt: now },
    });
    await prismaUnscoped.subscriptionHistory.create({
      data: {
        organizationId: params.orgId,
        subscriptionId: sub.id,
        planId: params.planId,
        planVersionId: version?.id ?? null,
        version: version?.version ?? null,
        priceMonthly: version ? version.priceMonthly : sub.plan.priceMonthly,
        currency: version?.currency ?? sub.plan.currency,
        interval: params.interval,
        changeType: existing ? 'UPGRADED' : 'SUBSCRIBED',
      },
    }).catch((err) => logger.warn({ err, orgId: params.orgId }, 'Could not record subscription history'));

    if (params.amount > 0 && params.providerRef) {
      const dup = await prismaUnscoped.billingRecord.findFirst({
        where: { providerRef: params.providerRef },
      });
      if (!dup) {
        await prismaUnscoped.billingRecord.create({
          data: {
            subscriptionId: sub.id,
            amount: params.amount,
            currency: params.currency ?? sub.plan.currency,
            sourceAmount: params.sourceAmount,
            sourceCurrency: params.sourceCurrency,
            exchangeRate: params.exchangeRate,
            exchangeRateSnapshotId: params.exchangeRateSnapshotId,
            status: 'PAID',
            periodStart: now,
            periodEnd: end,
            provider: providerName,
            providerRef: params.providerRef,
            paidAt: now,
          },
        });
      }
    }

    logger.info({ orgId: params.orgId, planId: params.planId }, 'Subscription activated');
    return sub;
  },

  /** Billing contact email: the organization owner's, else the organization's. */
  async billingEmail(orgId: string): Promise<string> {
    const membership = await prismaUnscoped.membership.findFirst({
      where: { organizationId: orgId, isOwner: true, isActive: true },
      include: { user: { select: { email: true } } },
    });
    if (membership?.user?.email) return membership.user.email;
    const org = await prismaUnscoped.organization.findUnique({
      where: { id: orgId },
      select: { email: true },
    });
    if (org?.email) return org.email;
    throw new AppError('NO_BILLING_EMAIL', 400, 'No billing email found for this organization.');
  },
};
