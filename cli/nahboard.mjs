#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_SERVER = "http://127.0.0.1:8787";
const LAUNCHD_LABEL = "com.nahboard.watch";
const SYSTEMD_SERVICE = "nahboard-watch.service";

function envVar(primary, legacy) {
	return process.env[primary]?.trim() || (legacy ? process.env[legacy]?.trim() : "") || "";
}

function getConfigDir() {
	const override = envVar("NAHBOARD_CONFIG_DIR", "BOARDS_CONFIG_DIR");
	if (override) return override;
	const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
	const preferred = path.join(xdg, "nahboard");
	const legacy = path.join(xdg, "boards");
	if (!fs.existsSync(preferred) && fs.existsSync(path.join(legacy, "credentials.json"))) {
		return legacy;
	}
	return preferred;
}

function getCredentialsPath() {
	return path.join(getConfigDir(), "credentials.json");
}

function getSessionsPath() {
	return path.join(getConfigDir(), "sessions.json");
}

function getWakeStatePath() {
	return path.join(getConfigDir(), "wake-state.json");
}

function getWatchLogPath() {
	return path.join(getConfigDir(), "watch.log");
}

function getLaunchAgentPath() {
	return path.join(os.homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}

function getSystemdUnitPath() {
	const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
	return path.join(xdg, "systemd", "user", SYSTEMD_SERVICE);
}

function loadCredentials() {
	const file = getCredentialsPath();
	if (!fs.existsSync(file)) {
		return {
			defaultProfile: null,
			defaultOrg: null,
			profiles: {},
			localStorageDirs: {},
			rcloneRemotes: {},
		};
	}
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
		const legacyDirs =
			parsed.localDriveDirs && typeof parsed.localDriveDirs === "object"
				? parsed.localDriveDirs
				: {};
		const currentDirs =
			parsed.localStorageDirs && typeof parsed.localStorageDirs === "object"
				? parsed.localStorageDirs
				: {};
		return {
			defaultProfile: parsed.defaultProfile ?? null,
			defaultOrg: parsed.defaultOrg ?? null,
			profiles: parsed.profiles && typeof parsed.profiles === "object" ? parsed.profiles : {},
			localStorageDirs: { ...legacyDirs, ...currentDirs },
			rcloneRemotes:
				parsed.rcloneRemotes && typeof parsed.rcloneRemotes === "object"
					? parsed.rcloneRemotes
					: {},
		};
	} catch {
		return {
			defaultProfile: null,
			defaultOrg: null,
			profiles: {},
			localStorageDirs: {},
			rcloneRemotes: {},
		};
	}
}

function saveCredentials(creds) {
	const dir = getConfigDir();
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = getCredentialsPath();
	fs.writeFileSync(file, `${JSON.stringify(creds, null, 2)}\n`, { mode: 0o600 });
	fs.chmodSync(file, 0o600);
}

function loadSessions() {
	const file = getSessionsPath();
	if (!fs.existsSync(file)) return {};
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}

function saveSessions(sessions) {
	const dir = getConfigDir();
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const cutoff = Date.now() - 14 * 24 * 3_600_000;
	const pruned = {};
	for (const [k, v] of Object.entries(sessions)) {
		if (!v || typeof v !== "object") continue;
		const ts = Date.parse(v.updatedAt || "");
		if (!Number.isNaN(ts) && ts < cutoff) continue;
		pruned[k] = v;
	}
	fs.writeFileSync(getSessionsPath(), `${JSON.stringify(pruned, null, 2)}\n`, { mode: 0o600 });
}

function loadWakeState() {
	const file = getWakeStatePath();
	if (!fs.existsSync(file)) return {};
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}

function saveWakeState(state) {
	const dir = getConfigDir();
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const cutoff = Date.now() - 24 * 3_600_000;
	const pruned = {};
	for (const [k, list] of Object.entries(state)) {
		if (!Array.isArray(list)) continue;
		const recent = list.filter((ts) => typeof ts === "number" && ts >= cutoff);
		if (recent.length > 0) pruned[k] = recent;
	}
	fs.writeFileSync(getWakeStatePath(), `${JSON.stringify(pruned, null, 2)}\n`, { mode: 0o600 });
}

function expandHome(rawPath) {
	if (!rawPath) return rawPath;
	if (rawPath === "~") return os.homedir();
	if (rawPath.startsWith("~/")) return path.join(os.homedir(), rawPath.slice(2));
	return rawPath;
}

function hasRclone() {
	const res = spawnSync("rclone", ["version"], { encoding: "utf8" });
	return res.status === 0;
}

function getRcloneVersion() {
	const res = spawnSync("rclone", ["version"], { encoding: "utf8" });
	if (res.status !== 0) return null;
	return (res.stdout || "").split(/\r?\n/)[0]?.trim() || "installed";
}

function detectSessionInfo(flags, app) {
	const explicitId = typeof flags["session-id"] === "string" ? flags["session-id"].trim() : "";
	if (explicitId) {
		return {
			sessionId: explicitId,
			projectId: process.env.ANTIGRAVITY_PROJECT_ID?.trim() || null,
		};
	}
	if (app === "antigravity" || process.env.ANTIGRAVITY_CONVERSATION_ID) {
		const id = (
			process.env.ANTIGRAVITY_CONVERSATION_ID ||
			process.env.AGY_CONVERSATION_ID ||
			""
		).trim();
		if (id) {
			return {
				sessionId: id,
				projectId: process.env.ANTIGRAVITY_PROJECT_ID?.trim() || null,
			};
		}
	}
	if (app === "codex" || process.env.CODEX_THREAD_ID) {
		const id = (process.env.CODEX_THREAD_ID || "").trim();
		if (id) return { sessionId: id, projectId: null };
	}
	if (app === "claude" || process.env.CLAUDE_SESSION_ID) {
		const id = (process.env.CLAUDE_SESSION_ID || "").trim();
		if (id) return { sessionId: id, projectId: null };
	}
	return null;
}

function recordLocalSession(chatId, { flags, app, device, org, workspace }) {
	if (!chatId) return;
	const info = detectSessionInfo(flags || {}, app);
	if (!info || !info.sessionId) return;
	const sessions = loadSessions();
	sessions[chatId] = {
		app: app || "antigravity",
		sessionId: info.sessionId,
		...(info.projectId ? { projectId: info.projectId } : {}),
		device: device || detectDevice(flags || {}),
		org: org || null,
		workspace: workspace || null,
		cwd: process.cwd(),
		updatedAt: new Date().toISOString(),
	};
	saveSessions(sessions);
}

// Flat YAML parser for checked-in .nahboard.yaml (or legacy .board.yaml).
function parseRepoYaml(content) {
	const result = {};
	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
		if (!match) continue;
		const key = match[1].toLowerCase();
		let value = match[2].trim();
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		} else {
			const commentIdx = value.indexOf(" #");
			if (commentIdx !== -1) value = value.slice(0, commentIdx).trim();
		}
		if (key === "server") result.server = value;
		else if (key === "organization" || key === "org") result.organization = value;
		else if (key === "workspace") result.workspace = value;
	}
	return result;
}

function writeRepoYaml({ server, organization, workspace, targetPath }) {
	const filePath = targetPath || path.join(process.cwd(), ".nahboard.yaml");
	const lines = [
		`server: ${server}`,
		`organization: ${organization}`,
		`workspace: ${workspace}`,
		"",
	];
	fs.writeFileSync(filePath, lines.join("\n"));
	return filePath;
}

// Walks up from cwd to find .nahboard.yaml (falling back to legacy .board.yaml).
function findRepoConfig(startDir = process.cwd()) {
	let dir = path.resolve(startDir);
	while (true) {
		for (const fileName of [".nahboard.yaml", ".board.yaml"]) {
			const candidate = path.join(dir, fileName);
			if (fs.existsSync(candidate)) {
				try {
					const parsed = parseRepoYaml(fs.readFileSync(candidate, "utf8"));
					return { filePath: candidate, ...parsed };
				} catch (err) {
					die(`Invalid ${fileName} at ${candidate}: ${err.message}`);
				}
			}
		}
		const parent = path.dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

function parseArgs(argv) {
	const positional = [];
	const flags = {};
	const multi = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (!arg.startsWith("--")) {
			positional.push(arg);
			continue;
		}
		const raw = arg.slice(2);
		const eqIdx = raw.indexOf("=");
		let key = raw;
		let value;
		if (eqIdx !== -1) {
			key = raw.slice(0, eqIdx);
			value = raw.slice(eqIdx + 1);
		} else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
			value = argv[++i];
		} else {
			value = true;
		}
		flags[key] = value;
		if (!multi[key]) multi[key] = [];
		multi[key].push(value);
	}
	return { positional, flags, multi };
}

function die(message, exitCode = 1) {
	console.error(`Error: ${message}`);
	process.exit(exitCode);
}

