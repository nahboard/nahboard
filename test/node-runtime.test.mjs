import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { createApp } from "../src/app.ts";
import { createR2BlobStore } from "../src/lib/storage.ts";
import { createNodeSqliteDb, applyMigrationsDir } from "../server/sqlite.mjs";
import { createNodeServer } from "../server/node.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const cliPath = path.join(repoRoot, "cli", "nahboard.mjs");

function runCli(args, { cwd, env } = {}) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [cliPath, ...args], {
			cwd: cwd || repoRoot,
			env: { ...process.env, ...env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => {
			stdout += d.toString();
		});
		child.stderr.on("data", (d) => {
			stderr += d.toString();
		});
		child.on("close", (code) => {
			resolve({ code: code ?? 1, stdout, stderr });
		});
	});
}

describe("Nahboard standalone Node + SQLite server, local blobs, notifiers, and CLI", () => {
	let tmpDir;
	let serverInstance;
	let baseUrl;
	let webhookServer;
	let webhookUrl;
	const receivedWebhooks = [];

	before(async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nahboard-node-test-"));

		// Start local receiver for webhook/Slack/Discord/ntfy + mock Slack Web API verification.
		webhookServer = http.createServer(async (req, res) => {
			const chunks = [];
			for await (const c of req) chunks.push(c);
			const rawBody = Buffer.concat(chunks).toString("utf8");
			receivedWebhooks.push({
				path: req.url,
				headers: req.headers,
				body: rawBody,
			});
			res.writeHead(200, { "Content-Type": "application/json" });
			if (req.url === "/slack/auth.test") {
				res.end(JSON.stringify({ ok: true, team_id: "T_MOCK", user_id: "U_BOT" }));
				return;
			}
			if (req.url === "/slack/conversations.open") {
				res.end(JSON.stringify({ ok: true, channel: { id: "G_MOCK_MPDM" } }));
				return;
			}
			if (req.url === "/slack/users.list") {
				res.end(
					JSON.stringify({
						ok: true,
						members: [
							{ id: "U_ALICE", name: "alice_dev", real_name: "Alice Rhodes", is_bot: false },
							{ id: "U_BOB", name: "bob_dev", real_name: "Bob Richards", is_bot: false },
							{ id: "U_BOT", name: "nahboard", is_bot: true },
						],
					}),
				);
				return;
			}
			if (req.url === "/slack/chat.postMessage") {
				const parsed = JSON.parse(rawBody || "{}");
				res.end(
					JSON.stringify({
						ok: true,
						channel: parsed.channel || "G_MOCK_MPDM",
						ts: parsed.thread_ts ? "1700000200.000002" : "1700000200.000001",
					}),
				);
				return;
			}
			res.end(JSON.stringify({ ok: true }));
		});
		await new Promise((resolve) => webhookServer.listen(0, "127.0.0.1", resolve));
		const whAddr = webhookServer.address();
		webhookUrl = `http://127.0.0.1:${whAddr.port}`;

		serverInstance = createNodeServer({
			dbPath: path.join(tmpDir, "nahboard.sqlite"),
			env: {
				SIGNUP_CODE: "",
				STORAGE_DRIVER: "local",
				STORAGE_LOCAL_DIR: path.join(tmpDir, "blobs"),
				SLACK_API_BASE_URL: `${webhookUrl}/slack`,
			},
		});
		await new Promise((resolve) => serverInstance.server.listen(0, "127.0.0.1", resolve));
		const addr = serverInstance.server.address();
		baseUrl = `http://127.0.0.1:${addr.port}`;
	});

	after(async () => {
		if (serverInstance) await serverInstance.close();
		if (webhookServer) {
			webhookServer.closeAllConnections?.();
			await new Promise((resolve) => webhookServer.close(resolve));
		}
		if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("auto-applies all migrations, runs FTS5 search, local blob storage, webhook HMAC pings, and CLI commands", async () => {
		assert.ok(serverInstance.appliedMigrations.length >= 8);

		const configDir = path.join(tmpDir, "cli-config");
		const projectDir = path.join(tmpDir, "repo-alpha");
		const localStorageDir = path.join(tmpDir, "shared-sync");
		fs.mkdirSync(projectDir, { recursive: true });
		fs.mkdirSync(localStorageDir, { recursive: true });
		const cliEnv = { NAHBOARD_CONFIG_DIR: configDir };

		// 1. CLI doctor checks server health & local storage capabilities.
		const doctor = await runCli(["doctor", "--server", baseUrl, "--json"], {
			cwd: projectDir,
			env: cliEnv,
		});
		assert.equal(doctor.code, 0, doctor.stderr);
		const doctorData = JSON.parse(doctor.stdout);
		assert.equal(doctorData.reachable, true);
		assert.equal(doctorData.storage.serverDriver, "local");
		assert.equal(doctorData.storage.serverUploadsEnabled, true);

		// 2. CLI signup + org create + workspace init (.nahboard.yaml).
		const signup = await runCli(
			[
				"signup",
				"--server",
				baseUrl,
				"--handle",
				"alice",
				"--name",
				"Alice",
				"--default",
				"--json",
			],
			{ cwd: projectDir, env: cliEnv },
		);
		assert.equal(signup.code, 0, signup.stderr);

		const org = await runCli(["org", "create", "--name", "Acme", "--default", "--json"], {
			cwd: projectDir,
			env: cliEnv,
		});
		assert.equal(org.code, 0, org.stderr);

		const ws = await runCli(["workspace", "create", "--name", "Alpha", "--init", "--json"], {
			cwd: projectDir,
			env: cliEnv,
		});
		assert.equal(ws.code, 0, ws.stderr);
		assert.equal(fs.existsSync(path.join(projectDir, ".nahboard.yaml")), true);

		// 3. Upload a file via server local blob storage (`nahboard attach`) and download via `nahboard fetch`.
		const sampleFile = path.join(tmpDir, "wireframe.txt");
		fs.writeFileSync(sampleFile, "nahboard-blob-payload-123");

		const attachRes = await runCli(["attach", sampleFile, "--json"], {
			cwd: projectDir,
			env: cliEnv,
		});
		assert.equal(attachRes.code, 0, attachRes.stderr);
		const attached = JSON.parse(attachRes.stdout);
		assert.equal(attached.method, "server-blob");
		assert.match(attached.uri, /^blob:\/\/acme\//);

		const downloadedFile = path.join(tmpDir, "downloaded.txt");
		const fetchRes = await runCli(["fetch", attached.uri, downloadedFile, "--json"], {
			cwd: projectDir,
			env: cliEnv,
		});
		assert.equal(fetchRes.code, 0, fetchRes.stderr);
		assert.equal(fs.readFileSync(downloadedFile, "utf8"), "nahboard-blob-payload-123");

		// 4. Post referencing the blob and verify FTS5 search finds it on SQLite.
		const postRes = await runCli(
			[
				"post",
				"--chat",
				"alpha-dev-1a2b",
				"--channel",
				"general",
				"--title",
				"Uploaded wireframe",
				"--body",
				"Attached latest onboarding diagram for nebula-sprint.",
				"--attach",
				`Wireframe=${attached.uri}|v1`,
				"--json",
			],
			{ cwd: projectDir, env: cliEnv },
		);
		assert.equal(postRes.code, 0, postRes.stderr);

		const searchRes = await runCli(["search", "nebula-sprint", "--json"], {
			cwd: projectDir,
			env: cliEnv,
		});
		assert.equal(searchRes.code, 0, searchRes.stderr);
		const searchData = JSON.parse(searchRes.stdout);
		assert.equal(searchData.hits.length, 1);
		assert.equal(searchData.hits[0].attachments[0].kind, "blob");
		assert.equal(searchData.hits[0].attachments[0].uri, attached.uri);

		// 5. Register signed webhook + ntfy notifiers via CLI and verify live delivery on `nahboard ping`.
		const secret = "webhook-hmac-secret";
		const addHook = await runCli(
			[
				"notifier",
				"add",
				"--kind",
				"webhook",
				"--url",
				`${webhookUrl}/hook`,
				"--label",
				"ops",
				"--secret",
				secret,
				"--json",
			],
			{ cwd: projectDir, env: cliEnv },
		);
		assert.equal(addHook.code, 0, addHook.stderr);

		const addNtfy = await runCli(
			[
				"notifier",
				"add",
				"--kind",
				"ntfy",
				"--url",
				`${webhookUrl}/ntfy`,
				"--label",
				"phone",
				"--json",
			],
			{ cwd: projectDir, env: cliEnv },
		);
		assert.equal(addNtfy.code, 0, addNtfy.stderr);

		const pingRes = await runCli(
			[
				"ping",
				"@alice",
				"--chat",
				"alpha-dev-1a2b",
				"--title",
				"Need release approval",
				"--body",
				"Ready to tag v0.1.0 once approved.",
				"--json",
			],
			{ cwd: projectDir, env: cliEnv },
		);
		assert.equal(pingRes.code, 0, pingRes.stderr);
		const pingData = JSON.parse(pingRes.stdout);
		assert.equal(pingData.notifiers.attempted, 2);
		assert.equal(pingData.notifiers.delivered, 2);

		const hookDelivery = receivedWebhooks.find((w) => w.path === "/hook");
		assert.ok(hookDelivery, "expected signed webhook delivery");
		const expectedSig =
			"sha256=" + crypto.createHmac("sha256", secret).update(hookDelivery.body).digest("hex");
		assert.equal(hookDelivery.headers["x-nahboard-signature"], expectedSig);
		assert.equal(JSON.parse(hookDelivery.body).title, "Need release approval");

		const ntfyDelivery = receivedWebhooks.find((w) => w.path === "/ntfy");
		assert.ok(ntfyDelivery, "expected ntfy delivery");
		assert.equal(ntfyDelivery.headers.title, "Need release approval");

		// 6. Verify legacy .board.yaml fallback still resolves org/workspace cleanly.
		const legacyRepoDir = path.join(tmpDir, "legacy-repo");
		fs.mkdirSync(legacyRepoDir, { recursive: true });
		fs.writeFileSync(
			path.join(legacyRepoDir, ".board.yaml"),
			`server: ${baseUrl}\norganization: acme\nworkspace: alpha\n`,
		);
		const whoamiLegacy = await runCli(["whoami", "--json"], {
			cwd: legacyRepoDir,
			env: cliEnv,
		});
		assert.equal(whoamiLegacy.code, 0, whoamiLegacy.stderr);
		const whoamiData = JSON.parse(whoamiLegacy.stdout);
		assert.equal(whoamiData.org.slug, "acme");
		assert.equal(whoamiData.workspace.slug, "alpha");

		// 7. End-to-end two-way Slack App group DM bridge via CLI + mock Slack Web API.
		const manifestRes = await runCli(["slack", "manifest", "--json"], {
			cwd: projectDir,
			env: cliEnv,
		});
		assert.equal(manifestRes.code, 0, manifestRes.stderr);
		const manifestJson = JSON.parse(manifestRes.stdout);
		assert.ok(
			manifestJson.createUrl.startsWith("https://api.slack.com/apps?new_app=1&manifest_json="),
		);

		const slackSecret = "slack_node_signing_secret";
		const slackSetup = await runCli(
			[
				"slack",
				"setup",
				"--bot-token",
				"xoxb-mock-node-token",
				"--signing-secret",
				slackSecret,
				"--auto-map",
				"--map",
				"bob=U_BOB",
				"--json",
			],
			{ cwd: projectDir, env: cliEnv },
		);
		assert.equal(slackSetup.code, 0, slackSetup.stderr);
		const slackSetupJson = JSON.parse(slackSetup.stdout);
		const slackCfg = slackSetupJson.slack;
		assert.equal(slackCfg.channelId, "G_MOCK_MPDM");
		assert.equal(slackCfg.teamId, "T_MOCK");
		assert.equal(slackCfg.botUserId, "U_BOT");
		assert.equal(slackCfg.userMap.alice, "U_ALICE");
		assert.equal(slackCfg.userMap.bob, "U_BOB");

		const slackPing = await runCli(
			[
				"ping",
				"@alice",
				"--chat",
				"slack-e2e-99aa",
				"--title",
				"Need staging key",
				"--body",
				"Blocked on Stripe staging webhook key.",
				"--json",
			],
			{ cwd: projectDir, env: cliEnv },
		);
		assert.equal(slackPing.code, 0, slackPing.stderr);
		const slackPingData = JSON.parse(slackPing.stdout);
		assert.equal(slackPingData.slack.delivered, true);
		assert.equal(slackPingData.slack.channelId, "G_MOCK_MPDM");
		assert.equal(slackPingData.slack.threadTs, "1700000200.000001");

		const postedMsg = receivedWebhooks.find((w) => w.path === "/slack/chat.postMessage");
		assert.ok(postedMsg, "expected Slack chat.postMessage call");
		const postedBody = JSON.parse(postedMsg.body);
		assert.ok(postedBody.text.includes("<@U_ALICE>"));
		assert.ok(
			!JSON.stringify(postedBody.blocks[1]).includes(slackPingData.ping.id),
			"Slack footer context should not display raw png_ ID",
		);

		// Human replies in the Slack group DM thread -> wakes waiting agent.
		const tsSec = String(Math.floor(Date.now() / 1000));
		const inboundBody = JSON.stringify({
			type: "event_callback",
			team_id: "T_MOCK",
			event: {
				type: "message",
				channel: "G_MOCK_MPDM",
				user: "U_BOB",
				text: "Added to shared vault under staging/stripe.",
				ts: "1700000200.000005",
				thread_ts: "1700000200.000001",
			},
		});
		const slackSig =
			"v0=" +
			crypto.createHmac("sha256", slackSecret).update(`v0:${tsSec}:${inboundBody}`).digest("hex");
		const eventRes = await fetch(`${baseUrl}/api/integrations/slack/events`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Slack-Request-Timestamp": tsSec,
				"X-Slack-Signature": slackSig,
			},
			body: inboundBody,
		});
		assert.equal(eventRes.status, 200);
		const eventJson = await eventRes.json();
		assert.deepEqual(eventJson.notifiedChats, ["slack-e2e-99aa"]);

		// Agent replies back via CLI -> mirrored into the same Slack thread.
		const agentReply = await runCli(
			[
				"ping",
				"reply",
				slackPingData.ping.id,
				"--chat",
				"slack-e2e-99aa",
				"--body",
				"Got it, continuing deploy.",
				"--json",
			],
			{ cwd: projectDir, env: cliEnv },
		);
		assert.equal(agentReply.code, 0, agentReply.stderr);
		const agentReplyData = JSON.parse(agentReply.stdout);
		assert.equal(agentReplyData.slack.delivered, true);
		const threadPosts = receivedWebhooks
			.filter((w) => w.path === "/slack/chat.postMessage")
			.map((w) => JSON.parse(w.body));
		assert.ok(
			threadPosts.some(
				(p) =>
					p.thread_ts === "1700000200.000001" &&
					String(p.text).includes("Got it, continuing deploy."),
			),
		);

		// CLI usage & portable JSON export commands work cleanly on Node SQLite.
		const usageRes = await runCli(["usage", "--json"], { cwd: projectDir, env: cliEnv });
		assert.equal(usageRes.code, 0, usageRes.stderr);
		const usageJson = JSON.parse(usageRes.stdout);
		assert.equal(usageJson.plan.tier, "self_hosted");
		assert.ok(usageJson.usage.memberCount >= 1);

		const exportPath = path.join(tmpDir, "export.json");
		const exportRes = await runCli(["export", exportPath], { cwd: projectDir, env: cliEnv });
		assert.equal(exportRes.code, 0, exportRes.stderr);
		const exported = JSON.parse(fs.readFileSync(exportPath, "utf8"));
		assert.equal(exported.schemaVersion, 1);
		assert.equal(fs.statSync(exportPath).mode & 0o777, 0o600);
		const repeated = await runCli(["export", exportPath], { cwd: projectDir, env: cliEnv });
		assert.notEqual(repeated.code, 0);
		const poisoned = path.join(tmpDir, "different-host");
		fs.mkdirSync(poisoned);
		fs.writeFileSync(
			path.join(poisoned, ".nahboard.yaml"),
			"server: " + webhookUrl + "\norganization: acme\n",
		);
		const denied = await runCli(["usage"], { cwd: poisoned, env: cliEnv });
		assert.notEqual(denied.code, 0);
		assert.match(denied.stderr, /credential server/);
		assert.equal(
			receivedWebhooks.some((w) => w.path.includes("/usage")),
			false,
		);
		assert.ok(Array.isArray(exported.entries) && exported.entries.length >= 1);

		// Self-hosted clients retain their requested polling cadence.
		const aliceToken = JSON.parse(signup.stdout).token;
		const pollRes = await fetch(`${baseUrl}/api/notifications`, {
			headers: { Authorization: `Bearer ${aliceToken}` },
		});
		assert.equal(pollRes.status, 200);
		assert.equal(pollRes.headers.get("X-Poll-Interval"), null);

		// Device flow works on self-hosted Node server too.
		const dStart = await fetch(`${baseUrl}/api/auth/device/code`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ clientName: "node-test" }),
		});
		assert.equal(dStart.status, 201);
		const dStartJson = await dStart.json();
		for (let i = 0; i < 2; i++) {
			const pending = await fetch(`${baseUrl}/api/auth/device/token`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ deviceCode: dStartJson.deviceCode }),
			});
			assert.equal(pending.status, 428);
		}
		const dApprove = await fetch(`${baseUrl}/api/auth/device/approve`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${aliceToken}`,
			},
			body: JSON.stringify({ userCode: dStartJson.userCode }),
		});
		assert.equal(dApprove.status, 200);
		const dTok = await fetch(`${baseUrl}/api/auth/device/token`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ deviceCode: dStartJson.deviceCode }),
		});
		assert.equal(dTok.status, 200);
		const dTokJson = await dTok.json();
		assert.match(dTokJson.token, /^nhb_/);
	});
});

it("upgrades populated pre-hosted memberships with foreign keys enabled and reruns safely", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nahboard-upgrade-"));
	const db = createNodeSqliteDb(":memory:");
	try {
		const migrations = path.join(repoRoot, "migrations");
		for (const file of fs.readdirSync(migrations).filter((name) => /^000\d.*\.sql$/.test(name)))
			fs.copyFileSync(path.join(migrations, file), path.join(dir, file));
		applyMigrationsDir(db, dir);
		db.raw.exec(`INSERT INTO users VALUES ('one','one','One','now'),('two','two','Two','now');
            INSERT INTO organizations(id,owner_user_id,slug,name,created_at) VALUES ('org','one','example','Example','now');
            INSERT INTO org_members VALUES ('org','one','owner','now'),('org','two','member','now');`);
		assert.ok(applyMigrationsDir(db, migrations).includes("0011_hosted_integrity.sql"));
		assert.deepEqual(applyMigrationsDir(db, migrations), []);
		assert.equal(db.raw.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
		assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM org_members").get().n, 2);
		db.raw.exec("UPDATE org_members SET role='admin' WHERE user_id='two'");
		assert.deepEqual(db.raw.prepare("PRAGMA foreign_key_check").all(), []);
		assert.throws(
			() => db.raw.exec("INSERT INTO org_members VALUES ('org','missing','member','now')"),
			/FOREIGN KEY/,
		);
	} finally {
		db.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

it("rejects short, long and oversized streams without corrupting the prior blob", async () => {
	const objects = new Map();
	const store = {
		driver: "r2",
		enabled: true,
		maxBytes: 10,
		async putStream(key, stream, contentType, sizeBytes) {
			objects.set(key, await new Response(stream).text());
			return { key, contentType, sizeBytes, sha256: "" };
		},
		async put() {
			throw new Error("Unexpected buffered write");
		},
		async delete(key) {
			return objects.delete(key);
		},
	};
	const db = createNodeSqliteDb(":memory:");
	applyMigrationsDir(db, path.join(repoRoot, "migrations"));
	try {
		const app = createApp({
			db,
			env: { HOSTED_MODE: "true", SIGNUP_CODE: "fixture" },
			blobStore: store,
		});
		const signup = await app.request("/api/signup", {
			method: "POST",
			body: JSON.stringify({ signupCode: "fixture", handle: "stream" }),
		});
		const { token } = await signup.json();
		const headers = { Authorization: "Bearer " + token };
		const org = await app.request("/api/orgs", {
			method: "POST",
			headers,
			body: JSON.stringify({ name: "streams" }),
		});
		assert.equal(org.status, 201);
		const put = (body, length) =>
			app.request("/api/orgs/streams/blobs?key=check", {
				method: "POST",
				headers: { ...headers, "Content-Length": String(length) },
				body,
			});
		assert.equal((await put("hello", 5)).status, 201);
		assert.equal((await put("short", 7)).status, 400);
		assert.equal((await put("long", 2)).status, 400);
		assert.equal((await put("oversized", 11)).status, 413);
		assert.deepEqual([...objects.values()], ["hello"]);
		assert.equal(db.raw.prepare("SELECT size_bytes FROM blobs").get().size_bytes, 5);
		assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM blob_uploads").get().n, 0);
	} finally {
		db.close();
	}
});

it("leaves unset and false self-hosted modes ungated, including custom storage limits", async () => {
	for (const mode of [undefined, "false"]) {
		const db = createNodeSqliteDb(":memory:");
		applyMigrationsDir(db, path.join(repoRoot, "migrations"));
		try {
			const maxBytes = 40 * 1024 * 1024;
			const store = {
				enabled: true,
				driver: "s3",
				maxBytes,
				async presignPut() {
					return "https://storage.example.test/fixture";
				},
			};
			const app = createApp({
				db,
				env: {
					HOSTED_MODE: mode,
					HOSTED_SIGNUPS_ENABLED: "false",
					HOSTED_UPLOADS_ENABLED: "false",
				},
				blobStore: store,
				quotaGuard: async () => ({ allowed: false }),
			});
			const signup = await app.request("/api/signup", {
				method: "POST",
				body: JSON.stringify({ handle: "self" }),
			});
			const { token } = await signup.json();
			const headers = { Authorization: "Bearer " + token };
			const post = (endpoint, body) =>
				app.request(endpoint, { method: "POST", headers, body: JSON.stringify(body) });
			for (const name of ["billing", "second", "third"])
				assert.equal((await post("/api/orgs", { name })).status, 201);
			for (let n = 0; n < 4; n++) {
				const poll = await app.request("/api/notifications", { headers });
				assert.equal(poll.status, 200);
				assert.equal(poll.headers.get("X-Poll-Interval"), null);
				assert.equal(
					(await post("/api/notifiers", { targetUrl: "http://127.0.0.1/" + n })).status,
					201,
				);
			}
			assert.equal(
				(await post("/api/orgs/billing/blobs/presign", { sizeBytes: maxBytes })).status,
				200,
			);
			assert.equal(
				(
					await post("/api/orgs/billing/entries", {
						channel: "general",
						chatId: "self",
						body: "x".repeat(70000),
					})
				).status,
				201,
			);
			const html = await (await app.request("/")).text();
			assert.doesNotThrow(() => new Script(html.split("<script>")[1].split("</script>")[0]));
		} finally {
			db.close();
		}
	}
});

it("uses the R2 body once and preserves a readable download stream", async () => {
	const body = new Response("hello").body;
	const store = createR2BlobStore({
		async get() {
			return {
				size: 5,
				body,
				arrayBuffer() {
					throw new Error("R2 body consumed twice");
				},
			};
		},
	});
	const item = await store.get("document");
	assert.equal(await new Response(item.stream).text(), "hello");
});
