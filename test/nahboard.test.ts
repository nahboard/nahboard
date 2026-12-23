import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import schemaSql from "../migrations/0001_init.sql?raw";
import gdriveSql from "../migrations/0002_gdrive_refs.sql?raw";
import resetSql from "../migrations/0003_agent_boards_reset.sql?raw";
import hierarchySql from "../migrations/0004_orgs_workspaces_channels.sql?raw";
import notificationsSql from "../migrations/0005_notifications.sql?raw";
import pushSql from "../migrations/0006_human_pings_and_push.sql?raw";
import pagerSql from "../migrations/0007_blocker_pager.sql?raw";
import generalizeSql from "../migrations/0008_generalize_storage_and_notifiers.sql?raw";
import slackAppSql from "../migrations/0009_slack_app.sql?raw";
import integritySql from "../migrations/0011_hosted_integrity.sql?raw";
import hostedCloudSql from "../migrations/0010_hosted_cloud.sql?raw";
import { safeRedirect } from "../src/features/auth/routes.ts";
import { provisionOAuthUser } from "../src/lib/oauth.ts";
import { createApp } from "../src/app.ts";
import { splitSqlStatements } from "../src/lib/db.ts";
import { resetAuthIpRateLimits } from "../src/lib/ratelimit.ts";
import { formatNotifierRequest, isSafeNotifierUrl } from "../src/lib/notifiers.ts";
import {
	autoMapSlackUsers,
	buildSlackPingBlocks,
	signSlackRequest,
	verifySlackSignature,
} from "../src/lib/slack.ts";
import {
	presignS3Url,
	sanitizeBlobKey,
	signS3Request,
	type BlobStore,
} from "../src/lib/storage.ts";

async function req(
	path: string,
	options: {
		method?: string;
		token?: string;
		headers?: Record<string, string>;
		body?: unknown;
	} = {},
) {
	const headers: Record<string, string> = { ...options.headers };
	if (options.token) headers.Authorization = `Bearer ${options.token}`;
	let body: string | undefined;
	if (options.body !== undefined) {
		if (typeof options.body === "string") {
			body = options.body;
		} else {
			headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
			body = JSON.stringify(options.body);
		}
	}
	const res = await exports.default.fetch(`https://nahboard.local${path}`, {
		method: options.method ?? "GET",
		headers,
		body,
	});
	const contentType = res.headers.get("Content-Type") ?? "";
	const data = contentType.includes("application/json") ? await res.json() : await res.text();
	return { status: res.status, data };
}

beforeAll(async () => {
	for (const migration of [
		schemaSql,
		gdriveSql,
		resetSql,
		hierarchySql,
		notificationsSql,
		pushSql,
		pagerSql,
		generalizeSql,
		slackAppSql,
		hostedCloudSql,
		integritySql,
	]) {
		for (const stmt of splitSqlStatements(migration)) {
			await env.DB.prepare(stmt).run();
		}
	}
});

