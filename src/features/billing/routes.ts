import { Hono } from "hono";
import type { AppBindings } from "../../types.ts";
import { requireAuth, resolveOrgAccess } from "../../lib/auth.ts";
import { newId, generateToken } from "../../lib/crypto.ts";
import type { DbPreparedStatement } from "../../lib/db.ts";
import { logEvent } from "../../lib/log.ts";
import { getOrgPlan, getOrgUsage, isHostedMode } from "../../lib/plans.ts";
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
		checkoutAvailable:
			!plan.subscription?.stripe_subscription_id ||
			["canceled", "incomplete_expired"].includes(plan.status),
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
	if (
		!["pro", "team"].includes(body?.tier ?? "") ||
		(body.interval !== undefined && !["monthly", "yearly"].includes(body.interval))
	)
		return c.json({ error: "Invalid tier or interval" }, 400);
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

	if (!c.env.APP_BASE_URL?.trim())
		return c.json({ error: "Configure APP_BASE_URL for Stripe billing" }, 503);
	const baseUrl = new URL(c.env.APP_BASE_URL.trim()).origin;
	for (const target of [body.successUrl, body.cancelUrl]) {
		if (target === undefined) continue;
		if (
			typeof target !== "string" ||
			!URL.canParse(target) ||
			!["https:", "http:"].includes(new URL(target).protocol) ||
			new URL(target).origin !== new URL(baseUrl).origin ||
			new URL(target).username ||
			new URL(target).password
		)
			return c.json({ error: "Invalid billing return URL" }, 400);
	}
	const successUrl =
		body.successUrl?.trim() ||
		`${baseUrl}/?org=${encodeURIComponent(resolved.access.orgSlug)}&billing=success`;
	const cancelUrl =
		body.cancelUrl?.trim() ||
		`${baseUrl}/?org=${encodeURIComponent(resolved.access.orgSlug)}&billing=cancel`;

	const plan = await getOrgPlan(db, c.env, resolved.access.orgId);
	if (
		plan.subscription?.stripe_subscription_id &&
		!["canceled", "incomplete_expired"].includes(plan.status)
	)
		return c.json({ error: "Manage the existing subscription in the billing portal" }, 409);
	if (
		[body.extraSeats ?? 0, body.extraStorageBlocks ?? 0].some(
			(value) => !Number.isSafeInteger(value) || value < 0,
		)
	)
		return c.json({ error: "Invalid add-on quantity" }, 400);
	if (
		(body.extraSeats || body.extraStorageBlocks) &&
		(tier !== "team" ||
			interval !== "monthly" ||
			(body.extraSeats && !c.env.STRIPE_PRICE_TEAM_SEAT_MONTHLY?.trim()) ||
			(body.extraStorageBlocks && !c.env.STRIPE_PRICE_STORAGE_50GB?.trim()))
	)
		return c.json({ error: "Requested add-on unavailable" }, 400);
	// A signed event from another integration sharing this Stripe account must
	// never establish a customer association just by naming a Nahboard org.
	const now = new Date().toISOString();
	const checkout = await db
		.prepare(`INSERT INTO org_subscriptions(org_id,created_at,updated_at,checkout_ref)
        VALUES(?,?,?,?) ON CONFLICT(org_id) DO UPDATE SET checkout_ref=CASE WHEN checkout_ref='' THEN excluded.checkout_ref ELSE checkout_ref END
        WHERE stripe_subscription_id='' OR status IN ('canceled','incomplete_expired') RETURNING checkout_ref`)
		.bind(resolved.access.orgId, now, now, generateToken("checkout"))
		.first<{ checkout_ref: string }>();
	if (!checkout) return c.json({ error: "Subscription already exists" }, 409);
	const params: Record<string, string> = {
		"subscription_data[metadata][nahboard_checkout]": checkout.checkout_ref,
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
		return c.json({ error: `Stripe checkout failed (${res.status})` }, 502);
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

	if (!c.env.APP_BASE_URL?.trim())
		return c.json({ error: "Configure APP_BASE_URL for Stripe billing" }, 503);
	const baseUrl = new URL(c.env.APP_BASE_URL.trim()).origin;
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
		return c.json({ error: `Stripe portal failed (${res.status})` }, 502);
	}
	return c.json({ url: res.data.url });
});

