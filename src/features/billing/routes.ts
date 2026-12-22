import { Hono } from "hono";
import type { AppBindings } from "../../types.ts";
import { requireAuth, resolveOrgAccess } from "../../lib/auth.ts";
import { logEvent } from "../../lib/log.ts";
import { getOrgPlan, getOrgUsage, recordAuditLog } from "../../lib/plans.ts";
import {
	isStripeConfigured,
	mapStripeItemsToPlan,
	PRICING_CATALOG,
	stripeRequest,
	verifyStripeSignature,
} from "../../lib/stripe.ts";

export const billingRoutes = new Hono<AppBindings>();

billingRoutes.get("/api/orgs/:orgRef/billing", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}

	const [plan, usage] = await Promise.all([
		getOrgPlan(db, c.env, resolved.access.orgId),
		getOrgUsage(db, resolved.access.orgId),
	]);

	return c.json({
		stripeConfigured: isStripeConfigured(c.env),
		org: {
			id: resolved.access.orgId,
			slug: resolved.access.orgSlug,
			name: resolved.access.orgName,
		},
		plan: {
			tier: plan.tier,
			label: plan.limits.label,
			status: plan.status,
			hasCustomer: Boolean(plan.subscription?.stripe_customer_id),
			currentPeriodEnd: plan.subscription?.current_period_end ?? null,
			seatLimit: plan.limits.maxHumans,
			extraBlobGb: plan.subscription?.extra_blob_gb ?? 0,
		},
		usage,
		limits: plan.limits,
		catalog: PRICING_CATALOG,
	});
});

interface CheckoutBody {
	tier?: "pro" | "team";
	interval?: "monthly" | "yearly";
	extraSeats?: number;
	extraStorageBlocks?: number;
	successUrl?: string;
	cancelUrl?: string;
}

billingRoutes.post("/api/orgs/:orgRef/billing/checkout", requireAuth, async (c) => {
	if (!isStripeConfigured(c.env)) {
		return c.json({ error: "Stripe billing is not configured on this server" }, 501);
	}

	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}
	if (resolved.access.role !== "owner") {
		return c.json({ error: "Only organization owners can manage billing" }, 403);
	}

	const body = await c.req.json<CheckoutBody>().catch(() => ({}) as CheckoutBody);
	const tier = body.tier === "team" ? "team" : "pro";
	const interval = body.interval === "yearly" ? "yearly" : "monthly";
	const priceId =
		tier === "team"
			? interval === "yearly"
				? (c.env.STRIPE_PRICE_TEAM_YEARLY ?? "").trim()
				: (c.env.STRIPE_PRICE_TEAM_MONTHLY ?? "").trim()
			: interval === "yearly"
				? (c.env.STRIPE_PRICE_PRO_YEARLY ?? "").trim()
				: (c.env.STRIPE_PRICE_PRO_MONTHLY ?? "").trim();

	if (!priceId) {
		return c.json({ error: `Stripe price ID is not configured for ${tier} (${interval})` }, 501);
	}

	const baseUrl =
		(c.env.APP_BASE_URL ?? "").trim().replace(/\/+$/, "") || new URL(c.req.url).origin;
	const successUrl =
		body.successUrl?.trim() ||
		`${baseUrl}/?org=${encodeURIComponent(resolved.access.orgSlug)}&billing=success`;
	const cancelUrl =
		body.cancelUrl?.trim() ||
		`${baseUrl}/?org=${encodeURIComponent(resolved.access.orgSlug)}&billing=cancel`;

	const plan = await getOrgPlan(db, c.env, resolved.access.orgId);
	const params: Record<string, string> = {
		mode: "subscription",
		success_url: successUrl,
		cancel_url: cancelUrl,
		client_reference_id: resolved.access.orgId,
		"metadata[org_id]": resolved.access.orgId,
		"metadata[plan_tier]": tier,
		"subscription_data[metadata][org_id]": resolved.access.orgId,
		"subscription_data[metadata][plan_tier]": tier,
		"line_items[0][price]": priceId,
		"line_items[0][quantity]": "1",
	};

	let lineIdx = 1;
	const extraSeats = Math.max(0, Math.floor(Number(body.extraSeats ?? 0) || 0));
	const seatPrice = (c.env.STRIPE_PRICE_TEAM_SEAT_MONTHLY ?? "").trim();
	if (tier === "team" && extraSeats > 0 && seatPrice) {
		params[`line_items[${lineIdx}][price]`] = seatPrice;
		params[`line_items[${lineIdx}][quantity]`] = String(extraSeats);
		lineIdx += 1;
	}

	const extraStorageBlocks = Math.max(0, Math.floor(Number(body.extraStorageBlocks ?? 0) || 0));
	const storagePrice = (c.env.STRIPE_PRICE_STORAGE_50GB ?? "").trim();
	if (tier === "team" && extraStorageBlocks > 0 && storagePrice) {
		params[`line_items[${lineIdx}][price]`] = storagePrice;
		params[`line_items[${lineIdx}][quantity]`] = String(extraStorageBlocks);
	}

	if (plan.subscription?.stripe_customer_id) {
		params.customer = plan.subscription.stripe_customer_id;
	}

	const res = await stripeRequest<{ id?: string; url?: string; error?: { message?: string } }>(
		c.env,
		"POST",
		"/checkout/sessions",
		params,
	);
	if (!res.ok || !res.data.url) {
		return c.json(
			{ error: res.data.error?.message || `Stripe checkout failed (${res.status})` },
			502,
		);
	}

	return c.json({ sessionId: res.data.id ?? null, url: res.data.url });
});