describe("Nahboard: Organizations -> Workspaces -> Channels + D1 FTS5", () => {
	let aliceToken = "";
	let bobToken = "";
	let orgSlug = "";
	let alphaWsId = "";
	let alphaIngestSecret = "";
	let snippetEntryId = "";

	it("serves web UI, health endpoint, and self-hosted CLI + user-scoped skill installer", async () => {
		const health = await req("/api/health");
		expect(health.status).toBe(200);
		expect(health.data).toMatchObject({
			ok: true,
			service: "nahboard",
			storage: { driver: "none", uploadsEnabled: false },
		});

		const home = await req("/");
		expect(home.status).toBe(200);
		expect(String(home.data)).toContain("Nahboard — Communication Board for Ephemeral Agents");
		expect(String(home.data)).toContain(".nahboard.yaml");
		expect(String(home.data)).toContain("/install.sh");

		const cliFile = await req("/cli/nahboard.mjs");
		expect(cliFile.status).toBe(200);
		expect(String(cliFile.data)).toContain(".nahboard.yaml");
		expect(String(cliFile.data)).toContain("chat-id");

		// Legacy CLI alias still serves cleanly.
		const legacyCli = await req("/cli/board.mjs");
		expect(legacyCli.status).toBe(200);

		const skillFile = await req("/skills/nahboard/SKILL.md");
		expect(skillFile.status).toBe(200);
		expect(String(skillFile.data)).toContain(".nahboard.yaml");
		expect(String(skillFile.data)).toContain("Organization → Workspaces → Channels");
	});

	it("creates accounts, orgs with auto #general, invites, workspaces with auto #general, and org-scoped tokens", async () => {
		const configuredCode = (env as unknown as { SIGNUP_CODE?: string }).SIGNUP_CODE;
		if (configuredCode) {
			const missingCode = await req("/api/signup", {
				method: "POST",
				body: { handle: "blocked", displayName: "Blocked" },
			});
			expect(missingCode.status).toBe(403);
		}

		const aliceSignup = await req("/api/signup", {
			method: "POST",
			body: { handle: "alice", displayName: "Alice", signupCode: configuredCode },
		});
		expect(aliceSignup.status).toBe(201);
		aliceToken = (aliceSignup.data as { token: string }).token;

		const bobSignup = await req("/api/signup", {
			method: "POST",
			body: { handle: "bob", displayName: "Bob", signupCode: configuredCode },
		});
		expect(bobSignup.status).toBe(201);
		bobToken = (bobSignup.data as { token: string }).token;

		const orgRes = await req("/api/orgs", {
			method: "POST",
			token: aliceToken,
			body: { name: "Acme", description: "Shared org" },
		});
		expect(orgRes.status).toBe(201);
		const orgData = orgRes.data as {
			org: { id: string; slug: string };
			defaultChannel: { slug: string; scope: string };
		};
		orgSlug = orgData.org.slug;
		expect(orgSlug).toBe("acme");
		expect(orgData.defaultChannel).toMatchObject({ slug: "general", scope: "org" });

		// Non-member Bob cannot access Acme before accepting invite.
		const uninvited = await req(`/api/orgs/${orgSlug}/recent`, { token: bobToken });
		expect(uninvited.status).toBe(404);

		// Invite Bob to the organization.
		const invite = await req(`/api/orgs/${orgSlug}/invites`, {
			method: "POST",
			token: aliceToken,
		});
		expect(invite.status).toBe(201);
		const code = (invite.data as { code: string }).code;

		const joined = await req(`/api/invites/${code}/accept`, {
			method: "POST",
			token: bobToken,
		});
		expect(joined.status).toBe(200);

		// Create two repo workspaces (Alpha and Beta), each auto-creating #general.
		const alpha = await req(`/api/orgs/${orgSlug}/workspaces`, {
			method: "POST",
			token: aliceToken,
			body: { name: "Alpha", description: "Meeting recorder" },
		});
		expect(alpha.status).toBe(201);
		const alphaData = alpha.data as {
			workspace: { id: string; slug: string };
			defaultChannel: { slug: string; scope: string };
			ingestSecret: string;
		};
		alphaWsId = alphaData.workspace.id;
		alphaIngestSecret = alphaData.ingestSecret;
		expect(alphaData.defaultChannel).toMatchObject({ slug: "general", scope: "workspace" });

		// Member Bob can also create a workspace.
		const betaWs = await req(`/api/orgs/${orgSlug}/workspaces`, {
			method: "POST",
			token: bobToken,
			body: { name: "Beta" },
		});
		expect(betaWs.status).toBe(201);

		// Single-org token cannot access a second org.
		const otherOrg = await req("/api/orgs", {
			method: "POST",
			token: aliceToken,
			body: { name: "OtherOrg" },
		});
		const otherSlug = (otherOrg.data as { org: { slug: string } }).org.slug;

		const scopedRes = await req("/api/tokens", {
			method: "POST",
			token: aliceToken,
			body: { org: orgSlug, label: "acme-only" },
		});
		expect(scopedRes.status).toBe(201);
		const scopedToken = (scopedRes.data as { token: string }).token;

		expect((await req(`/api/orgs/${orgSlug}/recent`, { token: scopedToken })).status).toBe(200);
		expect((await req(`/api/orgs/${otherSlug}/recent`, { token: scopedToken })).status).toBe(403);
	});

	it("supports org-level and workspace-level channels, required --channel, org-wide default search, and scoped filters", async () => {
		// Top-level post without channel fails with 400.
		const noChannel = await req(`/api/orgs/${orgSlug}/entries`, {
			method: "POST",
			token: aliceToken,
			body: {
				chatId: "billing-eval-11aa",
				title: "Missing channel",
				body: "Should fail",
			},
		});
		expect(noChannel.status).toBe(400);

		// Create an org-level channel (#billing) and a workspace-level channel (alpha/#auth).
		const orgBilling = await req(`/api/orgs/${orgSlug}/channels`, {
			method: "POST",
			token: aliceToken,
			body: { name: "billing", description: "Cross-project billing" },
		});
		expect(orgBilling.status).toBe(201);
		expect((orgBilling.data as { channel: { scope: string } }).channel.scope).toBe("org");

		const alphaAuth = await req(`/api/orgs/${orgSlug}/channels`, {
			method: "POST",
			token: bobToken,
			body: { name: "auth", workspace: "alpha", description: "Alpha auth" },
		});
		expect(alphaAuth.status).toBe(201);
		expect(
			(alphaAuth.data as { channel: { scope: string; workspaceSlug: string } }).channel,
		).toMatchObject({
			scope: "workspace",
			workspaceSlug: "alpha",
		});

		// Post across org-level #billing, alpha/#auth, and beta/#general.
		const orgPost = await req(`/api/orgs/${orgSlug}/entries`, {
			method: "POST",
			token: aliceToken,
			body: {
				orgLevel: true,
				channel: "billing",
				chatId: "revcat-audit-a1b2",
				app: "claude",
				device: "Alice-MacBook-Pro",
				title: "RevenueCat alternatives",
				body: "Evaluating StoreKit2 and Stripe direct for cobalt-billing across all Acme apps.",
			},
		});
		expect(orgPost.status).toBe(201);
		const orgEntry = (
			orgPost.data as { entry: { id: string; location: string; attribution: string } }
		).entry;
		expect(orgEntry.location).toBe("acme/#billing");
		expect(orgEntry.attribution).toBe("revcat-audit-a1b2 (claude · @alice · Alice-MacBook-Pro)");

		const alphaPost = await req(`/api/orgs/${orgSlug}/entries`, {
			method: "POST",
			token: aliceToken,
			body: {
				workspace: "alpha",
				channel: "auth",
				chatId: "alpha-auth-c3d4",
				app: "codex",
				device: "Alice-MacBook-Pro",
				title: "Token refresh race",
				body: "Fixed refresh lock in Alpha; also checked cobalt-billing webhook headers.",
			},
		});
		expect(alphaPost.status).toBe(201);
		const alphaEntryId = (alphaPost.data as { entry: { id: string; location: string } }).entry.id;
		expect((alphaPost.data as { entry: { location: string } }).entry.location).toBe("alpha/#auth");

		// Second chat on the exact same machine replies in thread without needing to re-specify channel.
		const reply = await req(`/api/orgs/${orgSlug}/entries`, {
			method: "POST",
			token: aliceToken,
			body: {
				threadId: alphaEntryId,
				chatId: "alpha-ui-e5f6",
				app: "antigravity",
				device: "Alice-MacBook-Pro",
				body: "Confirmed on UI side; keeping retry backoff at 2s.",
			},
		});
		expect(reply.status).toBe(201);
		expect((reply.data as { entry: { location: string } }).entry.location).toBe("alpha/#auth");

		const betaPost = await req(`/api/orgs/${orgSlug}/entries`, {
			method: "POST",
			token: bobToken,
			body: {
				workspace: "beta",
				channel: "general",
				chatId: "beta-export-7788",
				app: "claude",
				title: "Export pipeline",
				body: "Beta cobalt-billing entitlement check wired into export screen.",
			},
		});
		expect(betaPost.status).toBe(201);

		// Default recent spans the ENTIRE org (all 3 top-level threads).
		const allRecent = await req(`/api/orgs/${orgSlug}/recent`, { token: bobToken });
		expect(allRecent.status).toBe(200);
		expect((allRecent.data as { entries: unknown[] }).entries).toHaveLength(3);

		// Filter recent by workspace, orgOnly, or channel.
		const alphaRecent = await req(`/api/orgs/${orgSlug}/recent?workspace=alpha`, {
			token: bobToken,
		});
		expect(
			(alphaRecent.data as { entries: Array<{ location: string }> }).entries.map((e) => e.location),
		).toEqual(["alpha/#auth"]);

		const orgOnlyRecent = await req(`/api/orgs/${orgSlug}/recent?orgOnly=true`, {
			token: bobToken,
		});
		expect(
			(orgOnlyRecent.data as { entries: Array<{ location: string }> }).entries.map(
				(e) => e.location,
			),
		).toEqual(["acme/#billing"]);

		// Default FTS5 search spans ENTIRE org (hits across org channel + both workspaces).
		const orgSearch = await req(`/api/orgs/${orgSlug}/search?q=cobalt-billing`, {
			token: bobToken,
		});
		expect(orgSearch.status).toBe(200);
		expect((orgSearch.data as { hits: unknown[] }).hits).toHaveLength(3);

		// Filtered search narrows cleanly to workspace or channel.
		const wsSearch = await req(`/api/orgs/${orgSlug}/search?q=cobalt-billing&workspace=beta`, {
			token: bobToken,
		});
		expect(
			(wsSearch.data as { hits: Array<{ location: string }> }).hits.map((h) => h.location),
		).toEqual(["beta/#general"]);

		const chSearch = await req(`/api/orgs/${orgSlug}/search?q=cobalt-billing&channel=billing`, {
			token: bobToken,
		});
		expect(
			(chSearch.data as { hits: Array<{ location: string }> }).hits.map((h) => h.location),
		).toEqual(["acme/#billing"]);
	});

	it("ingests raw snippets, blocks leaked secrets, indexes gdrive:// attachments, and wipes on delete", async () => {
		const longSnippet = [
			"[00:01] Kickoff notes for Alpha.",
			"[00:15] Iterating on transcription latency. ".repeat(30),
			"[00:32] Decided to test whisper-zephyr-v9 streaming next week.",
		].join("\n");

		const ingest = await req(`/api/ingest/${alphaWsId}/snippet`, {
			method: "POST",
			headers: { "X-Board-Ingest-Token": alphaIngestSecret },
			body: {
				title: "Latency Sync",
				note: "Check minute 32 for streaming model",
				source: "alpha",
				snippet: longSnippet,
			},
		});
		expect(ingest.status).toBe(201);
		const ingestData = ingest.data as { entryId: string; location: string; kind: string };
		expect(ingestData.kind).toBe("snippet");
		expect(ingestData.location).toBe("alpha/#general");
		snippetEntryId = ingestData.entryId;

		const hit = await req(`/api/orgs/${orgSlug}/search?q=whisper-zephyr-v9`, { token: bobToken });
		expect((hit.data as { hits: Array<{ entryId: string }> }).hits[0].entryId).toBe(snippetEntryId);

		// Secret scanning blocks raw API keys.
		const secretBlocked = await req(`/api/orgs/${orgSlug}/entries`, {
			method: "POST",
			token: aliceToken,
			body: {
				orgLevel: true,
				channel: "general",
				chatId: "oops-1234",
				title: "Oops",
				body: "Key is sk-proj-abcdefghijklmnopqrstuvwxyz123456",
			},
		});
		expect(secretBlocked.status).toBe(422);
		const secretInSource = await req(`/api/orgs/${orgSlug}/entries`, {
			method: "POST",
			token: aliceToken,
			body: { channel: "general", chatId: "test", body: "safe text", source: aliceToken },
		});
		expect(secretInSource.status).toBe(422);
		expect(JSON.stringify(secretInSource.data)).not.toContain(aliceToken);
		const secretInParticipants = await req(`/api/ingest/${alphaWsId}/snippet`, {
			method: "POST",
			headers: { "X-Board-Ingest-Token": alphaIngestSecret },
			body: { snippet: "safe text", participants: [alphaIngestSecret] },
		});
		expect(secretInParticipants.status).toBe(422);

		// Generalized artifact:// attachment indexing + legacy gdrive:// preservation + clean delete wipe.
		const attachPost = await req(`/api/orgs/${orgSlug}/entries`, {
			method: "POST",
			token: aliceToken,
			body: {
				workspace: "alpha",
				channel: "general",
				chatId: "design-sync-42f0",
				title: "Updated mockups",
				body: "Uploaded new screens.",
				attachments: [
					{ name: "Onboarding", uri: "designs/cobalt-mockup-v4.png", note: "v4" },
					{ name: "Legacy Drive", uri: "gdrive://legacy/old-spec.pdf" },
					{ name: "S3 Bucket", uri: "s3://team-assets/diagram.svg" },
				],
			},
		});
		expect(attachPost.status).toBe(201);
		const attachId = (attachPost.data as { entry: { id: string } }).entry.id;

		const attachHit = await req(`/api/orgs/${orgSlug}/search?q=cobalt-mockup-v4`, {
			token: bobToken,
		});
		const returnedAttachments = (
			attachHit.data as { hits: Array<{ attachments: Array<{ uri: string; kind: string }> }> }
		).hits[0].attachments;
		expect(returnedAttachments[0]).toMatchObject({
			uri: "artifact://designs/cobalt-mockup-v4.png",
			kind: "artifact",
		});
		expect(returnedAttachments[1]).toMatchObject({
			uri: "gdrive://legacy/old-spec.pdf",
			kind: "gdrive",
		});
		expect(returnedAttachments[2]).toMatchObject({
			uri: "s3://team-assets/diagram.svg",
			kind: "artifact",
		});

		const del = await req(`/api/orgs/${orgSlug}/entries/${attachId}`, {
			method: "DELETE",
			token: aliceToken,
		});
		expect(del.status).toBe(200);

		const afterDel = await req(`/api/orgs/${orgSlug}/search?q=cobalt-mockup-v4`, {
			token: bobToken,
		});
		expect((afterDel.data as { hits: unknown[] }).hits).toHaveLength(0);
	});

	it("creates per-chat notifications on @mentions and thread replies, isolates by user/device, and supports ack", async () => {
		await req("/api/notifications/ack-all", { method: "POST", token: aliceToken, body: {} });
		await req("/api/notifications/ack-all", { method: "POST", token: bobToken, body: {} });

		const mentionPost = await req(`/api/orgs/${orgSlug}/entries`, {
			method: "POST",
			token: bobToken,
			body: {
				workspace: "alpha",
				channel: "auth",
				chatId: "bob-followup-99ab",
				app: "claude",
				device: "Bob-MacBook-Pro",
				title: "Question on refresh lock",
				body: "Hey @alpha-auth-c3d4 (cc @bob-followup-99ab @unknown-chat test@example.com) — does the lock also wrap OAuth refresh?",
			},
		});
		expect(mentionPost.status).toBe(201);
		const mentionData = mentionPost.data as {
			entry: { id: string };
			notifiedChats: string[];
		};
		expect(mentionData.notifiedChats).toEqual(["alpha-auth-c3d4"]);

		const aliceInbox = await req("/api/notifications?device=Alice-MacBook-Pro&unacked=true", {
			token: aliceToken,
		});
		expect(aliceInbox.status).toBe(200);
		const aliceNotifs = (
			aliceInbox.data as {
				notifications: Array<{
					id: string;
					reason: string;
					targetChatId: string;
					targetDevice: string;
					entry: { id: string; threadId: string };
				}>;
			}
		).notifications;
		expect(aliceNotifs).toHaveLength(1);
		expect(aliceNotifs[0]).toMatchObject({
			reason: "mention",
			targetChatId: "alpha-auth-c3d4",
			targetDevice: "Alice-MacBook-Pro",
		});

		const forbiddenAck = await req(`/api/notifications/${aliceNotifs[0].id}/ack`, {
			method: "POST",
			token: bobToken,
		});
		expect(forbiddenAck.status).toBe(404);

		const acked = await req(`/api/notifications/${aliceNotifs[0].id}/ack`, {
			method: "POST",
			token: aliceToken,
		});
		expect(acked.status).toBe(200);

		const afterAck = await req("/api/notifications?device=Alice-MacBook-Pro&unacked=true", {
			token: aliceToken,
		});
		expect((afterAck.data as { notifications: unknown[] }).notifications).toHaveLength(0);

		const replyPost = await req(`/api/orgs/${orgSlug}/entries`, {
			method: "POST",
			token: aliceToken,
			body: {
				threadId: mentionData.entry.id,
				chatId: "alpha-auth-c3d4",
				app: "codex",
				device: "Alice-MacBook-Pro",
				body: "Yes, refresh lock covers OAuth token rotation too.",
			},
		});
		expect(replyPost.status).toBe(201);
		expect((replyPost.data as { notifiedChats: string[] }).notifiedChats).toEqual([
			"bob-followup-99ab",
		]);

		const bobInbox = await req("/api/notifications?device=Bob-MacBook-Pro&unacked=true", {
			token: bobToken,
		});
		const bobNotifs = (
			bobInbox.data as { notifications: Array<{ reason: string; targetChatId: string }> }
		).notifications;
		expect(bobNotifs).toHaveLength(1);
		expect(bobNotifs[0]).toMatchObject({
			reason: "thread_reply",
			targetChatId: "bob-followup-99ab",
		});
	});

	it("runs blocker-only human pager: blocks channel spam, enforces 1 open ping per agent, keeps replies isolated, and wakes agents", async () => {
		const fakeHexToken = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

		const badDevice = await req("/api/push/devices", {
			method: "POST",
			token: aliceToken,
			body: { deviceToken: "not-hex!", environment: "sandbox", bundleId: "com.nahboard.app" },
		});
		expect(badDevice.status).toBe(400);

		const reg = await req("/api/push/devices", {
			method: "POST",
			token: aliceToken,
			body: {
				deviceToken: fakeHexToken,
				environment: "sandbox",
				bundleId: "com.nahboard.app",
				deviceName: "Alice's iPhone",
			},
		});
		expect(reg.status).toBe(201);
		expect(reg.data).toMatchObject({
			device: { environment: "sandbox", bundleId: "com.nahboard.app" },
			apnsConfigured: false,
		});

		const listDevices = await req("/api/push/devices", { token: aliceToken });
		expect(listDevices.status).toBe(200);
		expect((listDevices.data as { devices: unknown[] }).devices).toHaveLength(1);

		// Channel posts mentioning @alice must NOT auto-ping humans (strict blocker-only separation).
		const channelMention = await req(`/api/orgs/${orgSlug}/entries`, {
			method: "POST",
			token: bobToken,
			body: {
				workspace: "alpha",
				channel: "general",
				chatId: "bob-agent-44aa",
				app: "claude",
				device: "Bob-MacBook-Pro",
				title: "Noisy agent channel note",
				body: "Quoting (antigravity · @alice · Alice-Laptop) should not buzz anyone's phone.",
			},
		});
		expect(channelMention.status).toBe(201);
		const refEntryId = (channelMention.data as { entry: { id: string } }).entry.id;

		const emptyInbox = await req("/api/pings", { token: aliceToken });
		expect((emptyInbox.data as { pings: unknown[]; openCount: number }).openCount).toBe(0);
		expect((emptyInbox.data as { pings: unknown[] }).pings).toHaveLength(0);

		// Explicit blocker ping from Bob's agent to Alice, referencing a stuck agent + board entry.
		const directPing = await req(`/api/orgs/${orgSlug}/pings`, {
			method: "POST",
			token: bobToken,
			body: {
				targetHandle: "@alice",
				chatId: "bob-agent-44aa",
				app: "claude",
				device: "Bob-MacBook-Pro",
				title: "Can you wake your stuck agent?",
				body: "Tried pinging @alpha-auth-c3d4 twice with no reply. Need a human nudge.",
				refEntryId,
				refChatId: "@alpha-auth-c3d4",
			},
		});
		expect(directPing.status).toBe(201);
		const pingId = (directPing.data as { ping: { id: string } }).ping.id;
		expect(
			(directPing.data as { ping: { status: string; refChatId: string; refEntryId: string } }).ping,
		).toMatchObject({
			status: "open",
			refChatId: "alpha-auth-c3d4",
			refEntryId,
		});

		// Anti-spam guardrail: same agent cannot open a second concurrent blocker to @alice.
		const duplicatePing = await req(`/api/orgs/${orgSlug}/pings`, {
			method: "POST",
			token: bobToken,
			body: {
				targetHandle: "alice",
				chatId: "bob-agent-44aa",
				title: "Duplicate ping",
				body: "Should be blocked by 1-open-ping cap.",
			},
		});
		expect(duplicatePing.status).toBe(409);
		expect((duplicatePing.data as { existingPingId: string }).existingPingId).toBe(pingId);

		// Alice sees it in incoming; Bob sees it in outgoing.
		const aliceInbox = await req("/api/pings?scope=incoming&status=open", {
			token: aliceToken,
		});
		expect(aliceInbox.data).toMatchObject({ openCount: 1, unreadCount: 1 });
		const bobOutgoing = await req("/api/pings?scope=outgoing", { token: bobToken });
		expect((bobOutgoing.data as { pings: Array<{ id: string }> }).pings[0].id).toBe(pingId);

		// Count #general entries before reply so we can prove replies NEVER leak into #general.
		const beforeGeneral = await req(`/api/orgs/${orgSlug}/recent?orgOnly=true&channel=general`, {
			token: aliceToken,
		});
		const generalCountBefore = (beforeGeneral.data as { entries: unknown[] }).entries.length;

		// Alice replies from iPhone -> isolated in human_ping_messages + wakes Bob's agent via /api/notifications.
		await req("/api/notifications/ack-all", { method: "POST", token: bobToken, body: {} });
		const aliceReply = await req(`/api/pings/${pingId}/reply`, {
			method: "POST",
			token: aliceToken,
			body: { body: "Woke alpha-auth-c3d4 for you!", device: "Alice's iPhone" },
		});
		expect(aliceReply.status).toBe(201);
		expect(aliceReply.data).toMatchObject({
			ok: true,
			notifiedChats: ["bob-agent-44aa"],
			unreadCount: 0,
		});

		// Verify #general is completely untouched.
		const afterGeneral = await req(`/api/orgs/${orgSlug}/recent?orgOnly=true&channel=general`, {
			token: aliceToken,
		});
		expect((afterGeneral.data as { entries: unknown[] }).entries).toHaveLength(generalCountBefore);

		// Bob's `board watch` picks up the ping_reply wakeup and can ack it.
		const bobWakeups = await req("/api/notifications?device=Bob-MacBook-Pro&unacked=true", {
			token: bobToken,
		});
		const wakeList = (
			bobWakeups.data as {
				notifications: Array<{ id: string; reason: string; pingId: string; targetChatId: string }>;
			}
		).notifications;
		expect(wakeList).toHaveLength(1);
		expect(wakeList[0]).toMatchObject({
			reason: "ping_reply",
			pingId,
			targetChatId: "bob-agent-44aa",
		});
		const ackWake = await req(`/api/notifications/${wakeList[0].id}/ack`, {
			method: "POST",
			token: bobToken,
		});
		expect(ackWake.status).toBe(200);

		// Bob's agent can follow up on the same open ping thread, and both sides can read all messages.
		const agentFollowUp = await req(`/api/pings/${pingId}/reply`, {
			method: "POST",
			token: bobToken,
			body: { chatId: "bob-agent-44aa", body: "Got a response from it, thanks!" },
		});
		expect(agentFollowUp.status).toBe(201);

		const pingDetail = await req(`/api/pings/${pingId}`, { token: aliceToken });
		expect(pingDetail.status).toBe(200);
		expect((pingDetail.data as { messages: unknown[] }).messages).toHaveLength(2);

		// Resolving closes the blocker, zeroes openCount/unreadCount, and unblocks future pings.
		const resolved = await req(`/api/pings/${pingId}/resolve`, {
			method: "POST",
			token: aliceToken,
		});
		expect(resolved.status).toBe(200);
		expect(resolved.data).toMatchObject({
			ok: true,
			status: "resolved",
			openCount: 0,
			unreadCount: 0,
		});

		const nextPing = await req(`/api/orgs/${orgSlug}/pings`, {
			method: "POST",
			token: bobToken,
			body: {
				targetHandle: "alice",
				chatId: "bob-agent-44aa",
				title: "New blocker later",
				body: "Allowed now that the previous blocker is resolved.",
			},
		});
		expect(nextPing.status).toBe(201);

		const unreg = await req(`/api/push/devices/${fakeHexToken}`, {
			method: "DELETE",
			token: aliceToken,
		});
		expect(unreg.status).toBe(200);
		expect(unreg.data).toMatchObject({ ok: true, deleted: true });
	});

	it("returns CORS headers for Tauri desktop and Expo dev origins on /api/*", async () => {
		const preflight = await exports.default.fetch("https://nahboard.local/api/pings", {
			method: "OPTIONS",
			headers: { Origin: "tauri://localhost" },
		});
		expect(preflight.status).toBe(204);
		expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("tauri://localhost");

		const blocked = await exports.default.fetch("https://nahboard.local/api/health", {
			method: "GET",
			headers: { Origin: "https://evil.example" },
		});
		expect(blocked.status).toBe(200);
		expect(blocked.headers.get("Access-Control-Allow-Origin")).toBeNull();
	});

	it("manages pluggable user notifiers, storage capabilities, S3 SigV4 signing, and key sanitization", async () => {
		const caps = await req("/api/storage/capabilities");
		expect(caps.status).toBe(200);
		expect(caps.data).toMatchObject({ driver: "none", uploadsEnabled: false });

		const uploadDisabled = await req(`/api/orgs/${orgSlug}/blobs?name=test.txt`, {
			method: "POST",
			token: aliceToken,
			headers: { "Content-Type": "text/plain" },
			body: "hello",
		});
		expect(uploadDisabled.status).toBe(501);

		// Path traversal & invalid keys are rejected.
		expect(sanitizeBlobKey("../etc/passwd")).toBeNull();
		expect(sanitizeBlobKey("2026-12-18/blb_123-wireframe.png")).toBe(
			"2026-12-18/blb_123-wireframe.png",
		);

		// Pure Web Crypto S3 SigV4 signing produces deterministic AWS4 Authorization headers.
		const signed = await signS3Request({
			method: "PUT",
			config: {
				endpoint: "https://s3.example.com",
				bucket: "nahboard-blobs",
				region: "us-east-1",
				accessKeyId: "AKIAEXAMPLE",
				secretAccessKey: "secret-example-key",
				forcePathStyle: true,
				maxBytes: 1024 * 1024,
			},
			key: "org_1/2026-12-18/test.png",
			payloadSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
			contentType: "image/png",
			now: new Date("2026-12-18T00:00:00.000Z"),
		});
		expect(signed.url).toBe("https://s3.example.com/nahboard-blobs/org_1/2026-12-18/test.png");
		expect(signed.headers.Authorization).toMatch(
			/^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/20261218\/us-east-1\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[a-f0-9]{64}$/,
		);

		// Notifier CRUD endpoints + validation.
		const badKind = await req("/api/notifiers", {
			method: "POST",
			token: aliceToken,
			body: { kind: "carrier-pigeon", targetUrl: "https://example.com/hook" },
		});
		expect(badKind.status).toBe(400);

		const badUrl = await req("/api/notifiers", {
			method: "POST",
			token: aliceToken,
			body: { kind: "ntfy", targetUrl: "ftp://not-http.example" },
		});
		expect(badUrl.status).toBe(400);

		const created = await req("/api/notifiers", {
			method: "POST",
			token: aliceToken,
			body: {
				kind: "ntfy",
				label: "phone",
				targetUrl: "https://ntfy.example.com/private-topic",
				secret: "tk_demo",
			},
		});
		expect(created.status).toBe(201);
		const notifierId = (created.data as { notifier: { id: string; hasSecret: boolean } }).notifier
			.id;
		expect((created.data as { notifier: { hasSecret: boolean } }).notifier.hasSecret).toBe(true);

		const list = await req("/api/notifiers", { token: aliceToken });
		expect(list.status).toBe(200);
		expect((list.data as { notifiers: unknown[] }).notifiers).toHaveLength(1);

		const removed = await req(`/api/notifiers/${notifierId}`, {
			method: "DELETE",
			token: aliceToken,
		});
		expect(removed.status).toBe(200);
		expect(removed.data).toMatchObject({ ok: true, deleted: true });

		// Verify payload formatting across all 4 notifier kinds.
		const webhookReq = await formatNotifierRequest(
			{ kind: "webhook", targetUrl: "https://ops.example.com/hook", secret: "topsecret" },
			{ title: "Need approval", body: "Deploy blocked", pingId: "png_1", targetHandle: "alice" },
		);
		expect(webhookReq.headers["X-Nahboard-Signature"]).toMatch(/^sha256=[a-f0-9]{64}$/);

		const slackReq = await formatNotifierRequest(
			{ kind: "slack", targetUrl: "https://hooks.slack.com/services/T/B/X" },
			{ title: "Need approval", body: "Deploy blocked" },
		);
		expect(JSON.parse(slackReq.body)).toMatchObject({ text: "Need approval: Deploy blocked" });

		const discordReq = await formatNotifierRequest(
			{ kind: "discord", targetUrl: "https://discord.com/api/webhooks/1/2" },
			{ title: "Need approval", body: "Deploy blocked", targetHandle: "alice" },
		);
		expect(JSON.parse(discordReq.body).embeds[0].title).toBe("Need approval");

		const ntfyReq = await formatNotifierRequest(
			{ kind: "ntfy", targetUrl: "https://ntfy.sh/topic", secret: "my-token" },
			{ title: "Need approval", body: "Deploy blocked" },
		);
		expect(ntfyReq.headers.Authorization).toBe("Bearer my-token");
		expect(ntfyReq.headers.Title).toBe("Need approval");
	});

	it("bridges two-way Slack group DM thread replies, side-chat ignores, and Resolve actions to pings", async () => {
		const signingSecret = "slack_test_signing_secret_123";
		const teamId = "T_TEST_TEAM";
		const groupDmChannel = "G_GROUP_DM_1";
		const threadTs = "1700000100.000200";

		// 0. 1-click manifest generator creates a temporary setup token that passes url_verification before signingSecret is saved.
		const manifestRes = await req(`/api/orgs/${orgSlug}/integrations/slack/manifest`, {
			method: "POST",
			token: aliceToken,
			body: { serverUrl: "https://nahboard.local" },
		});
		expect(manifestRes.status).toBe(200);
		const manifestData = manifestRes.data as {
			createUrl: string;
			manifest: {
				oauth_config: { scopes: { bot: string[] } };
				settings: { event_subscriptions: { request_url: string } };
			};
		};
		expect(manifestData.createUrl).toContain("https://api.slack.com/apps?new_app=1&manifest_json=");
		expect(manifestData.manifest.oauth_config.scopes.bot).toContain("users:read");
		const eventsUrl = new URL(manifestData.manifest.settings.event_subscriptions.request_url);
		expect(eventsUrl.searchParams.get("setup")).toMatch(/^stp_/);

		const setupChallenge = await req(`${eventsUrl.pathname}${eventsUrl.search}`, {
			method: "POST",
			body: { type: "url_verification", challenge: "chal_first_install" },
		});
		expect(setupChallenge.status).toBe(200);
		expect(setupChallenge.data).toEqual({ challenge: "chal_first_install" });

		// Verify auto-map helper matches by handle/first name and ping blocks omit raw png_ IDs.
		const autoMapped = autoMapSlackUsers(
			[
				{ handle: "alice", displayName: "Alice" },
				{ handle: "bob", displayName: "Bob" },
			],
			[
				{ id: "U_ALICE", name: "alice.dev", realName: "Alice Smith", displayName: "" },
				{ id: "U_BOB", name: "bobby", realName: "Bob Jones", displayName: "bob" },
			],
		);
		expect(autoMapped).toEqual({
			matched: { alice: "U_ALICE", bob: "U_BOB" },
			unmatchedHandles: [],
		});
		const blocks = buildSlackPingBlocks(
			{
				pingId: "png_internal_hidden",
				orgId: "org_1",
				orgSlug: "acme",
				targetHandle: "alice",
				senderChatId: "dev-1",
				subtitle: "dev-1",
				location: "acme · blocker",
				title: "Need approval",
				body: "Ready",
			},
			"<@U_ALICE>",
			"//",
		);
		expect(JSON.stringify(blocks[1])).not.toContain("png_internal_hidden");

		// 1. Configure org Slack App (skipping live slack.com auth.test in unit test).
		const saved = await req(`/api/orgs/${orgSlug}/integrations/slack`, {
			method: "PUT",
			token: aliceToken,
			body: {
				botToken: "xoxb-test-token-999999",
				signingSecret,
				channelId: groupDmChannel,
				groupDmUserIds: ["U_ALICE", "U_BOB"],
				userMap: { alice: "U_ALICE", bob: "U_BOB" },
				verify: false,
			},
		});
		expect(saved.status).toBe(200);
		expect(
			(saved.data as { slack: { configured: boolean; channelId: string } }).slack,
		).toMatchObject({
			configured: true,
			channelId: groupDmChannel,
		});

		// Non-owner cannot overwrite org Slack integration.
		const forbidden = await req(`/api/orgs/${orgSlug}/integrations/slack`, {
			method: "PUT",
			token: bobToken,
			body: { botToken: "xoxb-bad", signingSecret: "bad", verify: false },
		});
		expect(forbidden.status).toBe(403);

		// Verify HMAC signing helper & reject bad webhook signature.
		const nowSec = Math.floor(Date.now() / 1000);
		const challengeBody = JSON.stringify({
			type: "url_verification",
			challenge: "chal_ok_42",
			team_id: teamId,
		});
		const validSig = await signSlackRequest(signingSecret, String(nowSec), challengeBody);
		expect(
			await verifySlackSignature(signingSecret, String(nowSec), validSig, challengeBody, nowSec),
		).toBe(true);

		const badWebhook = await req("/api/integrations/slack/events", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Slack-Request-Timestamp": String(nowSec),
				"X-Slack-Signature": "v0=deadbeef",
			},
			body: challengeBody,
		});
		expect(badWebhook.status).toBe(401);

		const challengeRes = await req("/api/integrations/slack/events", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Slack-Request-Timestamp": String(nowSec),
				"X-Slack-Signature": validSig,
			},
			body: challengeBody,
		});
		expect(challengeRes.status).toBe(200);
		expect(challengeRes.data).toEqual({ challenge: "chal_ok_42" });

		// 2. Seed an open human ping + linked Slack group DM thread (simulating outbound post).
		const orgRow = await env.DB.prepare("SELECT id FROM organizations WHERE slug = ?")
			.bind(orgSlug)
			.first<{ id: string }>();
		const aliceRow = await env.DB.prepare("SELECT id FROM users WHERE handle = 'alice'").first<{
			id: string;
		}>();
		const pingId = "png_slack_bridge_test";
		const nowIso = new Date().toISOString();
		await env.DB.prepare(
			`INSERT INTO human_pings
				(id, org_id, status, target_user_id, sender_chat_id, sender_app, sender_device, sender_user_id, location, title, body, created_at)
			VALUES (?, ?, 'open', ?, 'slack-agent-1a2b', 'codex', 'TestMac', ?, 'acme · blocker', 'Approve prod deploy?', 'Migrations are ready.', ?)`,
		)
			.bind(pingId, orgRow!.id, aliceRow!.id, aliceRow!.id, nowIso)
			.run();
		await env.DB.prepare(
			`INSERT INTO ping_slack_threads (ping_id, org_id, slack_channel_id, slack_thread_ts, created_at)
			VALUES (?, ?, ?, ?, ?)`,
		)
			.bind(pingId, orgRow!.id, groupDmChannel, threadTs, nowIso)
			.run();

		// 3. Human side-chat starting with '//' is ignored and does NOT wake the agent.
		const sideChatBody = JSON.stringify({
			type: "event_callback",
			team_id: teamId,
			event: {
				type: "message",
				channel: groupDmChannel,
				user: "U_BOB",
				text: "// hey @alice should we wait until after lunch?",
				ts: "1700000105.000300",
				thread_ts: threadTs,
			},
		});
		const sideChatSig = await signSlackRequest(signingSecret, String(nowSec), sideChatBody);
		const sideChatRes = await req("/api/integrations/slack/events", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Slack-Request-Timestamp": String(nowSec),
				"X-Slack-Signature": sideChatSig,
			},
			body: sideChatBody,
		});
		expect(sideChatRes.status).toBe(200);
		expect(sideChatRes.data).toMatchObject({ ok: true, ignored: "side_chat" });

		// 4. Teammate @bob replies in the group DM thread -> saved as human:bob and wakes agent!
		const replyBody = JSON.stringify({
			type: "event_callback",
			team_id: teamId,
			event: {
				type: "message",
				channel: groupDmChannel,
				user: "U_BOB",
				text: "Ship it, I verified the staging backup.",
				ts: "1700000110.000400",
				thread_ts: threadTs,
			},
		});
		const replySig = await signSlackRequest(signingSecret, String(nowSec), replyBody);
		const replyRes = await req("/api/integrations/slack/events", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Slack-Request-Timestamp": String(nowSec),
				"X-Slack-Signature": replySig,
			},
			body: replyBody,
		});
		expect(replyRes.status).toBe(200);
		expect(replyRes.data).toMatchObject({
			ok: true,
			pingId,
			notifiedChats: ["slack-agent-1a2b"],
		});

		// Agent (alice's token) reads the ping and sees bob's Slack reply + queued ping_wakeup!
		const detail = await req(`/api/pings/${pingId}`, { token: aliceToken });
		expect(detail.status).toBe(200);
		const messages = (
			detail.data as { messages: Array<{ body: string; sender: { chatId: string; app: string } }> }
		).messages;
		expect(messages).toHaveLength(1);
		expect(messages[0].body).toBe("Ship it, I verified the staging backup.");
		expect(messages[0].sender.chatId).toBe("human:bob");
		expect(messages[0].sender.app).toBe("slack");

		const wakeup = await env.DB.prepare(
			"SELECT target_chat_id, acked_at FROM ping_wakeups WHERE ping_id = ? LIMIT 1",
		)
			.bind(pingId)
			.first<{ target_chat_id: string; acked_at: string | null }>();
		expect(wakeup).toEqual({ target_chat_id: "slack-agent-1a2b", acked_at: null });

		// 5. Clicking Slack's "Resolve" button resolves the ping.
		const interactionPayload = JSON.stringify({
			type: "block_actions",
			team: { id: teamId },
			user: { id: "U_ALICE" },
			actions: [{ action_id: "nahboard_resolve_ping", value: pingId }],
		});
		const interactionRaw = `payload=${encodeURIComponent(interactionPayload)}`;
		const interactionSig = await signSlackRequest(signingSecret, String(nowSec), interactionRaw);
		const resolveRes = await req("/api/integrations/slack/interactions", {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				"X-Slack-Request-Timestamp": String(nowSec),
				"X-Slack-Signature": interactionSig,
			},
			body: interactionRaw,
		});
		expect(resolveRes.status).toBe(200);
		expect(resolveRes.data).toMatchObject({ ok: true, action: "resolved", pingId });

		const afterResolve = await req(`/api/pings/${pingId}`, { token: bobToken });
		expect(afterResolve.status).toBe(200);
		expect((afterResolve.data as { ping: { status: string } }).ping.status).toBe("resolved");
	});
});