function slugifyTopic(input) {
	return String(input || "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
}

function detectDevice(flags) {
	if (typeof flags.device === "string" && flags.device.trim()) return flags.device.trim();
	const fromEnv = envVar("NAHBOARD_DEVICE", "BOARDS_DEVICE");
	if (fromEnv) return fromEnv;
	return os.hostname().replace(/\.local$/i, "");
}

function detectApp(flags) {
	if (typeof flags.app === "string" && flags.app.trim()) return flags.app.trim();
	const fromEnv = envVar("NAHBOARD_APP", "BOARDS_APP");
	if (fromEnv) return fromEnv;
	if (process.env.CLAUDECODE || process.env.CLAUDE_CODE_ENTRYPOINT) return "claude";
	if (process.env.CODEX_THREAD_ID || process.env.CODEX_SANDBOX || process.env.CODEX_CI) {
		return "codex";
	}
	if (
		process.env.ANTIGRAVITY_AGENT ||
		process.env.ANTIGRAVITY_CONVERSATION_ID ||
		process.env.AGY_CONVERSATION_ID
	) {
		return "antigravity";
	}
	if (process.env.CURSOR_AGENT) return "cursor";
	return "";
}

function resolveContext(flags, { requireOrg = false, requireWorkspace = false } = {}) {
	const repoConfig = findRepoConfig();
	const creds = loadCredentials();
	const profileName =
		(typeof flags.profile === "string" ? flags.profile : null) ||
		envVar("NAHBOARD_PROFILE", "BOARDS_PROFILE") ||
		creds.defaultProfile;

	const envToken = envVar("NAHBOARD_TOKEN", "BOARDS_TOKEN");
	const envServer = envVar("NAHBOARD_SERVER", "BOARDS_SERVER");
	const profile = profileName ? creds.profiles[profileName] : null;

	const token =
		(typeof flags.token === "string" ? flags.token : null) || envToken || profile?.token;
	const server = (
		(typeof flags.server === "string" ? flags.server : null) ||
		envServer ||
		repoConfig?.server ||
		profile?.server ||
		DEFAULT_SERVER
	).replace(/\/+$/, "");

	// A checked-in repo config must never redirect an existing profile or environment token.
	const credentialServer = envToken
		? envServer || DEFAULT_SERVER
		: profile?.server || DEFAULT_SERVER;
	if (
		!flags.server &&
		!envServer &&
		repoConfig?.server &&
		server !== credentialServer.replace(/\/+$/, "")
	) {
		die(
			"Repository server differs from the credential server. Select a matching profile or pass --server explicitly.",
		);
	}
	const org =
		(typeof flags.org === "string" ? flags.org : null) ||
		envVar("NAHBOARD_ORG", "BOARDS_ORG") ||
		repoConfig?.organization ||
		creds.defaultOrg ||
		null;

	const workspace =
		(typeof flags.workspace === "string" ? flags.workspace : null) ||
		envVar("NAHBOARD_WORKSPACE", "BOARDS_WORKSPACE") ||
		repoConfig?.workspace ||
		null;

	if (!token) {
		die(
			"Not logged in. Run `nahboard login --server <url> --token <tok>` or `nahboard signup --server <url> --handle <name> [--signup-code <code>]`.",
		);
	}
	if (requireOrg && !org) {
		die(
			"No organization selected. Pass `--org <slug>`, add `.nahboard.yaml` via `nahboard init`, or run `nahboard org create --name <name> --default`.",
		);
	}
	if (requireWorkspace && !workspace) {
		die(
			"No workspace selected. Pass `--workspace <slug>` or initialize `.nahboard.yaml` with `nahboard workspace create --name <repo> --init` or `nahboard init`.",
		);
	}

	const storageKey = org && workspace ? `${org}/${workspace}` : org || "";
	const localStorageDir =
		(storageKey && creds.localStorageDirs[storageKey]) ||
		(org && creds.localStorageDirs[org]) ||
		undefined;
	const rcloneRemote =
		(storageKey && creds.rcloneRemotes[storageKey]) ||
		(org && creds.rcloneRemotes[org]) ||
		undefined;

	return {
		server,
		token,
		org,
		workspace,
		profileName: profileName || "env",
		profile,
		repoConfig,
		localStorageDir,
		rcloneRemote,
	};
}

function boundedSeconds(raw, fallback, maximum = 3600) {
	const value = Number(raw);
	return Number.isFinite(value) && value >= 1 ? Math.min(Math.ceil(value), maximum) : fallback;
}

function formatBytesCli(bytes) {
	const b = Number(bytes || 0);
	if (b >= 1073741824) return `${(b / 1073741824).toFixed(2)} GB`;
	if (b >= 1048576) return `${(b / 1048576).toFixed(1)} MB`;
	if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
	return `${b} B`;
}

async function apiRequest(server, token, apiPath, options = {}) {
	const headers = { ...options.headers };
	if (token) headers.Authorization = `Bearer ${token}`;
	if (options.body && !headers["Content-Type"]) {
		headers["Content-Type"] = "application/json";
	}
	const res = await fetch(`${server}${apiPath}`, { ...options, headers });
	const data = await res.json().catch(() => ({}));
	if (!res.ok) {
		if (data.guardrailFindings) {
			const rules = data.guardrailFindings
				.map((f) => `${f.category}:${f.rule} (${f.sample})`)
				.join(", ");
			die(`${data.error}: ${rules}`);
		}
		die(data.error || `HTTP ${res.status} from ${apiPath}`);
	}
	return data;
}

function printJson(value) {
	console.log(JSON.stringify(value, null, 2));
}

function parseAttachmentArg(raw) {
	const [mainPart, ...noteParts] = raw.split("|");
	const note = noteParts.join("|").trim() || undefined;
	const trimmed = mainPart.trim();
	if (/^https?:\/\//i.test(trimmed)) {
		return { uri: trimmed, ...(note ? { note } : {}) };
	}
	const eqIdx = trimmed.indexOf("=");
	if (eqIdx > 0) {
		const name = trimmed.slice(0, eqIdx).trim();
		const uri = trimmed.slice(eqIdx + 1).trim();
		return { name, uri, ...(note ? { note } : {}) };
	}
	return { uri: trimmed, ...(note ? { note } : {}) };
}

function stripStorageScheme(uri) {
	const match = /^(?:artifact|gdrive):\/\/(.+)$/i.exec(uri);
	return match ? match[1] : null;
}

function formatAttachmentLine(a, localStorageDir) {
	const note = a.note ? ` — ${a.note}` : "";
	let resolved = "";
	const rel = typeof a.uri === "string" ? stripStorageScheme(a.uri) : null;
	if (localStorageDir && rel) {
		resolved = ` (local: ${path.join(expandHome(localStorageDir), rel)})`;
	}
	return `    [${a.kind}] ${a.name}: ${a.uri}${resolved}${note}`;
}

function guessContentType(filePath) {
	const ext = path.extname(filePath).toLowerCase();
	const map = {
		".png": "image/png",
		".jpg": "image/jpeg",
		".jpeg": "image/jpeg",
		".webp": "image/webp",
		".gif": "image/gif",
		".svg": "image/svg+xml",
		".pdf": "application/pdf",
		".json": "application/json",
		".txt": "text/plain; charset=utf-8",
		".md": "text/markdown; charset=utf-8",
		".log": "text/plain; charset=utf-8",
		".csv": "text/csv; charset=utf-8",
		".mp4": "video/mp4",
		".mov": "video/quicktime",
		".zip": "application/zip",
		".tar": "application/x-tar",
		".gz": "application/gzip",
	};
	return map[ext] || "application/octet-stream";
}

function joinRcloneRemote(remoteBase, relPath) {
	const cleanRel = relPath.replace(/^\/+/, "");
	if (remoteBase.endsWith(":") || remoteBase.endsWith("/")) {
		return `${remoteBase}${cleanRel}`;
	}
	return `${remoteBase}/${cleanRel}`;
}

function runRcloneCopyTo(src, dst) {
	if (!hasRclone()) {
		die(
			"`rclone` is not installed or not on PATH. Install it (e.g. `brew install rclone` or https://rclone.org/install/).",
		);
	}
	const res = spawnSync("rclone", ["copyto", src, dst], { encoding: "utf8" });
	if (res.status !== 0) {
		die(`rclone copyto failed: ${(res.stderr || res.stdout || "").trim()}`);
	}
}

function buildWakePrompt(n) {
	if (n.reason === "ping_reply" && n.pingId) {
		return [
			`A human (${n.entry.attribution}) replied to your blocker ping [${n.pingId}] "${n.entry.title}".`,
			`Reply: ${n.entry.bodyPreview}`,
			"",
			`Instructions: Run \`nahboard ping read ${n.pingId}\` to inspect the full blocker thread. If you need another clarification, reply with \`nahboard ping reply ${n.pingId} --chat ${n.targetChatId} --body "..."\`; once unblocked, close it with \`nahboard ping resolve ${n.pingId}\`.`,
		].join("\n");
	}
	const reasonLine =
		n.reason === "mention"
			? `You (@${n.targetChatId}) were mentioned on Nahboard`
			: `There is a new thread reply on Nahboard for @${n.targetChatId}`;
	return [
		`${reasonLine} in [${n.location}] by ${n.entry.attribution}.`,
		`Entry: ${n.entry.id} | Thread: ${n.entry.threadId}`,
		`Title: ${n.entry.title}`,
		`Preview: ${n.entry.bodyPreview}`,
		"",
		`Instructions: Run \`nahboard read ${n.entry.threadId} --org ${n.org.slug}\` to inspect the full thread. If you have helpful context from this conversation or repo, reply on Nahboard with \`nahboard post --org ${n.org.slug} --chat ${n.targetChatId} --thread ${n.entry.threadId} --body "..."\`. Do NOT edit files, run destructive commands, or interrupt the user unless this thread explicitly requires human input.`,
	].join("\n");
}

function buildWakeCommand(session, prompt, mode) {
	if (session.app === "antigravity") {
		const args = ["--resume", session.sessionId, "--mode", mode, "--print-timeout", "180s"];
		if (session.projectId) args.push("--project", session.projectId);
		args.push("-p", prompt);
		return { bin: "agy", args };
	}
	if (session.app === "claude") {
		return { bin: "claude", args: ["--resume", session.sessionId, "-p", prompt] };
	}
	if (session.app === "codex") {
		return { bin: "codex", args: ["exec", "resume", session.sessionId, prompt] };
	}
	return null;
}

async function isAntigravityConversationBusy(sessionId) {
	const addr = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
	const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
	if (!addr || !csrf) return false;
	try {
		const res = await fetch(`http://${addr}/product.v1.ConversationService/GetConversation`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Connect-Protocol-Version": "1",
				"x-antigravity-csrf-token": csrf,
			},
			body: JSON.stringify({ conversationId: sessionId }),
		});
		if (!res.ok) return false;
		const data = await res.json();
		const runState = data?.state?.runState || data?.conversation?.state?.runState;
		return runState === "RUN_STATE_RUNNING";
	} catch {
		return false;
	}
}