billingRoutes.post("/api/orgs/:orgRef/billing/portal", requireAuth, async (c) => {
	if (!isStripeConfigured(c.env)) {
		return c.json({ error: "Stripe billing is not configured on this server" }, 501);
	}

	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}
	if (resolved.access.role !== "owner") {
		return c.json({ error: "Only organization owners can manage billing" }, 403);
	}

	const plan = await getOrgPlan(db, c.env, resolved.access.orgId);
	const customerId = plan.subscription?.stripe_customer_id;
	if (!customerId) {
		return c.json({ error: "No active Stripe customer found for this organization" }, 404);
	}

	const baseUrl =
		(c.env.APP_BASE_URL ?? "").trim().replace(/\/+$/, "") || new URL(c.req.url).origin;
	const res = await stripeRequest<{ url?: string; error?: { message?: string } }>(
		c.env,
		"POST",
		"/billing_portal/sessions",
		{
			customer: customerId,
			return_url: `${baseUrl}/?org=${encodeURIComponent(resolved.access.orgSlug)}`,
		},
	);
	if (!res.ok || !res.data.url) {
		return c.json(
			{ error: res.data.error?.message || `Stripe portal failed (${res.status})` },
			502,
		);
	}
	return c.json({ url: res.data.url });
});

interface StripeEventEnvelope {
	id?: string;
	type?: string;
	data?: {
		object?: {
			id?: string;
			client_reference_id?: string;
			customer?: string;
			subscription?: string;
			status?: string;
			current_period_end?: number;
			metadata?: Record<string, string | undefined>;
			items?: {
				data?: Array<{
					price?: { id?: string };
					quantity?: number;
				}>;
			};
		};
	};
}

