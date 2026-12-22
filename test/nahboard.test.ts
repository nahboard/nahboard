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
import { splitSqlStatements } from "../src/lib/db.ts";
import { formatNotifierRequest } from "../src/lib/notifiers.ts";
import {
	autoMapSlackUsers,
	buildSlackPingBlocks,
	signSlackRequest,
	verifySlackSignature,
} from "../src/lib/slack.ts";
import { sanitizeBlobKey, signS3Request } from "../src/lib/storage.ts";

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