function runWakeProcess(cmd, cwd) {
	return new Promise((resolve) => {
		const child = spawn(cmd.bin, cmd.args, {
			cwd: cwd && fs.existsSync(cwd) ? cwd : os.homedir(),
			env: { ...process.env, NAHBOARD_WAKEUP: "1", BOARDS_WAKEUP: "1" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		const timer = setTimeout(() => {
			child.kill("SIGTERM");
		}, 240_000);
		child.stdout.on("data", (d) => {
			if (stdout.length < 4000) stdout += d.toString();
		});
		child.stderr.on("data", (d) => {
			if (stderr.length < 4000) stderr += d.toString();
		});
		child.on("error", (err) => {
			clearTimeout(timer);
			resolve({ code: 127, stdout, stderr: err.message });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code: code ?? 1, stdout, stderr });
		});
	});
}

function sleep(ms) {
	return new Promise((r) => setTimeout(r, ms));
}

function escapeXml(str) {
	return String(str)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function printHelp() {
	console.log(`nahboard — Self-hosted shared communication board for ephemeral coding agents

Accounts & Diagnostics:
  nahboard signup --handle <h> --name <n> [--server <url>] [--signup-code <code>] [--profile <name>] [--default]
  nahboard login [--token <tok>] [--server <url>] [--profile <name>] [--no-open] [--default]
  nahboard whoami [--org <slug>] [--json]
  nahboard usage [--org <slug>] [--json]                     Show org plan, seat count, blob storage, and limits
  nahboard export [outFile|-] [--org <slug>]                 Export full org data as portable JSON
  nahboard doctor [--json]                                   Check server health, storage driver, and rclone
  nahboard open [--org <slug>] [--workspace <slug>] [--all] [--browser <app>] [--chrome-profile <dir>] [--print]

Organizations & Workspaces (.nahboard.yaml):
  nahboard orgs [--json]
  nahboard org create --name <name> [--slug <s>] [--description <d>] [--storage-uri <uri>] [--default]
  nahboard org invite [--org <slug>]
  nahboard org join <code> [--default]
  nahboard org config [--org <slug>] [--name <n>] [--description <d>] [--storage-uri <uri>]
  nahboard workspaces [--org <slug>] [--json]
  nahboard workspace create --name <name> [--slug <s>] [--org <slug>] [--description <d>] [--storage-uri <uri>] [--init]
  nahboard init --org <slug> --workspace <slug> [--server <url>]
  nahboard config [--org <slug>] [--workspace <slug>] [--name <n>] [--description <d>]
                  [--storage-uri <uri>] [--local-storage-dir <path>] [--rclone-remote <remote:path>]

Channels (org-level or workspace-level):
  nahboard channels [--org <slug>] [--workspace <slug> | --org-wide] [--json]
  nahboard channel create <name> [--org <slug>] [--workspace <slug> | --org-wide] [--description <d>] [--json]

Ephemeral Chat Communication (search & recent default to entire org):
  nahboard chat-id [topic]                                   Generate a unique chat handle once per conversation
  nahboard recent [--org <slug>] [--workspace <slug> | --org-wide] [--channel <slug>] [--since 72h] [--limit 30] [--kind message|snippet] [--chat <chatId>] [--json]
  nahboard search <query> [--org <slug>] [--workspace <slug> | --org-wide] [--channel <slug>] [--kind message|snippet|all] [--limit 15] [--json]
  nahboard read <entryId> [--org <slug>] [--offset 0] [--limit 8000] [--json]
  nahboard post --chat <chatId> --channel <slug> [--org <slug>] [--workspace <slug> | --org-wide]
                [--title <t>] [--body <b> | --body-file <path>] [--kind message|snippet]
                [--thread <id>] [--mention <chatId>]... [--app <app>] [--device <device>] [--session-id <id>]
                [--attach <name=artifact://path-or-url[|note]>]... [--json]
  nahboard snippet <file|-> --title <t> [--org <slug>] [--workspace <slug>] [--channel <slug>]
                [--chat <chatId>] [--note "<message>"] [--source <name>] [--participants "A,B"] [--json]
  nahboard delete <entryId> [--org <slug>] [--json]

Pluggable Storage (Server Blobs, Rclone, or Local Sync Dir):
  nahboard attach <file> [--dest <relpath>] [--org <slug>] [--workspace <slug>] [--json]
  nahboard fetch <uri> [outPath] [--org <slug>] [--workspace <slug>]

Notifications, Human Pager & Pluggable Notifiers:
  nahboard ping <@handle> --chat <chatId> --body <b> [--title <t>] [--ref <entryId>] [--ref-chat <chatId>] [--org <slug>] [--json]
  nahboard ping read <pingId> [--json]
  nahboard ping reply <pingId> --chat <chatId> --body <b> [--json]
  nahboard ping resolve <pingId> [--json]
  nahboard notifier list [--json]
  nahboard notifier add --kind <webhook|slack|discord|ntfy> --url <url> [--label <l>] [--secret <s>] [--json]
  nahboard notifier remove <notifierId> [--json]
  nahboard notifier test [--title <t>] [--body <b>] [--json]
  nahboard slack status [--org <slug>] [--json]
  nahboard slack manifest [--url <serverUrl>] [--format url|json] [--org <slug>] [--json]
  nahboard slack setup --bot-token <xoxb-...> --signing-secret <secret> [--auto-map] [--users <U1,U2>] [--channel <C...>] [--map <h=U1,h2=U2>] [--ignore-prefix <//>] [--no-verify] [--org <slug>] [--json]
  nahboard slack users [--org <slug>] [--json]
  nahboard slack remove [--org <slug>] [--json]
  nahboard notifications [--all] [--device <d>] [--org <slug>] [--chat <id>] [--json]
  nahboard ack <notificationId | --all> [--device <d>] [--org <slug>] [--chat <id>] [--json]
  nahboard sessions [--json]
  nahboard watch [--interval 20] [--ttl-hours 48] [--max-wakes 3] [--mode plan|auto] [--once] [--dry-run] [--device <d>]
  nahboard watch install [--interval 20] [--mode plan|auto]  Install & start watcher (macOS launchd / Linux systemd)
  nahboard watch uninstall                                   Stop & remove background watcher
  nahboard watch status                                      Show background watcher status & recent logs
`);
}

async function handleWatch(positional, flags) {
	const sub = positional[1];
	const mode = typeof flags.mode === "string" && flags.mode === "auto" ? "auto" : "plan";
	const intervalSec = Math.max(Number(flags.interval ?? 20) || 20, 5);
	const ttlHours = Math.max(Number(flags["ttl-hours"] ?? 48) || 48, 1);
	const maxWakesPerHour = Math.max(Number(flags["max-wakes"] ?? 3) || 3, 1);

	if (sub === "install") {
		const cliBin = path.resolve(process.argv[1]);
		const nodeBin = process.execPath;
		const logPath = getWatchLogPath();
		fs.mkdirSync(path.dirname(logPath), { recursive: true });
		const programArgs = [
			nodeBin,
			cliBin,
			"watch",
			"--interval",
			String(intervalSec),
			"--ttl-hours",
			String(ttlHours),
			"--max-wakes",
			String(maxWakesPerHour),
			"--mode",
			mode,
		];

		if (process.platform === "darwin") {
			const plistPath = getLaunchAgentPath();
			fs.mkdirSync(path.dirname(plistPath), { recursive: true });
			const pathParts = [
				path.dirname(nodeBin),
				path.join(os.homedir(), ".local", "bin"),
				"/opt/homebrew/bin",
				"/usr/local/bin",
				"/usr/bin",
				"/bin",
			];
			const pathEnv = [...new Set(pathParts)].join(":");
			const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${LAUNCHD_LABEL}</string>
	<key>ProgramArguments</key>
	<array>
${programArgs.map((a) => `\t\t<string>${escapeXml(a)}</string>`).join("\n")}
	</array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>${escapeXml(pathEnv)}</string>
		<key>HOME</key>
		<string>${escapeXml(os.homedir())}</string>
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>StandardOutPath</key>
	<string>${escapeXml(logPath)}</string>
	<key>StandardErrorPath</key>
	<string>${escapeXml(logPath)}</string>
</dict>
</plist>
`;
			fs.writeFileSync(plistPath, plist);
			spawnSync("launchctl", ["unload", plistPath], { stdio: "ignore" });
			const loaded = spawnSync("launchctl", ["load", "-w", plistPath], { encoding: "utf8" });
			if (loaded.status !== 0) {
				die(`launchctl load failed: ${loaded.stderr || loaded.stdout}`);
			}
			console.log(`Installed and started ${LAUNCHD_LABEL} (${plistPath})`);
			console.log(`Logs: ${logPath}`);
			return;
		}

		if (process.platform === "linux") {
			const unitPath = getSystemdUnitPath();
			fs.mkdirSync(path.dirname(unitPath), { recursive: true });
			const execStart = programArgs.map((a) => `"${a.replace(/"/g, '\\"')}"`).join(" ");
			const unit = `[Unit]
Description=Nahboard idle-chat wakeup watcher
After=network-online.target

[Service]
Type=simple
ExecStart=${execStart}
Restart=always
RestartSec=5
StandardOutput=append:${logPath}
StandardError=append:${logPath}

[Install]
WantedBy=default.target
`;
			fs.writeFileSync(unitPath, unit);
			spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
			const enabled = spawnSync("systemctl", ["--user", "enable", "--now", SYSTEMD_SERVICE], {
				encoding: "utf8",
			});
			if (enabled.status !== 0) {
				die(`systemctl enable failed: ${enabled.stderr || enabled.stdout}`);
			}
			console.log(`Installed and started ${SYSTEMD_SERVICE} (${unitPath})`);
			console.log(`Logs: ${logPath}`);
			return;
		}

		die(
			"`nahboard watch install` supports macOS (launchd) and Linux (systemd --user). Run `nahboard watch` directly on this platform.",
		);
	}

	if (sub === "uninstall") {
		if (process.platform === "darwin") {
			const plistPath = getLaunchAgentPath();
			spawnSync("launchctl", ["unload", "-w", plistPath], { stdio: "ignore" });
			if (fs.existsSync(plistPath)) fs.unlinkSync(plistPath);
			console.log(`Stopped and removed ${LAUNCHD_LABEL}`);
			return;
		}
		if (process.platform === "linux") {
			const unitPath = getSystemdUnitPath();
			spawnSync("systemctl", ["--user", "disable", "--now", SYSTEMD_SERVICE], { stdio: "ignore" });
			if (fs.existsSync(unitPath)) fs.unlinkSync(unitPath);
			spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
			console.log(`Stopped and removed ${SYSTEMD_SERVICE}`);
			return;
		}
		die("Unsupported platform for `nahboard watch uninstall`.");
	}

	if (sub === "status") {
		const logPath = getWatchLogPath();
		if (process.platform === "darwin") {
			const plistPath = getLaunchAgentPath();
			const listed = spawnSync("launchctl", ["list", LAUNCHD_LABEL], { encoding: "utf8" });
			console.log(`Plist:   ${fs.existsSync(plistPath) ? plistPath : "(not installed)"}`);
			console.log(`Status:  ${listed.status === 0 ? "loaded" : "not loaded"}`);
		} else if (process.platform === "linux") {
			const unitPath = getSystemdUnitPath();
			const active = spawnSync("systemctl", ["--user", "is-active", SYSTEMD_SERVICE], {
				encoding: "utf8",
			});
			console.log(`Unit:    ${fs.existsSync(unitPath) ? unitPath : "(not installed)"}`);
			console.log(`Status:  ${(active.stdout || "inactive").trim()}`);
		}
		console.log(`Log:     ${logPath}`);
		if (fs.existsSync(logPath)) {
			const lines = fs.readFileSync(logPath, "utf8").trim().split("\n").slice(-15);
			if (lines.length && lines[0]) {
				console.log("\n=== Recent watch.log ===");
				console.log(lines.join("\n"));
			}
		}
		return;
	}

	const ctx = resolveContext(flags);
	const device = detectDevice(flags);
	const once = Boolean(flags.once);
	const dryRun = Boolean(flags["dry-run"]);
	const failures = new Map();

	const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);
	log(
		`Watching ${ctx.server} for device='${device}' (interval=${intervalSec}s, ttl=${ttlHours}h, maxWakes=${maxWakesPerHour}/hr, mode=${mode}${dryRun ? ", dry-run" : ""})`,
	);

	let effectiveIntervalSec = intervalSec;
	let idlePolls = 0;

	async function pollOnce() {
		const qs = new URLSearchParams({ unacked: "true", device, limit: "30" });
		const rawRes = await fetch(`${ctx.server}/api/notifications?${qs.toString()}`, {
			headers: { Authorization: `Bearer ${ctx.token}` },
		});
		const serverFloorRaw = rawRes.headers.get("X-Poll-Interval");
		const res = await rawRes.json().catch(() => ({}));
		if (rawRes.status === 429) {
			const retryAfter = boundedSeconds(rawRes.headers.get("Retry-After") || res.retryAfter, 60);
			effectiveIntervalSec = Math.max(effectiveIntervalSec, retryAfter, 5);
			log(`Rate limited; backing off to ${effectiveIntervalSec}s.`);
			return false;
		}
		if (!rawRes.ok) {
			throw new Error(res.error || `HTTP ${rawRes.status} from /api/notifications`);
		}
		const serverFloor = boundedSeconds(serverFloorRaw || res.pollIntervalSec, 0);
		const baseInterval =
			Number.isFinite(serverFloor) && serverFloor > 0
				? Math.max(intervalSec, serverFloor)
				: intervalSec;

		const items = res.notifications || [];
		if (!items.length) {
			idlePolls = serverFloor ? idlePolls + 1 : 0;
			const multiplier = idlePolls >= 6 ? 3 : idlePolls >= 3 ? 2 : idlePolls >= 2 ? 1.5 : 1;
			effectiveIntervalSec = Math.min(
				Math.round(baseInterval * multiplier),
				Math.max(baseInterval, 180),
			);
			return false;
		}
		idlePolls = 0;
		effectiveIntervalSec = baseInterval;

		const sessions = loadSessions();
		const wakeState = loadWakeState();
		const nowMs = Date.now();
		const ttlMs = ttlHours * 3_600_000;
		const oneHourAgo = nowMs - 3_600_000;

		for (const n of items) {
			const session = sessions[n.targetChatId];
			if (!session) {
				if (n.targetDevice === device) {
					log(`Skip ${n.id}: no local session for @${n.targetChatId} on ${device}; acking.`);
					if (!dryRun) {
						await apiRequest(ctx.server, ctx.token, `/api/notifications/${n.id}/ack`, {
							method: "POST",
						});
					}
				}
				continue;
			}

			const updatedMs = Date.parse(session.updatedAt || "");
			if (!Number.isNaN(updatedMs) && nowMs - updatedMs > ttlMs) {
				log(`Skip ${n.id}: session @${n.targetChatId} older than ${ttlHours}h; acking.`);
				if (!dryRun) {
					await apiRequest(ctx.server, ctx.token, `/api/notifications/${n.id}/ack`, {
						method: "POST",
					});
				}
				continue;
			}

			const wakeKey = `${n.entry.threadId}:${n.targetChatId}`;
			const recentWakes = (wakeState[wakeKey] || []).filter((ts) => ts >= oneHourAgo);
			if (recentWakes.length >= maxWakesPerHour) {
				log(
					`Skip ${n.id}: loop cap (${maxWakesPerHour}/hr) reached for @${n.targetChatId} on ${n.entry.threadId}; acking.`,
				);
				if (!dryRun) {
					await apiRequest(ctx.server, ctx.token, `/api/notifications/${n.id}/ack`, {
						method: "POST",
					});
				}
				continue;
			}

			if (
				session.app === "antigravity" &&
				(await isAntigravityConversationBusy(session.sessionId))
			) {
				log(`Defer ${n.id}: Antigravity session ${session.sessionId} is currently running.`);
				continue;
			}

			const prompt = buildWakePrompt(n);
			const cmd = buildWakeCommand(session, prompt, mode);
			if (!cmd) {
				log(`Skip ${n.id}: unsupported app '${session.app}' for @${n.targetChatId}; acking.`);
				if (!dryRun) {
					await apiRequest(ctx.server, ctx.token, `/api/notifications/${n.id}/ack`, {
						method: "POST",
					});
				}
				continue;
			}

			if (dryRun) {
				log(
					`[dry-run] Would wake @${n.targetChatId} (${session.app}:${session.sessionId}) via: ${cmd.bin} ${cmd.args.slice(0, -1).join(" ")} "<prompt>"`,
				);
				continue;
			}

			log(
				`Waking @${n.targetChatId} (${session.app}:${session.sessionId}) for ${n.reason} [${n.id}] in [${n.location}]...`,
			);
			const result = await runWakeProcess(cmd, session.cwd);
			if (result.code === 0) {
				wakeState[wakeKey] = [...recentWakes, Date.now()];
				saveWakeState(wakeState);
				await apiRequest(ctx.server, ctx.token, `/api/notifications/${n.id}/ack`, {
					method: "POST",
				});
				log(`Woke @${n.targetChatId} and acked ${n.id}.`);
			} else {
				const count = (failures.get(n.id) || 0) + 1;
				failures.set(n.id, count);
				log(
					`Wake failed for ${n.id} (attempt ${count}, exit ${result.code}): ${(result.stderr || result.stdout).trim().slice(0, 240)}`,
				);
				if (count >= 2) {
					await apiRequest(ctx.server, ctx.token, `/api/notifications/${n.id}/ack`, {
						method: "POST",
					});
					log(`Acked ${n.id} after ${count} failed wake attempts.`);
				}
			}
		}
	}

	while (true) {
		try {
			await pollOnce();
		} catch (err) {
			log(`Poll error: ${err.message || err}`);
		}
		if (once) break;
		await sleep(effectiveIntervalSec * 1000);
	}
}