interface StripeEventEnvelope {
	created?: number;
	id?: string;
	type?: string;
	data?: {
		object?: {
			id?: string;
			client_reference_id?: string;
			customer?: string;
			subscription?: string;
			parent?: { subscription_details?: { subscription?: string } };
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
	if (!secret || !isHostedMode(c.env)) {
		return c.json({ error: "Stripe webhook secret is not configured" }, 501);
	}

	const rawBody = await c.req.text();
	const sigHeader = c.req.header("Stripe-Signature");
	const valid = await verifyStripeSignature(secret, sigHeader, rawBody);
	if (!valid) {
		logEvent("warn", "stripe.webhook_invalid_signature", {});
		return c.json({ error: "Invalid Stripe signature" }, 401);
	}

	let event: StripeEventEnvelope;
	try {
		event = JSON.parse(rawBody) as StripeEventEnvelope;
	} catch {
		return c.json({ error: "Invalid Stripe payload" }, 400);
	}
	const eventId = event?.id;
	const eventType = event?.type;
	const created = event?.created;
	if (
		typeof eventId !== "string" ||
		!eventId ||
		typeof eventType !== "string" ||
		!eventType ||
		typeof created !== "number" ||
		!Number.isSafeInteger(created) ||
		created <= 0
	)
		return c.json({ error: "Invalid Stripe event" }, 400);
	const db = c.get("db");
	const seen = () =>
		db.prepare("SELECT 1 FROM stripe_webhook_events WHERE event_id=?").bind(eventId).first();
	if (await seen()) return c.json({ ok: true, duplicate: true });
	const obj = event.data?.object;
	const now = new Date().toISOString();
	const statements: DbPreparedStatement[] = [];
	// Checkout completion alone is not proof of payment. Only subscription line items grant access.
	const failed = eventType === "invoice.payment_failed";
	const deleted = eventType === "customer.subscription.deleted";
	if (
		obj &&
		(failed ||
			deleted ||
			eventType === "customer.subscription.created" ||
			eventType === "customer.subscription.updated")
	) {
		const sub = failed
			? (obj.subscription ?? obj.parent?.subscription_details?.subscription)
			: obj.id;
		const customer = obj.customer;
		if (typeof sub === "string" && sub && typeof customer === "string" && customer) {
			const known = await db
				.prepare(
					"SELECT org_id FROM org_subscriptions WHERE stripe_subscription_id=? AND stripe_customer_id=?",
				)
				.bind(sub, customer)
				.first<{ org_id: string }>();
			const binding = obj.metadata?.nahboard_checkout;
			const orgId = known?.org_id || (failed || !binding ? null : obj.metadata?.org_id);
			if (orgId && (!known || failed || !obj.metadata?.org_id || obj.metadata.org_id === orgId)) {
				const mapped = mapStripeItemsToPlan(
					c.env,
					(obj.items?.data ?? []).map((item) => ({
						priceId: item.price?.id ?? "",
						quantity: item.quantity ?? 1,
					})),
				);
				const status = failed ? "past_due" : deleted ? "canceled" : obj.status || "incomplete";
				const tier = deleted ? "free" : mapped.planTier;
				const periodEnd = obj.current_period_end
					? new Date(obj.current_period_end * 1000).toISOString()
					: null;
				if (failed) {
					statements.push(
						db
							.prepare(`UPDATE org_subscriptions SET status='past_due',updated_at=?,stripe_event_created=?
                        WHERE org_id=? AND stripe_subscription_id=? AND stripe_customer_id=? AND stripe_event_created<=? AND status!='canceled'`)
							.bind(now, created, orgId, sub, customer, created),
					);
				} else {
					statements.push(
						db
							.prepare(`INSERT INTO org_subscriptions (org_id,plan_tier,status,seat_limit,extra_blob_gb,stripe_customer_id,stripe_subscription_id,current_period_end,created_at,updated_at,stripe_event_created)
                        SELECT id,?,?,?,?,?,?,?,?,?,? FROM organizations WHERE id=?
                        AND EXISTS (SELECT 1 FROM org_subscriptions s WHERE s.org_id=organizations.id AND
                            ((s.stripe_subscription_id=? AND s.stripe_customer_id=?) OR (s.checkout_ref!='' AND s.checkout_ref=?)))
                        AND NOT EXISTS (SELECT 1 FROM org_subscriptions WHERE org_id!=? AND (stripe_subscription_id=? OR stripe_customer_id=?))
                        ON CONFLICT(org_id) DO UPDATE SET plan_tier=excluded.plan_tier,status=excluded.status,checkout_ref='',
                            seat_limit=excluded.seat_limit,extra_blob_gb=excluded.extra_blob_gb,stripe_customer_id=excluded.stripe_customer_id,
                            stripe_subscription_id=excluded.stripe_subscription_id,current_period_end=excluded.current_period_end,
                            updated_at=excluded.updated_at,stripe_event_created=excluded.stripe_event_created
                        WHERE (stripe_customer_id='' OR stripe_customer_id=excluded.stripe_customer_id)
                            AND (stripe_subscription_id='' OR (stripe_subscription_id=excluded.stripe_subscription_id AND status!='canceled')
                                OR (status IN ('canceled','incomplete_expired') AND stripe_subscription_id!=excluded.stripe_subscription_id AND excluded.status!='canceled'))
                            AND (stripe_event_created<excluded.stripe_event_created OR (stripe_event_created=excluded.stripe_event_created
                                AND (excluded.status NOT IN ('active','trialing') OR status IN ('active','trialing','incomplete'))))`)
							.bind(
								tier,
								status,
								deleted ? null : mapped.seatLimit,
								deleted ? 0 : mapped.extraBlobGb,
								customer,
								sub,
								periodEnd,
								now,
								now,
								created,
								orgId,
								sub,
								customer,
								binding ?? "",
								orgId,
								sub,
								customer,
							),
					);
				}
				statements.push(
					db
						.prepare(`INSERT INTO audit_logs(id,org_id,action,target_type,target_id,detail_json,created_at)
                    SELECT ?,?,?,'subscription',?,?,? WHERE changes()=1`)
						.bind(
							newId("aud"),
							orgId,
							"billing." + eventType,
							sub,
							JSON.stringify({ eventId, status }),
							now,
						),
				);
			}
		}
	}
	// Unique insert last: a concurrent duplicate rolls back its whole transaction, including audit.
	statements.push(
		db
			.prepare("INSERT INTO stripe_webhook_events (event_id,event_type,processed_at) VALUES(?,?,?)")
			.bind(eventId, eventType, now),
	);
	try {
		await db.batch(statements);
	} catch (error) {
		if (await seen()) return c.json({ ok: true, duplicate: true });
		throw error;
	}
	return c.json({ ok: true, eventId });
});