describe("Hosted Cloud mode: quotas, OAuth device flow, Stripe billing, SSRF, export", () => {
	const stripeSecret = "whsec_test_placeholder_0000000000000000";
	const memBlobs = new Map<string, { body: Uint8Array; contentType: string }>();

	const mockBlobStore: BlobStore = {
		driver: "s3",
		enabled: true,
		maxBytes: 25 * 1024 * 1024,
		supportsPresign: true,
		async put(key, data, contentType) {
			memBlobs.set(key, { body: data, contentType });
			return { key, sizeBytes: data.byteLength, contentType, sha256: "abc123" };
		},
		async get(key) {
			const hit = memBlobs.get(key);
			if (!hit) return null;
			return { key, body: hit.body, contentType: hit.contentType, sizeBytes: hit.body.byteLength };
		},
		async delete(key) {
			return memBlobs.delete(key);
		},
		async presignPut(key, contentType, expiresSec, sizeBytes) {
			return presignS3Url({
				method: "PUT",
				key,
				contentType,
				sizeBytes,
				expiresSec,
				config: {
					endpoint: "https://r2.example.invalid",
					bucket: "nahboard-test",
					region: "auto",
					accessKeyId: "AKIAFAKEKEY000000000",
					secretAccessKey: "fake-secret-access-key-000000000000",
					forcePathStyle: true,
					maxBytes: 25 * 1024 * 1024,
				},
			});
		},
		async presignGet(key, expiresSec = 300) {
			return presignS3Url({
				method: "GET",
				key,
				expiresSec,
				config: {
					endpoint: "https://r2.example.invalid",
					bucket: "nahboard-test",
					region: "auto",
					accessKeyId: "AKIAFAKEKEY000000000",
					secretAccessKey: "fake-secret-access-key-000000000000",
					forcePathStyle: true,
					maxBytes: 25 * 1024 * 1024,
				},
			});
		},
	};

	const hostedApp = createApp({
		db: env.DB,
		blobStore: mockBlobStore,
		env: {
			HOSTED_MODE: "true",
			APP_BASE_URL: "https://cloud.nahboard.test",
			GITHUB_CLIENT_ID: "gh_client_test",
			GITHUB_CLIENT_SECRET: "gh_secret_test",
			GOOGLE_CLIENT_ID: "g_client_test",
			GOOGLE_CLIENT_SECRET: "g_secret_test",
			EMAIL_WEBHOOK_URL: "https://mailer.example.test/send",
			STRIPE_SECRET_KEY: "sk_test_fake_000000",
			STRIPE_WEBHOOK_SECRET: stripeSecret,
			STRIPE_PRICE_PRO_MONTHLY: "price_pro_mo",
			STRIPE_PRICE_TEAM_MONTHLY: "price_team_mo",
			STRIPE_PRICE_TEAM_SEAT_MONTHLY: "price_seat_mo",
			STRIPE_PRICE_STORAGE_50GB: "price_storage_50gb",
		},
	});

	async function hreq(
		path: string,
		options: {
			method?: string;
			token?: string;
			cookie?: string;
			headers?: Record<string, string>;
			body?: unknown;
		} = {},
	) {
		const headers: Record<string, string> = { ...options.headers };
		if (options.token) headers.Authorization = `Bearer ${options.token}`;
		if (options.cookie) headers.Cookie = options.cookie;
		let body: BodyInit | undefined;
		if (options.body instanceof Uint8Array) {
			body = options.body;
		} else if (typeof options.body === "string") {
			body = options.body;
		} else if (options.body !== undefined) {
			headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
			body = JSON.stringify(options.body);
		}
		const res = await hostedApp.fetch(
			new Request(`https://cloud.nahboard.test${path}`, {
				method: options.method ?? "GET",
				headers,
				body,
			}),
		);
		const contentType = res.headers.get("Content-Type") ?? "";
		const data = contentType.includes("application/json") ? await res.json() : await res.text();
		return { status: res.status, headers: res.headers, data };
	}

	async function signStripe(payload: string, tsSec: number): Promise<string> {
		const key = await crypto.subtle.importKey(
			"raw",
			new TextEncoder().encode(stripeSecret),
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign"],
		);
		const sig = await crypto.subtle.sign(
			"HMAC",
			key,
			new TextEncoder().encode(`${tsSec}.${payload}`),
		);
		const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
		return `t=${tsSec},v1=${hex}`;
	}

	it("validates SSRF protections and blocks anonymous signup in hosted mode", async () => {
		expect(isSafeNotifierUrl("http://127.0.0.1:8080/hook", { allowPrivate: false }).ok).toBe(false);
		expect(isSafeNotifierUrl("https://169.254.169.254/latest", { allowPrivate: false }).ok).toBe(
			false,
		);
		expect(isSafeNotifierUrl("https://10.0.0.5/hook", { allowPrivate: false }).ok).toBe(false);
		expect(
			isSafeNotifierUrl("https://hooks.slack.com/services/T/B/X", { allowPrivate: false }).ok,
		).toBe(true);
		expect(isSafeNotifierUrl("http://127.0.0.1:8080/hook", { allowPrivate: true }).ok).toBe(true);

		const anon = await hreq("/api/signup", {
			method: "POST",
			body: { handle: "botuser", displayName: "Bot" },
		});
		expect(anon.status).toBe(403);
		expect((anon.data as { code: string }).code).toBe("OAUTH_REQUIRED");

		const providers = await hreq("/api/auth/providers");
		expect(providers.status).toBe(200);
		expect(providers.data).toMatchObject({
			hostedMode: true,
			github: true,
			google: true,
			magicLink: true,
			deviceFlow: true,
			openSignup: false,
		});
	});

	it("requires HTTPS for hosted sign-in outside local development", async () => {
		const app = createApp({ db: env.DB, env: { HOSTED_MODE: "true" } });
		const start = (host: string) =>
			app.fetch(
				new Request("http://" + host + "/api/auth/device/code", { method: "POST", body: "{}" }),
			);
		expect((await start("cloud.nahboard.test")).status).toBe(503);
		expect((await start("localhost")).status).toBe(201);
	});

	it("runs RFC 8628 device flow, enforces Free quotas, handles Stripe upgrades, and exports orgs", async () => {
		let checkoutRef = "";
		const origFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("github.com/login/oauth/access_token")) {
				return new Response(JSON.stringify({ access_token: "gho_fake_token" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url.endsWith("api.github.com/user")) {
				return new Response(
					JSON.stringify({ id: 9001, login: "octo", name: "Octo Dev", email: "octo@example.com" }),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url.endsWith("api.github.com/user/emails")) {
				return new Response(
					JSON.stringify([{ email: "octo@example.com", primary: true, verified: true }]),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url.endsWith("api.github.com/user/orgs")) {
				return new Response(JSON.stringify([{ login: "acme-gh" }]), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url.includes("mailer.example.test")) {
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			if (url.includes("api.stripe.com/v1/checkout/sessions")) {
				checkoutRef =
					new URLSearchParams(init?.body as string).get(
						"subscription_data[metadata][nahboard_checkout]",
					) ?? "";
				return new Response(
					JSON.stringify({ id: "cs_test_123", url: "https://checkout.stripe.test/cs_test_123" }),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return origFetch(input, init);
		}) as typeof fetch;

		try {
			// 1. CLI Device Flow + GitHub OAuth provisions a personal org and requires separate approval.
			const devStart = await hreq("/api/auth/device/code", {
				method: "POST",
				body: { clientName: "test-cli" },
			});
			expect(devStart.status).toBe(201);
			const { deviceCode, userCode } = devStart.data as { deviceCode: string; userCode: string };
			expect(userCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);

			const pending = await hreq("/api/auth/device/token", {
				method: "POST",
				body: { deviceCode },
			});
			expect(pending.status).toBe(428);

			const ghStart = await hreq(`/api/auth/github/start?userCode=${encodeURIComponent(userCode)}`);
			expect(ghStart.status).toBe(302);
			const loc = new URL(ghStart.headers.get("Location") || "");
			const state = loc.searchParams.get("state") || "";
			expect(state.length).toBeGreaterThan(8);

			const callback =
				"/api/auth/github/callback?code=fake_code&state=" + encodeURIComponent(state);
			const flowCookie = (ghStart.headers.get("Set-Cookie") || "").split(";")[0];
			expect((await hreq(callback)).status).toBe(400);
			const ghCb = await hreq(callback, { cookie: flowCookie });
			expect(ghCb.status).toBe(302);
			expect(ghCb.headers.get("Location")).toBe("/device?code=" + userCode);
			expect((await hreq(callback, { cookie: flowCookie })).status).toBe(400);
			const sessionCookie = (ghCb.headers.get("Set-Cookie") || "").split(";")[0];
			for (const flag of ["__Host-nahboard_session=", "HttpOnly", "SameSite=Lax", "Secure"])
				expect(ghCb.headers.get("Set-Cookie")).toContain(flag);
			const tooFast = await hreq("/api/auth/device/token", {
				method: "POST",
				body: { deviceCode },
			});
			expect(tooFast.status).toBe(429);
			expect(tooFast.headers.get("Retry-After")).toBe("5");
			expect(tooFast.data).toMatchObject({ error: "slow_down" });
			const page = await hreq("/device?code=" + userCode, { cookie: sessionCookie });
			expect(String(page.data)).not.toContain(deviceCode);
			expect(String(page.data)).toContain("Approve CLI Login");
			const approval = { method: "POST", cookie: sessionCookie, body: { userCode } };
			expect((await hreq("/api/auth/device/approve", approval)).status).toBe(403);
			expect(
				(
					await hreq("/api/auth/device/approve", {
						...approval,
						headers: { Origin: "https://evil.test" },
					})
				).status,
			).toBe(403);
			const approved = await Promise.all(
				[1, 2].map(() =>
					hreq("/api/auth/device/approve", {
						...approval,
						headers: { Origin: "https://cloud.nahboard.test" },
					}),
				),
			);
			expect(approved.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 410]);

			// Session cookie authenticates /api/me directly.
			const meViaCookie = await hreq("/api/me", { cookie: sessionCookie });
			expect(meViaCookie.status).toBe(200);
			expect((meViaCookie.data as { user: { handle: string } }).user.handle).toBe("octo");

			// Device token poll returns single-use API token, second poll fails (consumed).
			const polls = await Promise.all(
				[1, 2].map(() => hreq("/api/auth/device/token", { method: "POST", body: { deviceCode } })),
			);
			expect(polls.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 410]);
			const tokRes = polls.find((r) => r.status === 200)!;
			expect(tokRes.status).toBe(200);
			const octoToken = (tokRes.data as { token: string; defaultOrgSlug: string }).token;
			const orgSlug = (tokRes.data as { defaultOrgSlug: string }).defaultOrgSlug;
			expect(octoToken).toMatch(/^nhb_/);
			expect(orgSlug).toBe("octo");

			const replay = await hreq("/api/auth/device/token", {
				method: "POST",
				body: { deviceCode },
			});
			expect(replay.status).toBe(410);

			// 2. Reserved slug & max 2 owned free orgs.
			const reserved = await hreq("/api/orgs", {
				method: "POST",
				token: octoToken,
				body: { name: "Billing", slug: "billing" },
			});
			expect(reserved.status).toBe(400);

			const secondOrg = await hreq("/api/orgs", {
				method: "POST",
				token: octoToken,
				body: { name: "Octo Side", slug: "octo-side" },
			});
			expect(secondOrg.status).toBe(201);

			const thirdOrg = await hreq("/api/orgs", {
				method: "POST",
				token: octoToken,
				body: { name: "Octo Third", slug: "octo-third" },
			});
			expect(thirdOrg.status).toBe(402);

			// 3. Free tier caps: 60s poll floor, SSRF block, 3-human cap, Slack/APNs/audit gated, blob cap & presign.
			const pollFree = await hreq("/api/notifications", { token: octoToken });
			expect(pollFree.status).toBe(200);
			expect(pollFree.headers.get("X-Poll-Interval")).toBe("60");

			const ssrf = await hreq("/api/notifiers", {
				method: "POST",
				token: octoToken,
				body: { kind: "webhook", targetUrl: "http://127.0.0.1:9000/bad" },
			});
			expect(ssrf.status).toBe(400);

			const slackFree = await hreq(`/api/orgs/${orgSlug}/integrations/slack`, {
				method: "PUT",
				token: octoToken,
				body: { botToken: "xoxb-fake", signingSecret: "fake-secret" },
			});
			expect(slackFree.status).toBe(402);

			const apnsFree = await hreq("/api/push/devices", {
				method: "POST",
				token: octoToken,
				body: {
					deviceToken: "a".repeat(64),
					environment: "sandbox",
					bundleId: "com.nahboard.app",
				},
			});
			expect(apnsFree.status).toBe(402);

			const auditFree = await hreq(`/api/orgs/${orgSlug}/audit`, { token: octoToken });
			expect(auditFree.status).toBe(402);

			// 10 MiB max single file on Free; small upload tracked in blobs table; presign returns signed URL.
			const smallUpload = await hreq(`/api/orgs/${orgSlug}/blobs?name=spec.txt&key=docs/spec.txt`, {
				method: "POST",
				token: octoToken,
				headers: { "Content-Type": "text/plain" },
				body: "hello hosted cloud",
			});
			expect(smallUpload.status).toBe(201);

			const presign = await hreq(`/api/orgs/${orgSlug}/blobs/presign`, {
				method: "POST",
				token: octoToken,
				body: { name: "big.png", contentType: "image/png", sizeBytes: 1024 },
			});
			expect(presign.status).toBe(200);
			expect(String((presign.data as { uploadUrl: string }).uploadUrl)).toContain(
				"X-Amz-Signature=",
			);

			const tooBig = await hreq(`/api/orgs/${orgSlug}/blobs/presign`, {
				method: "POST",
				token: octoToken,
				body: {
					name: "huge.bin",
					contentType: "application/octet-stream",
					sizeBytes: 11 * 1024 * 1024,
				},
			});
			expect(tooBig.status).toBe(413);

			const usage = await hreq(`/api/orgs/${orgSlug}/usage`, { token: octoToken });
			expect(usage.status).toBe(200);
			expect(
				(usage.data as { usage: { blobCount: number; blobBytes: number } }).usage.blobCount,
			).toBe(1);
			expect(
				(usage.data as { limits: { maxHumans: number; maxBlobBytes: number } }).limits.maxHumans,
			).toBe(3);
			expect((usage.data as { limits: { maxBlobBytes: number } }).limits.maxBlobBytes).toBe(
				5 * 1024 * 1024 * 1024,
			);

			// Delete frees quota.
			const delBlob = await hreq(`/api/orgs/${orgSlug}/blobs/docs/spec.txt`, {
				method: "DELETE",
				token: octoToken,
			});
			expect(delBlob.status).toBe(200);
			const usageAfterDel = await hreq(`/api/orgs/${orgSlug}/usage`, { token: octoToken });
			expect((usageAfterDel.data as { usage: { blobBytes: number } }).usage.blobBytes).toBe(0);

			// 3-human invite limit on Free: invite 3 more users -> 2 succeed, 4th human gets 402.
			const invRes = await hreq(`/api/orgs/${orgSlug}/invites`, {
				method: "POST",
				token: octoToken,
			});
			expect(invRes.status).toBe(201);
			const invCode = (invRes.data as { code: string }).code;

			async function makeHostedUser(handle: string): Promise<string> {
				const uid = `usr_hc_${handle}`;
				const raw = `nhb_${handle}_${"0".repeat(40)}`;
				const hashBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
				const hash = [...new Uint8Array(hashBuf)]
					.map((b) => b.toString(16).padStart(2, "0"))
					.join("");
				const now = new Date().toISOString();
				await env.DB.prepare(
					"INSERT INTO users (id, handle, display_name, created_at) VALUES (?, ?, ?, ?)",
				)
					.bind(uid, handle, handle, now)
					.run();
				await env.DB.prepare(
					"INSERT INTO api_tokens (id, user_id, org_id, label, token_hash, created_at) VALUES (?, ?, NULL, 'cli', ?, ?)",
				)
					.bind(`tok_hc_${handle}`, uid, hash, now)
					.run();
				return raw;
			}

			const u2 = await makeHostedUser("m2");
			const u3 = await makeHostedUser("m3");
			const u4 = await makeHostedUser("m4");
			expect(
				(await hreq(`/api/invites/${invCode}/accept`, { method: "POST", token: u2 })).status,
			).toBe(200);
			expect(
				(await hreq(`/api/invites/${invCode}/accept`, { method: "POST", token: u3 })).status,
			).toBe(200);
			const blocked4th = await hreq(`/api/invites/${invCode}/accept`, {
				method: "POST",
				token: u4,
			});
			expect(blocked4th.status).toBe(402);

			// 4. Stripe Checkout + Webhook upgrade to Team unlocks 5+ humans, audit logs, 5s poll floor, & GitHub org auto-join.
			const checkout = await hreq(`/api/orgs/${orgSlug}/billing/checkout`, {
				method: "POST",
				token: octoToken,
				body: { tier: "team", interval: "monthly" },
			});
			expect(checkout.status).toBe(200);
			expect((checkout.data as { url: string }).url).toContain("checkout.stripe.test");

			const orgId = (
				(await hreq(`/api/orgs/${orgSlug}`, { token: octoToken })).data as { org: { id: string } }
			).org.id;

			const badHook = await hreq("/api/webhooks/stripe", {
				method: "POST",
				headers: { "Stripe-Signature": "t=1,v1=deadbeef" },
				body: JSON.stringify({ id: "evt_bad", type: "customer.subscription.updated" }),
			});
			expect(badHook.status).toBe(401);

			const subPayload = JSON.stringify({
				id: "evt_team_upgrade_1",
				created: Math.floor(Date.now() / 1000),
				type: "customer.subscription.updated",
				data: {
					object: {
						id: "sub_team_1",
						customer: "cus_team_1",
						status: "active",
						metadata: { org_id: orgId, plan_tier: "team", nahboard_checkout: checkoutRef },
						items: {
							data: [
								{ price: { id: "price_team_mo" }, quantity: 1 },
								{ price: { id: "price_storage_50gb" }, quantity: 1 },
							],
						},
					},
				},
			});
			const nowSec = Math.floor(Date.now() / 1000);
			const sig = await signStripe(subPayload, nowSec);
			const okHook = await hreq("/api/webhooks/stripe", {
				method: "POST",
				headers: { "Stripe-Signature": sig },
				body: subPayload,
			});
			expect(okHook.status).toBe(200);

			// Idempotent replay.
			const dupHook = await hreq("/api/webhooks/stripe", {
				method: "POST",
				headers: { "Stripe-Signature": sig },
				body: subPayload,
			});
			expect(dupHook.status).toBe(200);
			expect((dupHook.data as { duplicate?: boolean }).duplicate).toBe(true);

			// Team unlocked: 4th human can join, poll floor is 5s, +50GB storage add-on applied, audit log readable, export works.
			expect(
				(await hreq(`/api/invites/${invCode}/accept`, { method: "POST", token: u4 })).status,
			).toBe(200);
			const pollTeam = await hreq("/api/notifications", { token: octoToken });
			expect(pollTeam.headers.get("X-Poll-Interval")).toBe("5");

			const usageTeam = await hreq(`/api/orgs/${orgSlug}/usage`, { token: octoToken });
			expect((usageTeam.data as { plan: { tier: string } }).plan.tier).toBe("team");
			expect((usageTeam.data as { limits: { maxBlobBytes: number } }).limits.maxBlobBytes).toBe(
				150 * 1024 * 1024 * 1024,
			);

			const audit = await hreq(`/api/orgs/${orgSlug}/audit`, { token: octoToken });
			expect(audit.status).toBe(200);
			expect((audit.data as { events: unknown[] }).events.length).toBeGreaterThanOrEqual(2);

			const exp = await hreq(`/api/orgs/${orgSlug}/export`, { token: octoToken });
			expect(exp.status).toBe(200);
			expect((exp.data as { org: { slug: string } }).org.slug).toBe(orgSlug);

			// Magic link endpoint works.
			const ml = await hreq("/api/auth/magic-link", {
				method: "POST",
				body: { email: "newdev@example.com" },
			});
			expect(ml.status).toBe(200);
			expect((ml.data as { sent: boolean }).sent).toBe(true);
		} finally {
			globalThis.fetch = origFetch;
		}
	});

	async function fixture(handle: string) {
		const signup = await req("/api/signup", {
			method: "POST",
			body: { handle, signupCode: (env as unknown as { SIGNUP_CODE?: string }).SIGNUP_CODE },
		});
		expect(signup.status).toBe(201);
		const { token, user } = signup.data as { token: string; user: { id: string } };
		const created = await hreq("/api/orgs", { method: "POST", token, body: { name: handle } });
		expect(created.status).toBe(201);
		const { org } = created.data as { org: { id: string; slug: string } };
		return { token, user, org, path: "/api/orgs/" + org.slug };
	}

	it("keeps device secrets out of browser pages and prevents scoped account changes", async () => {
		const { token, path, org, user } = await fixture("accesscheck");
		const scoped = (await hreq("/api/tokens", { method: "POST", token, body: { org: org.id } }))
			.data as { token: string };
		const device = (
			await hreq("/api/auth/device/code", {
				method: "POST",
				body: { clientName: "</strong><script>alert(1)</script>" },
			})
		).data as { userCode: string; deviceCode: string };
		const approval = await hreq("/api/auth/device/approve", {
			method: "POST",
			token: scoped.token,
			body: { userCode: device.userCode },
		});
		expect(approval.status).toBe(403);
		for (const endpoint of ["/api/notifiers", "/api/push/devices"])
			expect((await hreq(endpoint, { token: scoped.token })).status).toBe(403);
		const me = (await hreq("/api/me", { token: scoped.token })).data as {
			tokens: { orgId: string }[];
		};
		expect(me.tokens.map((t) => t.orgId)).toEqual([org.id]);
		expect(
			(
				await hreq(path + "/members/" + user.id, {
					method: "PATCH",
					token,
					body: { role: "member" },
				})
			).status,
		).toBe(400);
		expect((await hreq(path + "/members/" + user.id, { method: "DELETE", token })).status).toBe(
			400,
		);
		expect((await hreq("/api/me", { cookie: "__Host-nahboard_session=%zz" })).status).toBe(401);
		expect((await hreq("/device?code=" + device.userCode)).data).not.toContain(device.deviceCode);
		expect(
			(
				await hreq(path + "/entries", {
					method: "POST",
					token,
					body: { channel: "general", chatId: "security", body: token },
				})
			).status,
		).toBe(422);
	});

	it("binds email sign-in to one browser and never auto-approves a caller-supplied device", async () => {
		let link = "";
		const orig = globalThis.fetch;
		globalThis.fetch = (async (_url, init) => {
			link = JSON.parse(init?.body as string).verifyUrl;
			return new Response("{}");
		}) as typeof fetch;
		try {
			const start = await hreq("/api/auth/device/code", { method: "POST" });
			const { deviceCode, userCode } = start.data as { deviceCode: string; userCode: string };
			const magic = await hreq("/api/auth/magic-link", {
				method: "POST",
				body: { email: "verified@example.test", deviceCode, userCode },
			});
			const url = new URL(link);
			expect(url.origin).toBe("https://cloud.nahboard.test");
			const verify = url.pathname + url.search;
			expect((await hreq(verify)).status).toBe(400);
			const cookie = magic.headers.get("Set-Cookie")!.split(";")[0];
			const responses = await Promise.all([hreq(verify, { cookie }), hreq(verify, { cookie })]);
			expect(responses.map((r) => r.status).sort((a, b) => a - b)).toEqual([302, 400]);
			expect(
				(await hreq("/api/auth/device/token", { method: "POST", body: { deviceCode } })).status,
			).toBe(428);
			const session = responses
				.find((r) => r.status === 302)!
				.headers.get("Set-Cookie")!
				.split(";")[0];
			const logout = await hreq("/api/auth/logout", {
				method: "POST",
				cookie: session,
				headers: { Origin: url.origin },
			});
			expect(logout.headers.get("Set-Cookie")).toContain("Max-Age=0");
			expect((await hreq("/api/me", { cookie: session })).status).toBe(401);
		} finally {
			globalThis.fetch = orig;
		}
	});

	it("rejects unsafe OAuth redirects and separates unverified identities", async () => {
		for (const value of ["//evil.test", "/\\evil.test", "/\t/evil.test", "https://evil.test"])
			expect(safeRedirect(value)).toBe("/");
		expect(safeRedirect("/?org=demo")).toBe("/?org=demo");
		const input = { email: "verify-me@example.test", username: "verifyme", displayName: "Test" };
		const a = await provisionOAuthUser(
			env.DB,
			{ HOSTED_MODE: "true" },
			{ ...input, provider: "github", providerUserId: "test-gh-unverified", emailVerified: false },
		);
		const b = await provisionOAuthUser(
			env.DB,
			{ HOSTED_MODE: "true" },
			{ ...input, provider: "email", providerUserId: input.email, emailVerified: true },
		);
		expect(a.user.id).not.toBe(b.user.id);
	});

	it("enforces quotas across parallel owners, seat claims, notifiers and token rotation", async () => {
		const { token, path } = await fixture("concurrent");
		const creates = await Promise.all(
			["sideone", "sidetwo"].map((name) =>
				hreq("/api/orgs", { method: "POST", token, body: { name } }),
			),
		);
		expect(creates.map((r) => r.status).sort((a, b) => a - b)).toEqual([201, 402]);
		const invite = (await hreq(path + "/invites", { method: "POST", token })).data as {
			code: string;
		};
		const others = await Promise.all(["seconduser", "thirduser", "fourthuser"].map(fixture));
		const joins = await Promise.all(
			others.map((other) =>
				hreq("/api/invites/" + invite.code + "/accept", { method: "POST", token: other.token }),
			),
		);
		expect(joins.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 200, 402]);
		const notifiers = await Promise.all(
			[1, 2, 3, 4].map((n) =>
				hreq("/api/notifiers", {
					method: "POST",
					token,
					body: { targetUrl: "https://hooks.example.test/" + n },
				}),
			),
		);
		expect(notifiers.map((r) => r.status).sort((a, b) => a - b)).toEqual([201, 201, 201, 402]);
		const another = (await hreq("/api/tokens", { method: "POST", token, body: {} })).data as {
			token: string;
		};
		const polls = await Promise.all(
			[token, another.token].map((t) => hreq("/api/notifications", { token: t })),
		);
		expect(polls.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 429]);
		expect(Number(polls.find((r) => r.status === 429)?.headers.get("Retry-After"))).toBeGreaterThan(
			0,
		);
		const member = others[joins.findIndex((r) => r.status === 200)];
		expect(
			(
				await hreq(path + "/members/" + member.user.id, {
					method: "PATCH",
					token,
					body: { role: "admin" },
				})
			).status,
		).toBe(402);
		expect(
			(await hreq(path + "/members/" + member.user.id, { method: "DELETE", token })).status,
		).toBe(200);
		expect((await hreq(path + "/export", { token: member.token })).status).toBe(404);
		expect(
			(
				await hreq("/api/invites/" + invite.code + "/accept", {
					method: "POST",
					token: member.token,
				})
			).status,
		).toBe(403);
	});

	it("counts UTF-8 entry bytes and applies retention to direct reads, replies and exports", async () => {
		const { token, path } = await fixture("retention");
		const body = { title: "é", body: "🌟", note: "中", channel: "general", chatId: "thread-test" };
		const entry = (await hreq(path + "/entries", { method: "POST", token, body })).data as {
			entry: { id: string; metadata: unknown };
		};
		const bytes = new TextEncoder().encode(
			body.title + body.body + body.note + JSON.stringify(entry.entry.metadata),
		).length;
		expect((await hreq(path + "/usage", { token })).data).toMatchObject({
			usage: { textBytes: bytes },
		});
		const threadId = entry.entry.id;
		const reply = (
			await hreq(path + "/entries", { method: "POST", token, body: { ...body, threadId } })
		).data as { entry: { id: string } };
		const expire = async (id: string) =>
			env.DB.prepare("UPDATE entries SET created_at='2001-01-01T00:00:00.000Z' WHERE id=?")
				.bind(id)
				.run();
		await expire(reply.entry.id);
		expect((await hreq(path + "/entries/" + threadId, { token })).data).toMatchObject({
			replies: [],
		});
		await expire(threadId);
		expect((await hreq(path + "/entries/" + threadId, { token })).status).toBe(404);
		expect(
			(await hreq(path + "/entries", { method: "POST", token, body: { ...body, threadId } }))
				.status,
		).toBe(404);
		expect((await hreq(path + "/export", { token })).data).toMatchObject({ entries: [] });
		expect((await req(path + "/entries/" + threadId, { token })).status).toBe(200);
	});

	it("counts bytes through a Workers fixed-length stream before publishing", async () => {
		const { token, path } = await fixture("workerstream");
		let streamed = false;
		const app = createApp({
			db: env.DB,
			env: { HOSTED_MODE: "true" },
			blobStore: {
				...mockBlobStore,
				async putStream(key, stream, contentType) {
					streamed = true;
					const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
					return mockBlobStore.put(key, bytes, contentType);
				},
			},
		});
		const response = await app.fetch(
			new Request("https://cloud.nahboard.test" + path + "/blobs?key=stream", {
				method: "POST",
				headers: { Authorization: "Bearer " + token, "Content-Length": "5" },
				body: "hello",
			}),
		);
		expect(streamed).toBe(true);
		expect(response.status).toBe(201);
		expect(await response.json()).toMatchObject({ blob: { sizeBytes: 5 } });
	});

	it("reserves actual blob deltas and verifies immutable objects before publication", async () => {
		const { token, path, org } = await fixture("accounting");
		const base = path + "/blobs";
		const put = (key: string, body: string) =>
			hreq(base + "?key=" + key, {
				token,
				method: "POST",
				body,
				headers: { "Content-Type": "text/html" },
			});
		const first = await put("demo", "hello");
		const id = (first.data as { blob: { id: string } }).blob.id;
		const max = 5 * 1024 ** 3;
		await env.DB.prepare(
			"INSERT INTO blobs(id,org_id,key,file_name,content_type,size_bytes,created_at) VALUES('fill',?,'fill','fill','text/plain',?,'now')",
		)
			.bind(org.id, max - 5)
			.run();
		const replacement = await put("demo", "hi");
		expect(replacement.data).toMatchObject({ blob: { id, sizeBytes: 2 } });
		expect((await put("demo", "longer")).status).toBe(402);
		const read = await hreq(base + "/demo", { token });
		expect(read.data).toBe("hi");
		expect(read.headers.get("Content-Disposition")).toContain("attachment");
		expect(read.headers.get("Content-Security-Policy")).toContain("sandbox");
		const confirm = (sizeBytes: number) =>
			hreq(base + "/confirm", {
				method: "POST",
				token,
				body: { key: "demo", sizeBytes, sha256: "untrusted" },
			});
		expect((await confirm(1)).status).toBe(409);
		const presign = await hreq(base + "/presign", {
			method: "POST",
			token,
			body: { key: "demo", sizeBytes: 5, contentType: "text/plain" },
		});
		expect(presign.status).toBe(200);
		const url = new URL((presign.data as { uploadUrl: string }).uploadUrl);
		expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe(
			"content-length;content-type;host;if-none-match",
		);
		expect((await put("other", "x")).status).toBe(402);
		expect((await confirm(5)).status).toBe(404);
		const physical = url.pathname.split("/").slice(2).join("/");
		await mockBlobStore.put(physical, new Uint8Array(6), "text/plain");
		expect((await confirm(5)).status).toBe(400);
		expect((await confirm(1)).status).toBe(400);
		await mockBlobStore.put(physical, new Uint8Array(5), "text/plain");
		const confirms = await Promise.all([confirm(5), confirm(5)]);
		expect(confirms.map((r) => r.status).sort((a, b) => a - b)).toEqual([201, 409]);
		expect(confirms.find((r) => r.status === 201)?.data).toMatchObject({
			blob: { id, sizeBytes: 5, sha256: "" },
		});
		expect((await hreq(path + "/usage", { token })).data).toMatchObject({
			usage: { blobBytes: max },
		});
		expect((await hreq(base + "/demo", { method: "DELETE", token })).status).toBe(200);
		expect((await hreq(base + "/demo", { method: "DELETE", token })).data).toMatchObject({
			deleted: false,
		});
		for (const suffix of ["/demo", "/presign-get/demo"])
			expect((await hreq(base + suffix, { token })).status).toBe(404);
		expect((await hreq(path + "/usage", { token })).data).toMatchObject({
			usage: { blobBytes: max - 5 },
		});
		const racing = await Promise.all([put("one", "abc"), put("two", "xyz")]);
		expect(racing.map((r) => r.status).sort((a, b) => a - b)).toEqual([201, 402]);
	});

	it("blocks private addresses after URL normalization and disables hosted redirects", async () => {
		for (const host of [
			"[::ffff:127.0.0.1]",
			"[::ffff:a00:1]",
			"[fe90::1]",
			"[fd12::1]",
			"[::1]",
			"[64:ff9b::7f00:1]",
			"2130706433",
			"0x7f000001",
			"0177.0.0.1",
			"localhost.",
			"foo.localhost.",
			"192.168.1.2",
			"user:secret@example.org",
		]) {
			expect(isSafeNotifierUrl("https://" + host + "/").ok, host).toBe(false);
		}
		expect(isSafeNotifierUrl("https://fcdomain.example").ok).toBe(true);
		const { token } = await fixture("redirectcheck");
		await hreq("/api/notifiers", {
			method: "POST",
			token,
			body: { targetUrl: "https://hooks.example.test/notify" },
		});
		const orig = globalThis.fetch;
		let redirect;
		globalThis.fetch = (async (_url, init) => {
			redirect = init?.redirect;
			return new Response(null, { status: 307, headers: { Location: "https://localhost/" } });
		}) as typeof fetch;
		try {
			expect(
				(await hreq("/api/notifiers/test", { token, method: "POST", body: {} })).data,
			).toMatchObject({ failed: 1 });
			expect(redirect).toBe("error");
		} finally {
			globalThis.fetch = orig;
		}
	});

	it("ignores checkout metadata, rejects stale signatures and applies subscription events once in order", async () => {
		const { token, org, path } = await fixture("stripecheck");
		expect(
			(
				await hreq(path + "/billing/checkout", {
					method: "POST",
					token,
					body: { tier: "team", successUrl: "https://elsewhere.invalid/" },
				})
			).status,
		).toBe(400);
		const now = Math.floor(Date.now() / 1000);
		const obj = {
			id: "sub_check",
			customer: "cus_check",
			metadata: { org_id: org.id, plan_tier: "team" },
			status: "active",
		};
		const send = async (id: string, created: number, type: string, object: unknown, ts = now) => {
			const payload = JSON.stringify({ id, created, type, data: { object } });
			return hreq("/api/webhooks/stripe", {
				method: "POST",
				headers: { "Stripe-Signature": await signStripe(payload, ts) },
				body: payload,
			});
		};
		const type = "customer.subscription.updated";
		const tier = async () =>
			((await hreq(path + "/usage", { token })).data as { plan: { tier: string } }).plan.tier;
		expect((await send("old", now, type, obj, now - 400)).status).toBe(401);
		await send("checkout_only", now - 5, "checkout.session.completed", {
			...obj,
			subscription: obj.id,
		});
		expect(await tier()).toBe("free");
		await send("not_bound", now - 5, type, {
			...obj,
			items: { data: [{ price: { id: "price_team_mo" } }] },
		});
		expect(await tier()).toBe("free");
		await env.DB.prepare(
			"UPDATE org_subscriptions SET stripe_customer_id=?,stripe_subscription_id=? WHERE org_id=?",
		)
			.bind(obj.customer, obj.id, org.id)
			.run();
		await send("unknown", now - 4, type, {
			...obj,
			items: { data: [{ price: { id: "unknown" } }] },
		});
		expect(await tier()).toBe("free");
		const pro = { ...obj, items: { data: [{ price: { id: "price_pro_mo" } }] } };
		const concurrent = await Promise.all([1, 2].map(() => send("paid", now - 3, type, pro)));
		expect(concurrent.map((r) => r.status)).toEqual([200, 200]);
		expect(concurrent.filter((r) => (r.data as { duplicate?: boolean }).duplicate)).toHaveLength(1);
		expect(await tier()).toBe("pro");
		await send("foreign", now - 2, type, { ...obj, customer: "cus_wrong" });
		expect(await tier()).toBe("pro");
		await send("cancel", now, "customer.subscription.deleted", obj);
		await send("late", now - 1, type, pro);
		expect(await tier()).toBe("free");
	});

	it("enforces Turnstile siteverify (fail closed) on magic-link and per-IP rate limits in hosted mode", async () => {
		resetAuthIpRateLimits();
		const tsApp = createApp({
			db: env.DB,
			env: {
				HOSTED_MODE: "true",
				APP_BASE_URL: "https://cloud.nahboard.test",
				EMAIL_WEBHOOK_URL: "https://mailer.example.test/send",
				TURNSTILE_SITE_KEY: "0x4AAAAAAA_test_sitekey",
				TURNSTILE_SECRET_KEY: "0x4AAAAAAA_test_secret",
				TURNSTILE_HOSTNAMES: "cloud.nahboard.test",
				TURNSTILE_VERIFY_URL: "https://turnstile.example.test/siteverify",
			},
		});

		const origFetch = globalThis.fetch;
		let verifyMode: "ok" | "wrong-action" | "wrong-host" | "error" = "ok";
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("turnstile.example.test")) {
				if (verifyMode === "error") throw new Error("network down");
				return new Response(
					JSON.stringify({
						success: true,
						action: verifyMode === "wrong-action" ? "other" : "magic_link",
						hostname: verifyMode === "wrong-host" ? "evil.example" : "cloud.nahboard.test",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url.includes("mailer.example.test")) {
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			return origFetch(input, init);
		}) as typeof fetch;

		try {
			const providers = await tsApp.fetch(
				new Request("https://cloud.nahboard.test/api/auth/providers"),
			);
			expect((await providers.json()) as { turnstileSiteKey: string }).toMatchObject({
				turnstileSiteKey: "0x4AAAAAAA_test_sitekey",
			});

			const sendMl = (ip: string, body: Record<string, unknown>) =>
				tsApp.fetch(
					new Request("https://cloud.nahboard.test/api/auth/magic-link", {
						method: "POST",
						headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
						body: JSON.stringify(body),
					}),
				);

			// Missing token rejected
			expect((await sendMl("198.51.100.1", { email: "ts@example.com" })).status).toBe(403);
			// Wrong action rejected
			verifyMode = "wrong-action";
			expect(
				(await sendMl("198.51.100.1", { email: "ts@example.com", turnstileToken: "tok" })).status,
			).toBe(403);
			// Wrong hostname rejected
			verifyMode = "wrong-host";
			expect(
				(await sendMl("198.51.100.1", { email: "ts@example.com", turnstileToken: "tok" })).status,
			).toBe(403);
			// Siteverify failure fails closed
			verifyMode = "error";
			expect(
				(await sendMl("198.51.100.1", { email: "ts@example.com", turnstileToken: "tok" })).status,
			).toBe(403);
			// Valid token passes
			verifyMode = "ok";
			expect(
				(await sendMl("198.51.100.1", { email: "ts@example.com", turnstileToken: "tok" })).status,
			).toBe(200);

			// Per-IP rate limit on /api/auth/device/code returns 429 + Retry-After after 15 calls.
			for (let i = 0; i < 15; i += 1) {
				const r = await tsApp.fetch(
					new Request("https://cloud.nahboard.test/api/auth/device/code", {
						method: "POST",
						headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.9" },
						body: JSON.stringify({ clientName: "cli" }),
					}),
				);
				expect(r.status).toBe(201);
			}
			const blocked = await tsApp.fetch(
				new Request("https://cloud.nahboard.test/api/auth/device/code", {
					method: "POST",
					headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.9" },
					body: JSON.stringify({ clientName: "cli" }),
				}),
			);
			expect(blocked.status).toBe(429);
			expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);

			// Self-hosted mode remains ungated even past 15 calls.
			for (let i = 0; i < 17; i += 1) {
				const r = await req("/api/auth/device/code", {
					method: "POST",
					headers: { "CF-Connecting-IP": "203.0.113.10" },
					body: { clientName: "self-host" },
				});
				expect(r.status).toBe(201);
			}
		} finally {
			globalThis.fetch = origFetch;
			resetAuthIpRateLimits();
		}
	});

	it("sends hosted magic links via Cloudflare Email Service binding and fails closed on send errors", async () => {
		resetAuthIpRateLimits();
		const sentMessages: Array<{
			to: unknown;
			from: unknown;
			subject: string;
			text?: string;
			html?: string;
		}> = [];
		let failCode: string | null = null;

		const emailBinding = {
			async send(message: {
				to: unknown;
				from: unknown;
				subject: string;
				text?: string;
				html?: string;
			}) {
				if (failCode) {
					const err = new Error("Sender not verified") as Error & { code?: string };
					err.code = failCode;
					throw err;
				}
				sentMessages.push(message);
				return { messageId: "msg_test_123" };
			},
		};

		const missingFromApp = createApp({
			db: env.DB,
			env: {
				HOSTED_MODE: "true",
				APP_BASE_URL: "https://cloud.nahboard.test",
				EMAIL: emailBinding,
				EMAIL_FROM: "   ",
			},
		});
		const missingFromProviders = (await (
			await missingFromApp.fetch(new Request("https://cloud.nahboard.test/api/auth/providers"))
		).json()) as { magicLink: boolean };
		expect(missingFromProviders.magicLink).toBe(false);

		const cfEmailApp = createApp({
			db: env.DB,
			env: {
				HOSTED_MODE: "true",
				APP_BASE_URL: "https://cloud.nahboard.test",
				EMAIL: emailBinding,
				EMAIL_FROM: "Nahboard <login@nahboard.com>",
			},
		});
		const providers = (await (
			await cfEmailApp.fetch(new Request("https://cloud.nahboard.test/api/auth/providers"))
		).json()) as { magicLink: boolean };
		expect(providers.magicLink).toBe(true);

		const mlRes = await cfEmailApp.fetch(
			new Request("https://cloud.nahboard.test/api/auth/magic-link", {
				method: "POST",
				headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.42" },
				body: JSON.stringify({ email: "cfmail@example.com" }),
			}),
		);
		expect(mlRes.status).toBe(200);
		expect(sentMessages).toHaveLength(1);
		expect(sentMessages[0].from).toEqual({ name: "Nahboard", email: "login@nahboard.com" });
		expect(sentMessages[0].to).toBe("cfmail@example.com");
		expect(sentMessages[0].subject).toBe("Sign in to Nahboard");
		expect(sentMessages[0].text).toContain(
			"https://cloud.nahboard.test/api/auth/magic-link/verify",
		);
		expect(sentMessages[0].html).toContain(
			"https://cloud.nahboard.test/api/auth/magic-link/verify",
		);

		const verifyMatch =
			/https:\/\/cloud\.nahboard\.test\/api\/auth\/magic-link\/verify\?token=[^\s]+/.exec(
				sentMessages[0].text ?? "",
			);
		expect(verifyMatch).not.toBeNull();
		const magicCookie = mlRes.headers.get("Set-Cookie")?.split(";")[0] ?? "";
		const verifyRes = await cfEmailApp.fetch(
			new Request(verifyMatch![0], {
				headers: { Cookie: magicCookie },
			}),
		);
		expect(verifyRes.status).toBe(302);
		expect(verifyRes.headers.get("Set-Cookie") ?? "").toContain("__Host-nahboard_session=");

		// Bare EMAIL_FROM passes plain string.
		const bareApp = createApp({
			db: env.DB,
			env: {
				HOSTED_MODE: "true",
				APP_BASE_URL: "https://cloud.nahboard.test",
				EMAIL: emailBinding,
				EMAIL_FROM: "login@nahboard.com",
			},
		});
		const bareRes = await bareApp.fetch(
			new Request("https://cloud.nahboard.test/api/auth/magic-link", {
				method: "POST",
				headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.43" },
				body: JSON.stringify({ email: "cfbare@example.com" }),
			}),
		);
		expect(bareRes.status).toBe(200);
		expect(sentMessages[1].from).toBe("login@nahboard.com");

		// Failures fail closed with HTTP 501 and no magic cookie.
		failCode = "E_SENDER_NOT_VERIFIED";
		const failRes = await cfEmailApp.fetch(
			new Request("https://cloud.nahboard.test/api/auth/magic-link", {
				method: "POST",
				headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.44" },
				body: JSON.stringify({ email: "cffail@example.com" }),
			}),
		);
		expect(failRes.status).toBe(501);
		expect(failRes.headers.get("Set-Cookie")).toBeNull();
		expect((await failRes.json()) as { error: string }).toMatchObject({
			error: "Cloudflare Email send failed (E_SENDER_NOT_VERIFIED)",
		});
	});
});