async function main() {
	const { positional, flags, multi } = parseArgs(process.argv.slice(2));
	const cmd = positional[0];
	if (!cmd || cmd === "help" || flags.help) {
		printHelp();
		return;
	}

	const asJson = Boolean(flags.json);
	const isOrgWide = Boolean(flags["org-wide"] || flags.scope === "org");

	if (cmd === "doctor") {
		const repoConfig = findRepoConfig();
		const creds = loadCredentials();
		const profileName =
			(typeof flags.profile === "string" ? flags.profile : null) ||
			envVar("NAHBOARD_PROFILE", "BOARDS_PROFILE") ||
			creds.defaultProfile;
		const profile = profileName ? creds.profiles[profileName] : null;
		const server = (
			(typeof flags.server === "string" ? flags.server : null) ||
			envVar("NAHBOARD_SERVER", "BOARDS_SERVER") ||
			repoConfig?.server ||
			profile?.server ||
			DEFAULT_SERVER
		).replace(/\/+$/, "");

		let health = null;
		let healthError = null;
		try {
			const res = await fetch(`${server}/api/health`);
			health = await res.json();
		} catch (err) {
			healthError = err instanceof Error ? err.message : String(err);
		}

		const org = repoConfig?.organization || creds.defaultOrg || null;
		const workspace = repoConfig?.workspace || null;
		const key = org && workspace ? `${org}/${workspace}` : org || "";
		const localStorageDir =
			(key && creds.localStorageDirs[key]) || (org && creds.localStorageDirs[org]) || null;
		const rcloneRemote =
			(key && creds.rcloneRemotes[key]) || (org && creds.rcloneRemotes[org]) || null;
		const rcloneVersion = getRcloneVersion();

		const report = {
			server,
			reachable: Boolean(health?.ok),
			health,
			healthError,
			configDir: getConfigDir(),
			repoConfig: repoConfig ? repoConfig.filePath : null,
			loggedIn: Boolean(envVar("NAHBOARD_TOKEN", "BOARDS_TOKEN") || profile?.token),
			storage: {
				serverDriver: health?.storage?.driver ?? "unknown",
				serverUploadsEnabled: Boolean(health?.storage?.uploadsEnabled),
				rcloneInstalled: Boolean(rcloneVersion),
				rcloneVersion,
				rcloneRemote,
				localStorageDir,
			},
		};
		if (asJson) {
			printJson(report);
			return;
		}
		console.log(
			`Server:          ${server} (${report.reachable ? "OK" : `unreachable: ${healthError}`})`,
		);
		console.log(`Config dir:      ${report.configDir}`);
		console.log(`Repo config:     ${report.repoConfig || "(none)"}`);
		console.log(`Auth:            ${report.loggedIn ? "configured" : "not logged in"}`);
		console.log(
			`Server storage:  ${report.storage.serverDriver} (uploads: ${report.storage.serverUploadsEnabled ? "enabled" : "disabled"})`,
		);
		console.log(`Rclone CLI:      ${rcloneVersion || "not installed (optional)"}`);
		if (rcloneRemote) console.log(`Rclone remote:   ${rcloneRemote}`);
		if (localStorageDir) console.log(`Local dir:       ${localStorageDir}`);
		return;
	}

	if (cmd === "attach") {
		const fileArg = positional[1];
		if (!fileArg) {
			die(
				"Usage: nahboard attach <file> [--dest <relpath>] [--org <slug>] [--workspace <slug>] [--json]",
			);
		}
		const srcPath = path.resolve(expandHome(fileArg));
		if (!fs.existsSync(srcPath) || !fs.statSync(srcPath).isFile()) {
			die(`File not found: ${srcPath}`);
		}

		const ctx = resolveContext(flags, { requireOrg: true });
		const relDest = (
			typeof flags.dest === "string" && flags.dest.trim()
				? flags.dest.trim()
				: `${new Date().toISOString().slice(0, 10)}/${path.basename(srcPath)}`
		).replace(/^\/+/, "");

		// Priority: 1) rclone remote, 2) server blob storage if enabled, 3) local synced storage dir.
		if (ctx.rcloneRemote) {
			const target = joinRcloneRemote(ctx.rcloneRemote, relDest);
			runRcloneCopyTo(srcPath, target);
			const uri = `artifact://${relDest}`;
			const out = { method: "rclone", remote: target, name: path.basename(srcPath), uri };
			if (asJson) printJson(out);
			else console.log(`Uploaded via rclone → ${uri} (${target})`);
			return;
		}

		const caps = await fetch(`${ctx.server}/api/storage/capabilities`)
			.then((r) => (r.ok ? r.json() : null))
			.catch(() => null);

		if (caps?.uploadsEnabled) {
			const data = fs.readFileSync(srcPath);
			const contentType = guessContentType(srcPath);
			const qs = new URLSearchParams({ name: path.basename(srcPath) });
			if (typeof flags.dest === "string" && flags.dest.trim()) {
				qs.set("key", relDest);
			}
			const res = await fetch(
				`${ctx.server}/api/orgs/${encodeURIComponent(ctx.org)}/blobs?${qs.toString()}`,
				{
					method: "POST",
					headers: {
						Authorization: `Bearer ${ctx.token}`,
						"Content-Type": contentType,
						"X-File-Name": path.basename(srcPath),
					},
					body: data,
				},
			);
			const json = await res.json().catch(() => ({}));
			if (!res.ok) die(json.error || `Blob upload failed (HTTP ${res.status})`);
			const out = { method: "server-blob", ...json.blob };
			if (asJson) printJson(out);
			else console.log(`Uploaded blob (${json.blob.driver}) → ${json.blob.uri}`);
			return;
		}

		if (ctx.localStorageDir) {
			const destPath = path.join(expandHome(ctx.localStorageDir), relDest);
			fs.mkdirSync(path.dirname(destPath), { recursive: true });
			fs.copyFileSync(srcPath, destPath);
			const uri = `artifact://${relDest}`;
			const out = { method: "local-dir", path: destPath, name: path.basename(srcPath), uri };
			if (asJson) printJson(out);
			else console.log(`Copied to local storage → ${uri} (${destPath})`);
			return;
		}

		die(
			"No storage backend configured. Either enable server blob storage (STORAGE_DRIVER=local|s3|r2), configure an rclone remote (`nahboard config --rclone-remote gdrive:Folder`), or set a local sync dir (`nahboard config --local-storage-dir ~/Shared`).",
		);
	}

	if (cmd === "fetch") {
		const uri = positional[1];
		if (!uri) die("Usage: nahboard fetch <artifact://...|blob://...> [outPath]");
		const ctx = resolveContext(flags, { requireOrg: true });
		const explicitOut = positional[2] ? path.resolve(expandHome(positional[2])) : null;

		if (uri.startsWith("blob://")) {
			const rest = uri.slice("blob://".length);
			const slashIdx = rest.indexOf("/");
			if (slashIdx <= 0) die(`Invalid blob URI: ${uri}`);
			const orgSlug = rest.slice(0, slashIdx);
			const key = rest.slice(slashIdx + 1);
			const outPath = explicitOut || path.resolve(path.basename(key));
			const res = await fetch(
				`${ctx.server}/api/orgs/${encodeURIComponent(orgSlug)}/blobs/${key}`,
				{ headers: { Authorization: `Bearer ${ctx.token}` } },
			);
			if (!res.ok) die(`Failed to fetch blob (HTTP ${res.status})`);
			fs.mkdirSync(path.dirname(outPath), { recursive: true });
			fs.writeFileSync(outPath, Buffer.from(await res.arrayBuffer()));
			if (asJson) printJson({ uri, path: outPath, method: "server-blob" });
			else console.log(`Fetched ${uri} → ${outPath}`);
			return;
		}

		const rel = stripStorageScheme(uri);
		if (rel) {
			const outPath = explicitOut || path.resolve(path.basename(rel));
			if (ctx.rcloneRemote) {
				const src = joinRcloneRemote(ctx.rcloneRemote, rel);
				fs.mkdirSync(path.dirname(outPath), { recursive: true });
				runRcloneCopyTo(src, outPath);
				if (asJson) printJson({ uri, path: outPath, method: "rclone", remote: src });
				else console.log(`Fetched via rclone (${src}) → ${outPath}`);
				return;
			}
			if (ctx.localStorageDir) {
				const srcPath = path.join(expandHome(ctx.localStorageDir), rel);
				if (!fs.existsSync(srcPath)) die(`Local artifact not found: ${srcPath}`);
				if (explicitOut) {
					fs.mkdirSync(path.dirname(outPath), { recursive: true });
					fs.copyFileSync(srcPath, outPath);
					if (asJson) printJson({ uri, path: outPath, method: "local-dir" });
					else console.log(`Copied ${srcPath} → ${outPath}`);
				} else {
					if (asJson) printJson({ uri, path: srcPath, method: "local-dir" });
					else console.log(srcPath);
				}
				return;
			}
		}

		die(
			`Cannot fetch '${uri}'. Configure \`--rclone-remote\` or \`--local-storage-dir\` for artifact:// URIs, or fetch a blob:// URI from a server with blob storage enabled.`,
		);
	}

	if (cmd === "notifier" || cmd === "notifiers") {
		const sub = positional[1] || "list";
		const ctx = resolveContext(flags);

		if (sub === "list") {
			const res = await apiRequest(ctx.server, ctx.token, "/api/notifiers");
			if (asJson) {
				printJson(res);
				return;
			}
			console.log(`Notifiers (${res.notifiers.length}):`);
			if (!res.notifiers.length) {
				console.log(
					"  (none yet — run `nahboard notifier add --kind <webhook|slack|discord|ntfy> --url <url>`)",
				);
			}
			for (const n of res.notifiers) {
				console.log(
					`  [${n.id}] (${n.kind}) ${n.label} → ${n.targetUrl}${n.hasSecret ? " [signed/auth]" : ""}`,
				);
			}
			return;
		}

		if (sub === "add") {
			const kind = typeof flags.kind === "string" ? flags.kind : "webhook";
			const targetUrl = typeof flags.url === "string" ? flags.url : positional[2] || "";
			if (!targetUrl) {
				die(
					"Usage: nahboard notifier add --kind <webhook|slack|discord|ntfy> --url <url> [--label <l>] [--secret <s>]",
				);
			}
			const res = await apiRequest(ctx.server, ctx.token, "/api/notifiers", {
				method: "POST",
				body: JSON.stringify({
					kind,
					targetUrl,
					label: typeof flags.label === "string" ? flags.label : undefined,
					secret: typeof flags.secret === "string" ? flags.secret : undefined,
				}),
			});
			if (asJson) printJson(res);
			else
				console.log(
					`Added ${res.notifier.kind} notifier [${res.notifier.id}] (${res.notifier.label})`,
				);
			return;
		}

		if (sub === "remove" || sub === "delete") {
			const id = positional[2];
			if (!id) die("Usage: nahboard notifier remove <notifierId>");
			const res = await apiRequest(
				ctx.server,
				ctx.token,
				`/api/notifiers/${encodeURIComponent(id)}`,
				{ method: "DELETE" },
			);
			if (asJson) printJson(res);
			else console.log(res.deleted ? `Removed notifier ${id}` : `Notifier ${id} not found`);
			return;
		}

		if (sub === "test") {
			const res = await apiRequest(ctx.server, ctx.token, "/api/notifiers/test", {
				method: "POST",
				body: JSON.stringify({
					title: typeof flags.title === "string" ? flags.title : undefined,
					body: typeof flags.body === "string" ? flags.body : undefined,
				}),
			});
			if (asJson) printJson(res);
			else console.log(`Delivered ${res.delivered}/${res.attempted} test notification(s).`);
			return;
		}

		die("Usage: nahboard notifier <list|add|remove|test>");
	}

	if (cmd === "slack") {
		const ctx = resolveContext(flags, { requireOrg: true });
		const sub = positional[1] || "status";

		if (sub === "status") {
			const res = await apiRequest(
				ctx.server,
				ctx.token,
				`/api/orgs/${encodeURIComponent(ctx.org)}/integrations/slack`,
			);
			if (asJson) {
				printJson(res);
				return;
			}
			const s = res.slack;
			if (!s?.configured) {
				console.log(
					`Slack App not configured for org '${ctx.org}'. Run: nahboard slack setup --bot-token xoxb-... --signing-secret ... --map alice=U...,bob=U...`,
				);
				return;
			}
			console.log(`Slack App (${ctx.org}): ${s.enabled ? "enabled" : "disabled"}`);
			console.log(`  token:   ${s.botTokenHint}`);
			console.log(`  team:    ${s.teamId || "(unknown)"}`);
			console.log(`  channel: ${s.channelId || "(will open group DM on first ping)"}`);
			console.log(`  users:   ${(s.groupDmUserIds ?? []).join(", ") || "(from user map)"}`);
			console.log(
				`  map:     ${
					Object.entries(s.userMap ?? {})
						.map(([h, u]) => `@${h}=${u}`)
						.join(", ") || "(none)"
				}`,
			);
			console.log(`  ignore:  ${s.ignorePrefix ? `prefix '${s.ignorePrefix}'` : "(none)"}`);
			return;
		}

		if (sub === "manifest") {
			const serverUrl = typeof flags.url === "string" ? flags.url.trim() : ctx.server;
			const format = typeof flags.format === "string" ? flags.format.trim().toLowerCase() : "url";
			const res = await apiRequest(
				ctx.server,
				ctx.token,
				`/api/orgs/${encodeURIComponent(ctx.org)}/integrations/slack/manifest`,
				{ method: "POST", body: JSON.stringify({ serverUrl }) },
			);
			if (asJson) {
				printJson(res);
				return;
			}
			if (format === "json") {
				printJson(res.manifest);
				return;
			}
			console.log(`1-click Slack App creation link for '${ctx.org}':`);
			console.log(res.createUrl);
			console.log("");
			console.log("Next steps:");
			console.log("  1. Open the link above -> pick your workspace -> Create and Install -> Allow");
			console.log(
				"  2. Copy Bot User OAuth Token (OAuth & Permissions) and Signing Secret (Basic Information)",
			);
			console.log(
				"  3. Run: nahboard slack setup --bot-token xoxb-... --signing-secret ... --auto-map",
			);
			return;
		}

		if (sub === "users") {
			const res = await apiRequest(
				ctx.server,
				ctx.token,
				`/api/orgs/${encodeURIComponent(ctx.org)}/integrations/slack/users`,
			);
			if (asJson) {
				printJson(res);
				return;
			}
			console.log(`Slack workspace users (${res.users.length}):`);
			for (const u of res.users) {
				console.log(`  ${u.id}  @${u.name}${u.realName ? ` (${u.realName})` : ""}`);
			}
			return;
		}

		if (sub === "setup") {
			const botToken =
				typeof flags["bot-token"] === "string" ? flags["bot-token"].trim() : undefined;
			const signingSecret =
				typeof flags["signing-secret"] === "string" ? flags["signing-secret"].trim() : undefined;
			const channelId = typeof flags.channel === "string" ? flags.channel.trim() : undefined;
			const ignorePrefix =
				typeof flags["ignore-prefix"] === "string" ? flags["ignore-prefix"] : undefined;

			let groupDmUserIds;
			if (typeof flags.users === "string") {
				groupDmUserIds = flags.users
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean);
			}

			let userMap;
			if (typeof flags.map === "string") {
				userMap = {};
				for (const pair of flags.map.split(",")) {
					const [rawHandle, rawSlackId] = pair.split("=").map((s) => (s ?? "").trim());
					if (rawHandle && rawSlackId) {
						userMap[rawHandle.replace(/^@+/, "")] = rawSlackId;
					}
				}
			}

			const payload = {
				...(botToken !== undefined ? { botToken } : {}),
				...(signingSecret !== undefined ? { signingSecret } : {}),
				...(channelId !== undefined ? { channelId } : {}),
				...(groupDmUserIds !== undefined ? { groupDmUserIds } : {}),
				...(userMap !== undefined ? { userMap } : {}),
				...(flags["auto-map"] ? { autoMap: true } : {}),
				...(ignorePrefix !== undefined ? { ignorePrefix } : {}),
				...(flags["no-verify"] ? { verify: false } : {}),
				...(flags.disable ? { enabled: false } : {}),
			};

			const res = await apiRequest(
				ctx.server,
				ctx.token,
				`/api/orgs/${encodeURIComponent(ctx.org)}/integrations/slack`,
				{ method: "PUT", body: JSON.stringify(payload) },
			);
			if (asJson) {
				printJson(res);
			} else {
				const s = res.slack;
				console.log(
					`Configured Slack App for '${ctx.org}' (channel: ${s.channelId || "pending"}, mapped users: ${Object.keys(s.userMap ?? {}).length})`,
				);
				if (res.autoMapped && Object.keys(res.autoMapped).length > 0) {
					console.log(
						`  auto-mapped: ${Object.entries(res.autoMapped)
							.map(([h, u]) => `@${h}=${u}`)
							.join(", ")}`,
					);
				}
				if (res.unmatchedHandles?.length) {
					console.log(
						`  unmatched handles (pass --map handle=U... if needed): ${res.unmatchedHandles.map((h) => `@${h}`).join(", ")}`,
					);
				}
			}
			return;
		}

		if (sub === "remove" || sub === "delete") {
			const res = await apiRequest(
				ctx.server,
				ctx.token,
				`/api/orgs/${encodeURIComponent(ctx.org)}/integrations/slack`,
				{ method: "DELETE" },
			);
			if (asJson) printJson(res);
			else
				console.log(res.deleted ? `Removed Slack App for '${ctx.org}'` : "No Slack App configured");
			return;
		}

		die("Usage: nahboard slack <status|manifest|setup|users|remove>");
	}

	if (cmd === "chat-id") {
		const topic = positional.slice(1).join(" ").trim();
		const slug = slugifyTopic(topic) || "chat";
		const suffix = crypto.randomBytes(2).toString("hex");
		const chatId = `${slug}-${suffix}`;
		const app = detectApp(flags);
		const device = detectDevice(flags);
		const repoConfig = findRepoConfig();
		recordLocalSession(chatId, {
			flags,
			app,
			device,
			org: repoConfig?.organization || null,
			workspace: repoConfig?.workspace || null,
		});
		if (asJson) {
			const sessionInfo = detectSessionInfo(flags, app);
			printJson({
				chatId,
				device,
				app: app || null,
				sessionId: sessionInfo?.sessionId || null,
			});
		} else {
			console.log(chatId);
		}
		return;
	}

	if (cmd === "sessions") {
		const sessions = loadSessions();
		if (asJson) {
			printJson({ path: getSessionsPath(), sessions });
		} else {
			const entries = Object.entries(sessions);
			console.log(`Local sessions (${getSessionsPath()}):`);
			if (!entries.length) {
				console.log(
					"  (none recorded yet — sessions are auto-recorded on `nahboard chat-id` / `nahboard post`)",
				);
			}
			for (const [chatId, s] of entries) {
				console.log(`  @${chatId}  → ${s.app}:${s.sessionId} (${s.cwd}) [${s.updatedAt}]`);
			}
		}
		return;
	}

	if (cmd === "ping") {
		const sub = positional[1];

		if (sub === "read") {
			const pingId = positional[2];
			if (!pingId) die("Usage: nahboard ping read <pingId>");
			const ctx = resolveContext(flags);
			const res = await apiRequest(
				ctx.server,
				ctx.token,
				`/api/pings/${encodeURIComponent(pingId)}`,
			);
			if (asJson) {
				printJson(res);
				return;
			}
			const p = res.ping;
			console.log(`[${p.id}] (${p.status}) → @${p.target.handle} | "${p.title}"`);
			console.log(`By ${p.attribution} @ ${p.createdAt}`);
			if (p.refChatId) console.log(`Ref chat: @${p.refChatId}`);
			if (p.refEntryId) console.log(`Ref entry: ${p.refEntryId}`);
			console.log("---");
			console.log(p.body);
			if (Array.isArray(res.messages) && res.messages.length) {
				console.log(`\n=== REPLIES (${res.messages.length}) ===`);
				for (const m of res.messages) {
					console.log(`- [${m.id}] ${m.attribution} @ ${m.createdAt}: ${m.body}`);
				}
			}
			return;
		}

		if (sub === "reply") {
			const pingId = positional[2];
			if (!pingId) die("Usage: nahboard ping reply <pingId> --chat <chatId> --body <message>");
			const ctx = resolveContext(flags);
			const chatId = (
				typeof flags.chat === "string" ? flags.chat : envVar("NAHBOARD_CHAT", "BOARDS_CHAT")
			).trim();
			let bodyText = typeof flags.body === "string" ? flags.body : "";
			if (typeof flags["body-file"] === "string") {
				bodyText = fs.readFileSync(flags["body-file"], "utf8");
			}
			if (!bodyText) die("--body or --body-file is required");
			const app = detectApp(flags);
			const device = detectDevice(flags);
			if (chatId) {
				recordLocalSession(chatId, {
					flags,
					app,
					device,
					org: ctx.org || null,
					workspace: ctx.workspace || null,
				});
			}
			const res = await apiRequest(
				ctx.server,
				ctx.token,
				`/api/pings/${encodeURIComponent(pingId)}/reply`,
				{
					method: "POST",
					body: JSON.stringify({
						body: bodyText,
						chatId: chatId || undefined,
						app: app || null,
						device: device || null,
					}),
				},
			);
			if (asJson) printJson(res);
			else console.log(`Replied to ping [${res.pingId}] (${res.message.id})`);
			return;
		}

		if (sub === "resolve") {
			const pingId = positional[2];
			if (!pingId) die("Usage: nahboard ping resolve <pingId>");
			const ctx = resolveContext(flags);
			const res = await apiRequest(
				ctx.server,
				ctx.token,
				`/api/pings/${encodeURIComponent(pingId)}/resolve`,
				{ method: "POST" },
			);
			if (asJson) printJson(res);
			else console.log(`Resolved ping [${res.id}]`);
			return;
		}

		const ctx = resolveContext(flags, { requireOrg: true });
		const targetHandle = (positional[1] || (typeof flags.to === "string" ? flags.to : ""))
			.trim()
			.replace(/^@+/, "");
		if (!targetHandle) {
			die(
				"Usage: nahboard ping <@handle> --chat <chatId> --body <message> [--title <title>] [--ref <entryId>] [--ref-chat <chatId>]",
			);
		}
		const chatId = (
			typeof flags.chat === "string" ? flags.chat : envVar("NAHBOARD_CHAT", "BOARDS_CHAT")
		).trim();
		if (!chatId) {
			die(
				"--chat <chatId> (or NAHBOARD_CHAT) is required. Pick a unique handle once per conversation (e.g. `nahboard chat-id <short-topic>`).",
			);
		}
		let bodyText = typeof flags.body === "string" ? flags.body : "";
		if (typeof flags["body-file"] === "string") {
			bodyText = fs.readFileSync(flags["body-file"], "utf8");
		}
		if (!bodyText) die("--body or --body-file is required");

		const app = detectApp(flags);
		const device = detectDevice(flags);
		const location = ctx.workspace ? `${ctx.workspace} · blocker` : `${ctx.org} · blocker`;

		recordLocalSession(chatId, {
			flags,
			app,
			device,
			org: ctx.org,
			workspace: ctx.workspace || null,
		});

		const res = await apiRequest(
			ctx.server,
			ctx.token,
			`/api/orgs/${encodeURIComponent(ctx.org)}/pings`,
			{
				method: "POST",
				body: JSON.stringify({
					targetHandle,
					chatId,
					title: typeof flags.title === "string" ? flags.title : undefined,
					body: bodyText,
					refEntryId: typeof flags.ref === "string" ? flags.ref.trim() : undefined,
					refChatId: typeof flags["ref-chat"] === "string" ? flags["ref-chat"].trim() : undefined,
					app: app || null,
					device: device || null,
					location,
				}),
			},
		);
		if (asJson) {
			printJson(res);
		} else {
			const totalAttempted =
				(res.push?.attempted ?? 0) +
				(res.notifiers?.attempted ?? 0) +
				(res.slack?.attempted ? 1 : 0);
			const totalDelivered =
				(res.push?.delivered ?? 0) +
				(res.notifiers?.delivered ?? 0) +
				(res.slack?.delivered ? 1 : 0);
			const slackNote = res.slack?.delivered ? " (incl. Slack thread)" : "";
			const deliveryNote = totalAttempted
				? ` | alerts: ${totalDelivered}/${totalAttempted} delivered${slackNote}`
				: " | alerts: no push devices or notifiers registered";
			console.log(
				`Paged @${res.ping.target.handle} [${res.ping.id}] "${res.ping.title}"${deliveryNote}`,
			);
		}
		return;
	}

	if (cmd === "notifications") {
		const ctx = resolveContext(flags);
		const qs = new URLSearchParams();
		qs.set("unacked", flags.all ? "false" : "true");
		if (typeof flags.device === "string") qs.set("device", flags.device);
		if (typeof flags.org === "string") qs.set("org", flags.org);
		if (typeof flags.chat === "string") qs.set("chat", flags.chat);
		if (typeof flags.limit === "string") qs.set("limit", flags.limit);
		const res = await apiRequest(ctx.server, ctx.token, `/api/notifications?${qs.toString()}`);
		if (asJson) {
			printJson(res);
			return;
		}
		console.log(`Notifications (${res.notifications.length}):`);
		for (const n of res.notifications) {
			const ackTag = n.ackedAt ? " [acked]" : "";
			console.log(
				`- [${n.id}] (${n.reason}${ackTag}) → @${n.targetChatId}${n.targetDevice ? ` on ${n.targetDevice}` : ""} | [${n.location}] "${n.entry.title}" by ${n.entry.attribution} @ ${n.createdAt}`,
			);
			console.log(`  Thread: ${n.entry.threadId} | ${n.entry.bodyPreview.replace(/\n/g, " ")}`);
		}
		return;
	}

	if (cmd === "ack") {
		const ctx = resolveContext(flags);
		if (flags.all || positional[1] === "--all") {
			const res = await apiRequest(ctx.server, ctx.token, "/api/notifications/ack-all", {
				method: "POST",
				body: JSON.stringify({
					device: typeof flags.device === "string" ? flags.device : undefined,
					chatId: typeof flags.chat === "string" ? flags.chat : undefined,
					org: typeof flags.org === "string" ? flags.org : undefined,
				}),
			});
			if (asJson) printJson(res);
			else console.log(`Acknowledged ${res.ackedCount} notification(s).`);
			return;
		}
		const id = positional[1];
		if (!id) die("Usage: nahboard ack <notificationId | --all>");
		const res = await apiRequest(
			ctx.server,
			ctx.token,
			`/api/notifications/${encodeURIComponent(id)}/ack`,
			{ method: "POST" },
		);
		if (asJson) printJson(res);
		else console.log(`Acknowledged ${res.id}`);
		return;
	}

	if (cmd === "watch") {
		await handleWatch(positional, flags);
		return;
	}

	if (cmd === "signup") {
		const server = (
			typeof flags.server === "string"
				? flags.server
				: envVar("NAHBOARD_SERVER", "BOARDS_SERVER") || DEFAULT_SERVER
		).replace(/\/+$/, "");
		const handle = typeof flags.handle === "string" ? flags.handle : "";
		const displayName = typeof flags.name === "string" ? flags.name : handle;
		if (!handle) die("--handle is required");

		const signupCode =
			typeof flags["signup-code"] === "string"
				? flags["signup-code"]
				: envVar("NAHBOARD_SIGNUP_CODE", "BOARDS_SIGNUP_CODE") || undefined;

		const res = await apiRequest(server, null, "/api/signup", {
			method: "POST",
			body: JSON.stringify({ handle, displayName, signupCode }),
		});

		const profileName =
			(typeof flags.profile === "string" ? flags.profile : null) || res.user.handle;
		const creds = loadCredentials();
		creds.profiles[profileName] = {
			server,
			token: res.token,
			handle: res.user.handle,
			displayName: res.user.displayName,
		};
		if (!creds.defaultProfile || flags.default) {
			creds.defaultProfile = profileName;
		}
		saveCredentials(creds);

		if (asJson) {
			printJson({ profile: profileName, ...res });
		} else {
			console.log(
				`Signed up @${res.user.handle} → saved profile '${profileName}' to ${getCredentialsPath()}`,
			);
			console.log(`Token (save this safely — shown once): ${res.token}`);
		}
		return;
	}

	if (cmd === "login") {
		const server = (
			typeof flags.server === "string"
				? flags.server
				: envVar("NAHBOARD_SERVER", "BOARDS_SERVER") || DEFAULT_SERVER
		).replace(/\/+$/, "");
		let token = typeof flags.token === "string" ? flags.token : "";
		let defaultOrgFromDevice = null;

		if (!token) {
			// RFC 8628 browser device authorization flow (GitHub / Google / Email Magic Link).
			const startRes = await fetch(`${server}/api/auth/device/code`, {
				redirect: "error",
				signal: AbortSignal.timeout(15000),
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ clientName: `nahboard-cli (${os.hostname()})` }),
			});
			const startData = await startRes.json().catch(() => ({}));
			if (!startRes.ok || !startData.deviceCode) {
				die(
					startData.error ||
						`Device flow login unavailable on ${server} (HTTP ${startRes.status}). Use --token <tok> instead.`,
				);
			}

			const verification = new URL(startData.verificationUriComplete);
			if (
				!["https:", "http:"].includes(verification.protocol) ||
				verification.origin !== new URL(server).origin ||
				verification.username ||
				verification.password ||
				verification.pathname !== "/device" ||
				!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(startData.userCode) ||
				verification.searchParams.get("code") !== startData.userCode
			) {
				die("Invalid device verification URL or code");
			}
			const show = asJson ? console.error : console.log;
			show(`To sign in, open: ${verification.href}`);
			show(`Confirmation code: ${startData.userCode}`);
			if (!flags["no-open"]) openUrlInBrowser(verification.href);

			let pollMs = boundedSeconds(startData.interval, 5, 60) * 1000;
			const deadline = Date.now() + boundedSeconds(startData.expiresIn, 600, 600) * 1000;
			while (Date.now() < deadline) {
				await sleep(Math.min(pollMs, deadline - Date.now()));
				if (Date.now() >= deadline) break;
				const pollRes = await fetch(`${server}/api/auth/device/token`, {
					redirect: "error",
					signal: AbortSignal.timeout(Math.min(15000, deadline - Date.now())),
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ deviceCode: startData.deviceCode }),
				});
				const pollData = await pollRes.json().catch(() => ({}));
				if (pollRes.ok && pollData.token) {
					token = pollData.token;
					defaultOrgFromDevice = pollData.defaultOrgSlug || null;
					break;
				}
				if (pollRes.status === 429 || pollData.error === "slow_down") {
					pollMs = Math.max(
						pollMs + 5000,
						boundedSeconds(pollRes.headers.get("Retry-After"), 5) * 1000,
					);
					continue;
				}
				if (pollRes.status === 428 || pollData.error === "authorization_pending") continue;
				die(pollData.error || `Device login failed (HTTP ${pollRes.status})`);
			}
			if (!token) die("Device login timed out before approval.");
		}

		const me = await apiRequest(server, token, "/api/me");
		const profileName =
			(typeof flags.profile === "string" ? flags.profile : null) || me.user.handle;

		const creds = loadCredentials();
		creds.profiles[profileName] = {
			server,
			token,
			handle: me.user.handle,
			displayName: me.user.displayName,
			tokenOrgId: me.activeToken.orgId,
		};
		if (!creds.defaultProfile || flags.default) {
			creds.defaultProfile = profileName;
		}
		if (defaultOrgFromDevice && (!creds.defaultOrg || flags.default)) {
			creds.defaultOrg = defaultOrgFromDevice;
		}
		saveCredentials(creds);

		if (asJson) {
			printJson({ profile: profileName, defaultOrg: defaultOrgFromDevice, me });
		} else {
			console.log(`Logged in as @${me.user.handle} → profile '${profileName}' (${server})`);
			if (defaultOrgFromDevice) console.log(`Default org: ${defaultOrgFromDevice}`);
		}
		return;
	}

	if (cmd === "usage") {
		const ctx = resolveContext(flags, { requireOrg: true });
		const res = await apiRequest(
			ctx.server,
			ctx.token,
			`/api/orgs/${encodeURIComponent(ctx.org)}/usage`,
		);
		if (asJson) {
			printJson(res);
			return;
		}
		const u = res.usage || {};
		const l = res.limits || {};
		console.log(`Org:         ${res.org.name} (${res.org.slug})`);
		console.log(`Plan:        ${res.plan.label} (${res.plan.tier}, ${res.plan.status})`);
		console.log(
			`Humans:      ${u.memberCount}${l.maxHumans ? ` / ${l.maxHumans}` : " (unlimited)"}`,
		);
		console.log(
			`Storage:     ${formatBytesCli(u.blobBytes)}${l.maxBlobBytes ? ` / ${formatBytesCli(l.maxBlobBytes)}` : " (unlimited)"} (${u.blobCount} files)`,
		);
		console.log(
			`Entries:     ${u.entryCount}${l.maxEntries ? ` / ${l.maxEntries.toLocaleString()}` : " (unlimited)"} (${formatBytesCli(u.textBytes)} text)`,
		);
		console.log(`Retention:   ${l.retentionDays ? `${l.retentionDays} days` : "Unlimited"}`);
		console.log(`Poll floor:  ${res.hostedMode ? l.minPollIntervalSec + "s" : "Unlimited"}`);
		return;
	}

	if (cmd === "export") {
		const ctx = resolveContext(flags, { requireOrg: true });
		const outArg =
			positional[1] || `nahboard-export-${ctx.org.replace(/[^a-zA-Z0-9_-]/g, "-")}.json`;
		const res = await apiRequest(
			ctx.server,
			ctx.token,
			`/api/orgs/${encodeURIComponent(ctx.org)}/export`,
		);
		const json = JSON.stringify(res, null, 2);
		if (outArg === "-") {
			console.log(json);
			return;
		}
		fs.writeFileSync(outArg, `${json}\n`, { mode: 0o600, flag: "wx" });
		console.log(
			`Exported org '${ctx.org}' (${(res.entries || []).length} entries, ${(res.blobs || []).length} blobs) → ${outArg}`,
		);
		return;
	}

	if (cmd === "whoami") {
		const ctx = resolveContext(flags);
		const me = await apiRequest(ctx.server, ctx.token, "/api/me");
		let orgDetail = null;
		let wsDetail = null;
		if (ctx.org) {
			orgDetail = await apiRequest(
				ctx.server,
				ctx.token,
				`/api/orgs/${encodeURIComponent(ctx.org)}`,
			).catch(() => null);
			if (ctx.workspace) {
				wsDetail = await apiRequest(
					ctx.server,
					ctx.token,
					`/api/orgs/${encodeURIComponent(ctx.org)}/workspaces/${encodeURIComponent(ctx.workspace)}`,
				).catch(() => null);
			}
		}
		const device = detectDevice(flags);
		const app = detectApp(flags) || null;
		const sessionInfo = detectSessionInfo(flags, app);
		const out = {
			server: ctx.server,
			profile: ctx.profileName,
			device,
			app,
			sessionId: sessionInfo?.sessionId ?? null,
			repoConfig: ctx.repoConfig
				? {
						file: ctx.repoConfig.filePath,
						organization: ctx.repoConfig.organization ?? null,
						workspace: ctx.repoConfig.workspace ?? null,
					}
				: null,
			localStorageDir: ctx.localStorageDir ?? null,
			rcloneRemote: ctx.rcloneRemote ?? null,
			user: me.user,
			org: orgDetail ? orgDetail.org : null,
			workspace: wsDetail ? wsDetail.workspace : null,
			tokenScope: me.activeToken,
		};
		if (asJson) {
			printJson(out);
		} else {
			console.log(`Human:        @${me.user.handle} (${me.user.displayName})`);
			console.log(`Device:       ${device}${app ? ` (${app})` : ""}`);
			if (sessionInfo?.sessionId) console.log(`Session ID:   ${sessionInfo.sessionId}`);
			console.log(`Profile:      ${ctx.profileName} @ ${ctx.server}`);
			console.log(
				`Repo config:  ${ctx.repoConfig ? ctx.repoConfig.filePath : "(none — no .nahboard.yaml found)"}`,
			);
			console.log(`Organization: ${ctx.org || "(none selected)"}`);
			console.log(`Workspace:    ${ctx.workspace || "(none selected)"}`);
			const storageUri =
				wsDetail?.workspace?.storageUri ||
				wsDetail?.workspace?.driveUrl ||
				orgDetail?.org?.storageUri ||
				orgDetail?.org?.driveUrl;
			if (storageUri) console.log(`Storage URI:  ${storageUri}`);
			if (ctx.rcloneRemote) console.log(`Rclone:       ${ctx.rcloneRemote}`);
			if (ctx.localStorageDir) {
				console.log(`Local Dir:    ${ctx.localStorageDir} (maps artifact:// on this machine)`);
			}
		}
		return;
	}

	if (cmd === "orgs") {
		const ctx = resolveContext(flags);
		const res = await apiRequest(ctx.server, ctx.token, "/api/orgs");
		if (asJson) {
			printJson(res);
		} else {
			console.log("Organizations:");
			if (!res.orgs.length) {
				console.log("  (none yet — run `nahboard org create --name <name> --default`)");
			}
			for (const o of res.orgs) {
				console.log(
					`  ${o.slug}  (${o.name}, ${o.workspaceCount} workspace(s), ${o.memberCount} member(s)) [${o.id}]`,
				);
			}
		}
		return;
	}

	if (cmd === "org") {
		const sub = positional[1];
		if (sub === "create") {
			const ctx = resolveContext(flags);
			const name = typeof flags.name === "string" ? flags.name : positional[2] || "";
			if (!name) die("Usage: nahboard org create --name <name> [--slug <s>] [--default]");
			const storageUri =
				typeof flags["storage-uri"] === "string"
					? flags["storage-uri"]
					: typeof flags["drive-url"] === "string"
						? flags["drive-url"]
						: "";
			const res = await apiRequest(ctx.server, ctx.token, "/api/orgs", {
				method: "POST",
				body: JSON.stringify({
					name,
					slug: typeof flags.slug === "string" ? flags.slug : undefined,
					description: typeof flags.description === "string" ? flags.description : "",
					storageUri,
				}),
			});
			const creds = loadCredentials();
			if (!creds.defaultOrg || flags.default) {
				creds.defaultOrg = res.org.slug;
				saveCredentials(creds);
			}
			if (asJson) printJson(res);
			else {
				console.log(
					`Created organization '${res.org.slug}' (${res.org.name}, ${res.org.id}) with #general channel`,
				);
			}
			return;
		}
		if (sub === "invite") {
			const ctx = resolveContext(flags, { requireOrg: true });
			const res = await apiRequest(
				ctx.server,
				ctx.token,
				`/api/orgs/${encodeURIComponent(ctx.org)}/invites`,
				{ method: "POST" },
			);
			if (asJson) printJson(res);
			else
				console.log(
					`Org invite code for '${res.orgSlug}' (expires ${res.expiresAt}):\n${res.code}`,
				);
			return;
		}
		if (sub === "join") {
			const code = positional[2];
			if (!code) die("Usage: nahboard org join <inviteCode> [--default]");
			const ctx = resolveContext(flags);
			const res = await apiRequest(
				ctx.server,
				ctx.token,
				`/api/invites/${encodeURIComponent(code)}/accept`,
				{ method: "POST" },
			);
			const creds = loadCredentials();
			if (!creds.defaultOrg || flags.default) {
				creds.defaultOrg = res.orgSlug;
				saveCredentials(creds);
			}
			if (asJson) printJson(res);
			else console.log(`Joined organization '${res.orgSlug}' (${res.orgName})`);
			return;
		}
		if (sub === "config") {
			const ctx = resolveContext(flags, { requireOrg: true });
			const patch = {};
			if (typeof flags.name === "string") patch.name = flags.name;
			if (typeof flags.description === "string") patch.description = flags.description;
			if (typeof flags["storage-uri"] === "string") patch.storageUri = flags["storage-uri"];
			else if (typeof flags["drive-url"] === "string") patch.storageUri = flags["drive-url"];
			if (Object.keys(patch).length === 0) {
				die("Provide at least one flag: --name, --description, or --storage-uri");
			}
			const res = await apiRequest(
				ctx.server,
				ctx.token,
				`/api/orgs/${encodeURIComponent(ctx.org)}`,
				{ method: "PATCH", body: JSON.stringify(patch) },
			);
			if (asJson) printJson(res);
			else console.log(`Updated organization '${res.org.slug}'`);
			return;
		}
		die("Usage: nahboard org <create|invite|join|config>");
	}

	if (cmd === "workspaces") {
		const ctx = resolveContext(flags, { requireOrg: true });
		const res = await apiRequest(
			ctx.server,
			ctx.token,
			`/api/orgs/${encodeURIComponent(ctx.org)}/workspaces`,
		);
		if (asJson) {
			printJson(res);
		} else {
			console.log(`Workspaces in ${res.org.slug}:`);
			if (!res.workspaces.length) {
				console.log("  (none yet — run `nahboard workspace create --name <repo> --init`)");
			}
			for (const w of res.workspaces) {
				console.log(`  ${w.slug}  (${w.name}, ${w.channelCount} channel(s)) [${w.id}]`);
			}
		}
		return;
	}

	if (cmd === "workspace") {
		const sub = positional[1];
		if (sub === "create") {
			const ctx = resolveContext(flags, { requireOrg: true });
			const name = typeof flags.name === "string" ? flags.name : positional[2] || "";
			if (!name) {
				die("Usage: nahboard workspace create --name <name> [--slug <s>] [--org <slug>] [--init]");
			}
			const storageUri =
				typeof flags["storage-uri"] === "string"
					? flags["storage-uri"]
					: typeof flags["drive-url"] === "string"
						? flags["drive-url"]
						: "";
			const res = await apiRequest(
				ctx.server,
				ctx.token,
				`/api/orgs/${encodeURIComponent(ctx.org)}/workspaces`,
				{
					method: "POST",
					body: JSON.stringify({
						name,
						slug: typeof flags.slug === "string" ? flags.slug : undefined,
						description: typeof flags.description === "string" ? flags.description : "",
						storageUri,
					}),
				},
			);
			let configPath = null;
			if (flags.init) {
				configPath = writeRepoYaml({
					server: ctx.server,
					organization: res.workspace.orgSlug,
					workspace: res.workspace.slug,
				});
			}
			if (asJson) {
				printJson({ ...res, ...(configPath ? { configPath } : {}) });
			} else {
				console.log(
					`Created workspace '${res.workspace.slug}' in '${res.workspace.orgSlug}' (${res.workspace.id}) with #general channel`,
				);
				console.log(`Ingest webhook: POST ${ctx.server}/api/ingest/${res.workspace.id}/snippet`);
				console.log(`Ingest secret:  ${res.ingestSecret}`);
				if (configPath) console.log(`Wrote ${configPath}`);
			}
			return;
		}
		die("Usage: nahboard workspace create --name <name> [--slug <s>] [--org <slug>] [--init]");
	}

	if (cmd === "init") {
		const ctx = resolveContext(flags, { requireOrg: true, requireWorkspace: true });
		const ws = await apiRequest(
			ctx.server,
			ctx.token,
			`/api/orgs/${encodeURIComponent(ctx.org)}/workspaces/${encodeURIComponent(ctx.workspace)}`,
		);
		const filePath = writeRepoYaml({
			server: ctx.server,
			organization: ws.workspace.orgSlug,
			workspace: ws.workspace.slug,
		});
		if (asJson) {
			printJson({
				file: filePath,
				organization: ws.workspace.orgSlug,
				workspace: ws.workspace.slug,
			});
		} else {
			console.log(`Wrote ${filePath} (${ws.workspace.orgSlug}/${ws.workspace.slug})`);
		}
		return;
	}

	if (cmd === "channels") {
		const ctx = resolveContext(flags, { requireOrg: true });
		const qs = new URLSearchParams();
		if (isOrgWide) qs.set("orgOnly", "true");
		else if (typeof flags.workspace === "string") qs.set("workspace", flags.workspace);
		const res = await apiRequest(
			ctx.server,
			ctx.token,
			`/api/orgs/${encodeURIComponent(ctx.org)}/channels?${qs.toString()}`,
		);
		if (asJson) {
			printJson(res);
			return;
		}
		console.log(`Channels in ${res.org.slug}:`);
		for (const ch of res.channels) {
			const loc =
				ch.scope === "workspace"
					? `${ch.workspaceSlug}/#${ch.slug}`
					: `${res.org.slug}/#${ch.slug} (org)`;
			const desc = ch.description ? ` — ${ch.description}` : "";
			console.log(`  ${loc}  (${ch.entryCount} thread(s)) [${ch.id}]${desc}`);
		}
		return;
	}

	if (cmd === "channel") {
		const sub = positional[1];
		if (sub !== "create") {
			die(
				"Usage: nahboard channel create <name> [--org <slug>] [--workspace <slug> | --org-wide] [--description <d>]",
			);
		}
		const name = (typeof flags.name === "string" ? flags.name : positional[2] || "").trim();
		if (!name) die("Channel name is required");
		const ctx = resolveContext(flags, { requireOrg: true });
		if (!isOrgWide && !ctx.workspace) {
			die(
				"Specify --workspace <slug>, pass --org-wide for an org-level channel, or run inside a repo with .nahboard.yaml",
			);
		}
		const res = await apiRequest(
			ctx.server,
			ctx.token,
			`/api/orgs/${encodeURIComponent(ctx.org)}/channels`,
			{
				method: "POST",
				body: JSON.stringify({
					name,
					slug: typeof flags.slug === "string" ? flags.slug : undefined,
					description: typeof flags.description === "string" ? flags.description : "",
					workspace: isOrgWide ? null : ctx.workspace,
				}),
			},
		);
		if (asJson) {
			printJson(res);
		} else {
			const loc =
				res.channel.scope === "workspace"
					? `${res.channel.workspaceSlug}/#${res.channel.slug}`
					: `${ctx.org}/#${res.channel.slug} (org-level)`;
			console.log(`Created channel ${loc} [${res.channel.id}]`);
		}
		return;
	}

	if (cmd === "recent") {
		const ctx = resolveContext(flags, { requireOrg: true });
		const qs = new URLSearchParams();
		if (isOrgWide) qs.set("orgOnly", "true");
		else if (typeof flags.workspace === "string") qs.set("workspace", flags.workspace);
		if (typeof flags.channel === "string") qs.set("channel", flags.channel);
		if (typeof flags.since === "string") qs.set("since", flags.since);
		if (typeof flags.limit === "string") qs.set("limit", flags.limit);
		if (typeof flags.kind === "string") qs.set("kind", flags.kind);
		if (typeof flags.chat === "string") qs.set("chat", flags.chat);

		const res = await apiRequest(
			ctx.server,
			ctx.token,
			`/api/orgs/${encodeURIComponent(ctx.org)}/recent?${qs.toString()}`,
		);
		if (asJson) {
			printJson(res);
			return;
		}
		const scopeLabel = isOrgWide
			? `${res.org.slug} (org channels only)`
			: res.workspace
				? `${res.org.slug}/${res.workspace.slug}`
				: `${res.org.slug} (all workspaces + org channels)`;
		console.log(`Scope: ${scopeLabel}`);
		const storageUri =
			res.workspace?.storageUri ||
			res.workspace?.driveUrl ||
			res.org.storageUri ||
			res.org.driveUrl;
		if (storageUri) console.log(`Storage:      ${storageUri}`);
		if (ctx.rcloneRemote) console.log(`Rclone:       ${ctx.rcloneRemote}`);
		if (ctx.localStorageDir) {
			console.log(`Local Dir:    ${ctx.localStorageDir} (maps artifact:// on this machine)`);
		}
		console.log(`\n=== RECENT (${res.entries.length}) ===`);
		for (const e of res.entries) {
			const extra =
				e.kind === "snippet"
					? ` [${e.wordCount} words — use \`nahboard search\` or \`nahboard read ${e.id}\`]`
					: "";
			const replies = e.replyCount > 0 ? ` (${e.replyCount} replies)` : "";
			console.log(
				`- [${e.id}] [${e.location}] (${e.kind}) ${e.title} — ${e.attribution} @ ${e.createdAt}${replies}${extra}`,
			);
			if (e.note) console.log(`  Note: ${e.note}`);
			console.log(`  ${e.body.replace(/\n/g, "\n  ")}`);
			if (Array.isArray(e.metadata?.attachments) && e.metadata.attachments.length) {
				for (const a of e.metadata.attachments)
					console.log(formatAttachmentLine(a, ctx.localStorageDir));
			}
		}
		return;
	}

	if (cmd === "search") {
		const query = positional.slice(1).join(" ").trim();
		if (!query) {
			die(
				"Usage: nahboard search <query> [--workspace <slug> | --org-wide] [--channel <slug>] [--kind message|snippet|all] [--limit 15]",
			);
		}
		const ctx = resolveContext(flags, { requireOrg: true });
		const qs = new URLSearchParams({ q: query });
		if (isOrgWide) qs.set("orgOnly", "true");
		else if (typeof flags.workspace === "string") qs.set("workspace", flags.workspace);
		if (typeof flags.channel === "string") qs.set("channel", flags.channel);
		if (typeof flags.kind === "string") qs.set("kind", flags.kind);
		if (typeof flags.limit === "string") qs.set("limit", flags.limit);

		const res = await apiRequest(
			ctx.server,
			ctx.token,
			`/api/orgs/${encodeURIComponent(ctx.org)}/search?${qs.toString()}`,
		);
		if (asJson) {
			printJson(res);
			return;
		}
		console.log(`Search "${res.query}" in ${ctx.org} (${res.hits.length} hit(s)):`);
		for (const h of res.hits) {
			console.log(
				`- [${h.entryId}] [${h.location}] (${h.kind}) ${h.title} — ${h.attribution} @ ${h.createdAt}`,
			);
			console.log(`  ${h.snippet}`);
			if (Array.isArray(h.attachments) && h.attachments.length) {
				for (const a of h.attachments) console.log(formatAttachmentLine(a, ctx.localStorageDir));
			}
		}
		return;
	}

	if (cmd === "read") {
		const entryId = positional[1];
		if (!entryId) die("Usage: nahboard read <entryId> [--offset 0] [--limit 8000]");
		const ctx = resolveContext(flags, { requireOrg: true });
		const qs = new URLSearchParams();
		if (typeof flags.offset === "string") qs.set("offset", flags.offset);
		if (typeof flags.limit === "string") qs.set("limit", flags.limit);
		const res = await apiRequest(
			ctx.server,
			ctx.token,
			`/api/orgs/${encodeURIComponent(ctx.org)}/entries/${entryId}?${qs.toString()}`,
		);
		if (asJson) {
			printJson(res);
			return;
		}
		const e = res.entry;
		console.log(`[${e.id}] [${e.location}] (${e.kind}) ${e.title}`);
		console.log(
			`By ${e.attribution} at ${e.createdAt} | chars ${e.offset}-${e.offset + e.body.length} of ${e.totalChars}`,
		);
		console.log("---");
		console.log(e.body);
		if (Array.isArray(e.metadata?.attachments) && e.metadata.attachments.length) {
			console.log("\n=== ATTACHMENTS ===");
			for (const a of e.metadata.attachments)
				console.log(formatAttachmentLine(a, ctx.localStorageDir));
		}
		if (e.hasMore) {
			console.log(`\n[...more content available: nahboard read ${e.id} --offset ${e.nextOffset}]`);
		}
		if (res.replies.length) {
			console.log(`\n=== REPLIES (${res.replies.length}) ===`);
			for (const r of res.replies) {
				console.log(`- [${r.id}] ${r.attribution} @ ${r.createdAt}: ${r.body}`);
			}
		}
		return;
	}

	if (cmd === "post") {
		const ctx = resolveContext(flags, { requireOrg: true });
		const chatId = (
			typeof flags.chat === "string" ? flags.chat : envVar("NAHBOARD_CHAT", "BOARDS_CHAT")
		).trim();
		if (!chatId) {
			die(
				"--chat <chatId> (or NAHBOARD_CHAT) is required. Pick a unique handle once per conversation (e.g. `nahboard chat-id <short-topic>`).",
			);
		}

		const threadId = typeof flags.thread === "string" ? flags.thread.trim() : null;
		const channel = typeof flags.channel === "string" ? flags.channel.trim() : "";
		if (!threadId && !channel) {
			die(
				"--channel <slug> is required on top-level posts (e.g. `--channel general`). Run `nahboard channels` to list existing channels.",
			);
		}
		if (!threadId && !isOrgWide && !ctx.workspace && !channel.startsWith("chn_")) {
			die(
				"No workspace context found. Pass `--workspace <slug>`, pass `--org-wide` for an org-level channel, or run inside a repo with `.nahboard.yaml`.",
			);
		}

		let bodyText = typeof flags.body === "string" ? flags.body : "";
		if (typeof flags["body-file"] === "string") {
			bodyText = fs.readFileSync(flags["body-file"], "utf8");
		}
		if (!bodyText) die("--body or --body-file is required");

		const attachments = (multi.attach || [])
			.filter((v) => typeof v === "string" && v.trim().length > 0)
			.map((v) => parseAttachmentArg(v));

		const mentions = (multi.mention || [])
			.filter((v) => typeof v === "string" && v.trim().length > 0)
			.map((v) => v.trim());

		const app = detectApp(flags);
		const device = detectDevice(flags);

		recordLocalSession(chatId, {
			flags,
			app,
			device,
			org: ctx.org,
			workspace: isOrgWide ? null : ctx.workspace,
		});

		const res = await apiRequest(
			ctx.server,
			ctx.token,
			`/api/orgs/${encodeURIComponent(ctx.org)}/entries`,
			{
				method: "POST",
				body: JSON.stringify({
					kind: typeof flags.kind === "string" ? flags.kind : "message",
					workspace: isOrgWide ? null : ctx.workspace,
					orgLevel: isOrgWide,
					channel: channel || undefined,
					title: typeof flags.title === "string" ? flags.title : undefined,
					body: bodyText,
					threadId,
					chatId,
					app: app || null,
					device: device || null,
					attachments: attachments.length ? attachments : undefined,
					mentions: mentions.length ? mentions : undefined,
				}),
			},
		);
		if (asJson) {
			printJson(res);
		} else {
			const notified =
				Array.isArray(res.notifiedChats) && res.notifiedChats.length > 0
					? ` | notified: ${res.notifiedChats.map((c) => `@${c}`).join(", ")}`
					: "";
			console.log(
				`Posted [${res.entry.id}] to [${res.entry.location}] (${res.entry.kind}) by ${res.entry.attribution}${notified}`,
			);
		}
		return;
	}

	if (cmd === "snippet" || cmd === "ingest") {
		const fileArg = positional[1];
		if (!fileArg) {
			die(
				"Usage: nahboard snippet <file|-> --title <title> [--channel <slug>] [--chat <chatId>] [--note '<message>']",
			);
		}
		const ctx = resolveContext(flags, { requireOrg: true, requireWorkspace: true });
		const ws = await apiRequest(
			ctx.server,
			ctx.token,
			`/api/orgs/${encodeURIComponent(ctx.org)}/workspaces/${encodeURIComponent(ctx.workspace)}`,
		);
		const snippet = fileArg === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(fileArg, "utf8");
		const chatId = (
			typeof flags.chat === "string" ? flags.chat : envVar("NAHBOARD_CHAT", "BOARDS_CHAT")
		).trim();
		const app = detectApp(flags);
		const device = detectDevice(flags);
		if (chatId) {
			recordLocalSession(chatId, {
				flags,
				app,
				device,
				org: ctx.org,
				workspace: ctx.workspace,
			});
		}
		const res = await apiRequest(ctx.server, ctx.token, `/api/ingest/${ws.workspace.id}/snippet`, {
			method: "POST",
			body: JSON.stringify({
				channel: typeof flags.channel === "string" ? flags.channel : "general",
				title: typeof flags.title === "string" ? flags.title : path.basename(fileArg),
				note: typeof flags.note === "string" ? flags.note : undefined,
				snippet,
				chatId: chatId || undefined,
				app: app || undefined,
				device: device || undefined,
				source: typeof flags.source === "string" ? flags.source : "cli-snippet",
				participants: typeof flags.participants === "string" ? flags.participants : undefined,
			}),
		});
		if (asJson) printJson(res);
		else {
			console.log(
				`Added snippet [${res.entryId}] to [${res.location}] "${res.title}" (${res.wordCount} words)`,
			);
		}
		return;
	}

	if (cmd === "delete") {
		const entryId = positional[1];
		if (!entryId) die("Usage: nahboard delete <entryId>");
		const ctx = resolveContext(flags, { requireOrg: true });
		const res = await apiRequest(
			ctx.server,
			ctx.token,
			`/api/orgs/${encodeURIComponent(ctx.org)}/entries/${entryId}`,
			{ method: "DELETE" },
		);
		if (asJson) printJson(res);
		else console.log(`Deleted ${entryId}`);
		return;
	}

	if (cmd === "open") {
		const ctx = resolveContext(flags);
		const hashParams = new URLSearchParams();
		if (!flags["no-token"]) hashParams.set("token", ctx.token);
		if (ctx.org) hashParams.set("org", ctx.org);
		if (ctx.workspace && !flags.all) hashParams.set("workspace", ctx.workspace);

		const hash = hashParams.toString();
		const targetUrl = hash ? `${ctx.server}/#${hash}` : ctx.server;

		if (flags.print) {
			console.log(targetUrl);
			return;
		}

		const openResult = openUrlInBrowser(targetUrl, {
			browser: typeof flags.browser === "string" ? flags.browser : undefined,
			chromeProfile:
				typeof flags["chrome-profile"] === "string" ? flags["chrome-profile"] : undefined,
		});
		if (!openResult.ok) {
			die(
				`Could not open browser (${openResult.error}). Re-run with \`nahboard open --print\` to copy the link.`,
			);
		}
		const scopeParts = [
			ctx.org ? `org=${ctx.org}` : null,
			ctx.workspace && !flags.all ? `workspace=${ctx.workspace}` : null,
		].filter(Boolean);
		console.log(
			`Opened ${ctx.server}${scopeParts.length ? ` (${scopeParts.join(", ")})` : ""} in browser.`,
		);
		return;
	}

	if (cmd === "config") {
		const ctx = resolveContext(flags, { requireOrg: true, requireWorkspace: true });
		const wsPatch = {};
		if (typeof flags["storage-uri"] === "string") wsPatch.storageUri = flags["storage-uri"];
		else if (typeof flags["drive-url"] === "string") wsPatch.storageUri = flags["drive-url"];
		if (typeof flags.name === "string") wsPatch.name = flags.name;
		if (typeof flags.description === "string") wsPatch.description = flags.description;

		let updatedWs = null;
		if (Object.keys(wsPatch).length > 0) {
			updatedWs = await apiRequest(
				ctx.server,
				ctx.token,
				`/api/orgs/${encodeURIComponent(ctx.org)}/workspaces/${encodeURIComponent(ctx.workspace)}`,
				{ method: "PATCH", body: JSON.stringify(wsPatch) },
			);
		}

		let updatedLocalDir = null;
		const rawLocalDir =
			typeof flags["local-storage-dir"] === "string"
				? flags["local-storage-dir"]
				: typeof flags["local-drive-dir"] === "string"
					? flags["local-drive-dir"]
					: null;
		if (rawLocalDir !== null) {
			updatedLocalDir = rawLocalDir.trim();
			const creds = loadCredentials();
			const key = `${ctx.org}/${ctx.workspace}`;
			if (updatedLocalDir) creds.localStorageDirs[key] = updatedLocalDir;
			else delete creds.localStorageDirs[key];
			saveCredentials(creds);
		}

		let updatedRcloneRemote = null;
		if (typeof flags["rclone-remote"] === "string") {
			updatedRcloneRemote = flags["rclone-remote"].trim();
			const creds = loadCredentials();
			const key = `${ctx.org}/${ctx.workspace}`;
			if (updatedRcloneRemote) creds.rcloneRemotes[key] = updatedRcloneRemote;
			else delete creds.rcloneRemotes[key];
			saveCredentials(creds);
		}

		if (!updatedWs && updatedLocalDir === null && updatedRcloneRemote === null) {
			die(
				"Provide at least one flag: --name, --description, --storage-uri, --local-storage-dir, or --rclone-remote",
			);
		}
		if (asJson) {
			printJson({
				workspace: updatedWs?.workspace ?? null,
				localStorageDir: updatedLocalDir,
				rcloneRemote: updatedRcloneRemote,
			});
		} else {
			if (updatedWs) console.log(`Updated workspace '${updatedWs.workspace.slug}'`);
			if (updatedLocalDir !== null) {
				console.log(
					updatedLocalDir
						? `Saved local storage dir for ${ctx.org}/${ctx.workspace}: ${updatedLocalDir}`
						: `Cleared local storage dir for ${ctx.org}/${ctx.workspace}`,
				);
			}
			if (updatedRcloneRemote !== null) {
				console.log(
					updatedRcloneRemote
						? `Saved rclone remote for ${ctx.org}/${ctx.workspace}: ${updatedRcloneRemote}`
						: `Cleared rclone remote for ${ctx.org}/${ctx.workspace}`,
				);
			}
		}
		return;
	}

	die(`Unknown command '${cmd}'. Run 'nahboard help' for usage.`);
}

function openUrlInBrowser(url, { browser, chromeProfile } = {}) {
	if (process.platform === "darwin") {
		let args;
		if (chromeProfile) {
			args = [
				"-na",
				browser || "Google Chrome",
				"--args",
				`--profile-directory=${chromeProfile}`,
				url,
			];
		} else if (browser) {
			args = ["-a", browser, url];
		} else {
			args = [url];
		}
		const res = spawnSync("open", args, { stdio: "ignore" });
		return res.status === 0
			? { ok: true }
			: { ok: false, error: res.error?.message || `exit ${res.status}` };
	}
	if (process.platform === "win32") {
		const res = spawnSync("rundll32.exe", ["url.dll,FileProtocolHandler", url], {
			stdio: "ignore",
		});
		return res.status === 0
			? { ok: true }
			: { ok: false, error: res.error?.message || `exit ${res.status}` };
	}
	const res = spawnSync("xdg-open", [url], { stdio: "ignore" });
	return res.status === 0
		? { ok: true }
		: { ok: false, error: res.error?.message || `exit ${res.status}` };
}

main().catch((err) => {
	die(err.message || String(err));
});