billingRoutes.post("/api/webhooks/stripe", async (c) => {
	const secret = (c.env.STRIPE_WEBHOOK_SECRET ?? "").trim();
	if (!secret) {
		return c.json({ error: "Stripe webhook secret is not configured" }, 501);
	}

	const rawBody = await c.req.text();
	const sigHeader = c.req.header("Stripe-Signature");
	const valid = await verifyStripeSignature(secret, sigHeader, rawBody);
	if (!valid) {
		logEvent("warn", "stripe.webhook_invalid_signature", {});
		return c.json({ error: "Invalid Stripe signature" }, 401);
	}

	const event = JSON.parse(rawBody) as StripeEventEnvelope;
	const eventId = event.id ?? "";
	const eventType = event.type ?? "";
	if (!eventId || !eventType) {
		return c.json({ error: "Invalid Stripe event payload" }, 400);
	}

	const db = c.get("db");
	const seen = await db
		.prepare("SELECT event_id FROM stripe_webhook_events WHERE event_id = ? LIMIT 1")
		.bind(eventId)
		.first<{ event_id: string }>();
	if (seen) {
		return c.json({ ok: true, duplicate: true });
	}

	const obj = event.data?.object ?? {};
	const now = new Date().toISOString();

	if (eventType === "checkout.session.completed") {
		const orgId = obj.metadata?.org_id || obj.client_reference_id || "";
		const tierRaw = obj.metadata?.plan_tier;
		const planTier = tierRaw === "team" ? "team" : "pro";
		const customerId = typeof obj.customer === "string" ? obj.customer : "";
		const subscriptionId = typeof obj.subscription === "string" ? obj.subscription : "";

		if (orgId) {
			await db
				.prepare(
					`INSERT INTO org_subscriptions
						(org_id, plan_tier, status, seat_limit, extra_blob_gb, stripe_customer_id, stripe_subscription_id, created_at, updated_at)
					VALUES (?, ?, 'active', ?, 0, ?, ?, ?, ?)
					ON CONFLICT(org_id) DO UPDATE SET
						plan_tier = excluded.plan_tier,
						status = 'active',
						seat_limit = COALESCE(excluded.seat_limit, org_subscriptions.seat_limit),
						stripe_customer_id = CASE WHEN excluded.stripe_customer_id != '' THEN excluded.stripe_customer_id ELSE org_subscriptions.stripe_customer_id END,
						stripe_subscription_id = CASE WHEN excluded.stripe_subscription_id != '' THEN excluded.stripe_subscription_id ELSE org_subscriptions.stripe_subscription_id END,
						updated_at = excluded.updated_at`,
				)
				.bind(orgId, planTier, planTier === "team" ? 5 : null, customerId, subscriptionId, now, now)
				.run();

			await recordAuditLog(db, {
				orgId,
				actorUserId: null,
				action: "billing.checkout_completed",
				targetType: "subscription",
				targetId: subscriptionId,
				detail: { planTier, eventId },
			});
		}
	} else if (
		eventType === "customer.subscription.created" ||
		eventType === "customer.subscription.updated" ||
		eventType === "customer.subscription.deleted"
	) {
		const subscriptionId = obj.id ?? "";
		const customerId = typeof obj.customer === "string" ? obj.customer : "";
		let orgId = obj.metadata?.org_id ?? "";

		if (!orgId && (subscriptionId || customerId)) {
			const existing = await db
				.prepare(
					`SELECT org_id FROM org_subscriptions
					WHERE (stripe_subscription_id != '' AND stripe_subscription_id = ?)
						OR (stripe_customer_id != '' AND stripe_customer_id = ?)
					LIMIT 1`,
				)
				.bind(subscriptionId, customerId)
				.first<{ org_id: string }>();
			orgId = existing?.org_id ?? "";
		}

		if (orgId) {
			const items = (obj.items?.data ?? []).map((i) => ({
				priceId: i.price?.id ?? "",
				quantity: Number(i.quantity ?? 1),
			}));
			const mapped = mapStripeItemsToPlan(c.env, items);
			const nextTier =
				eventType === "customer.subscription.deleted"
					? "free"
					: mapped.planTier !== "free"
						? mapped.planTier
						: obj.metadata?.plan_tier === "team"
							? "team"
							: obj.metadata?.plan_tier === "pro"
								? "pro"
								: "free";
			const nextStatus =
				eventType === "customer.subscription.deleted" ? "canceled" : (obj.status ?? "active");
			const periodEnd = obj.current_period_end
				? new Date(obj.current_period_end * 1000).toISOString()
				: null;

			await db
				.prepare(
					`INSERT INTO org_subscriptions
						(org_id, plan_tier, status, seat_limit, extra_blob_gb, stripe_customer_id, stripe_subscription_id, current_period_end, created_at, updated_at)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(org_id) DO UPDATE SET
						plan_tier = excluded.plan_tier,
						status = excluded.status,
						seat_limit = excluded.seat_limit,
						extra_blob_gb = excluded.extra_blob_gb,
						stripe_customer_id = CASE WHEN excluded.stripe_customer_id != '' THEN excluded.stripe_customer_id ELSE org_subscriptions.stripe_customer_id END,
						stripe_subscription_id = CASE WHEN excluded.stripe_subscription_id != '' THEN excluded.stripe_subscription_id ELSE org_subscriptions.stripe_subscription_id END,
						current_period_end = excluded.current_period_end,
						updated_at = excluded.updated_at`,
				)
				.bind(
					orgId,
					nextTier,
					nextStatus,
					mapped.seatLimit,
					mapped.extraBlobGb,
					customerId,
					subscriptionId,
					periodEnd,
					now,
					now,
				)
				.run();

			await recordAuditLog(db, {
				orgId,
				actorUserId: null,
				action: `billing.${eventType.replace("customer.", "")}`,
				targetType: "subscription",
				targetId: subscriptionId,
				detail: { planTier: nextTier, status: nextStatus, extraBlobGb: mapped.extraBlobGb },
			});
		}
	} else if (eventType === "invoice.payment_failed") {
		const customerId = typeof obj.customer === "string" ? obj.customer : "";
		if (customerId) {
			const existing = await db
				.prepare("SELECT org_id FROM org_subscriptions WHERE stripe_customer_id = ? LIMIT 1")
				.bind(customerId)
				.first<{ org_id: string }>();
			if (existing) {
				await db
					.prepare(
						"UPDATE org_subscriptions SET status = 'past_due', updated_at = ? WHERE org_id = ?",
					)
					.bind(now, existing.org_id)
					.run();
				await recordAuditLog(db, {
					orgId: existing.org_id,
					actorUserId: null,
					action: "billing.payment_failed",
					targetType: "customer",
					targetId: customerId,
				});
			}
		}
	}

	await db
		.prepare(
			"INSERT INTO stripe_webhook_events (event_id, event_type, processed_at) VALUES (?, ?, ?)",
		)
		.bind(eventId, eventType, now)
		.run();

	return c.json({ ok: true, eventId });
});
