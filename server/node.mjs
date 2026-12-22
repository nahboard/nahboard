#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { lookup } from "node:dns";
import { Readable } from "node:stream";
import { isPrivateHost } from "../src/lib/notifiers.ts";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/app.ts";
import { parseMaxBlobBytes } from "../src/lib/storage.ts";
import { createLocalBlobStore } from "./local-blobs.mjs";
import { applyMigrationsDir, createNodeSqliteDb } from "./sqlite.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

// Validate the address used by the actual socket. Never resolve a second time or follow redirects.
export function publicNotifierRequest(url, init) {
	return new Promise((resolve, reject) => {
		const req = https.request(
			url,
			{
				method: "POST",
				headers: init.headers,
				signal: init.signal,
				agent: false,
				lookup(host, options, callback) {
					lookup(host, { ...options, all: true }, (err, addresses) => {
						if (err) return callback(err);
						const safe = addresses.filter(({ address }) => !isPrivateHost(address));
						if (!safe.length) return callback(new Error("No public notifier address"));
						if (options.all) callback(null, safe);
						else callback(null, safe[0].address, safe[0].family);
					});
				},
			},
			(res) => {
				const status = res.statusCode;
				res.destroy();
				resolve({ status, ok: status >= 200 && status < 300 });
			},
		);
		req.on("error", reject);
		req.end(init.body);
	});
}

export function createNodeServer(config = {}) {
	const env = { ...process.env, ...config.env, notifierFetch: publicNotifierRequest };
	const dbPath =
		config.dbPath ?? env.NAHBOARD_DB_PATH ?? path.join(repoRoot, "data", "nahboard.sqlite");
	const migrationsDir = config.migrationsDir ?? path.join(repoRoot, "migrations");

	const db = createNodeSqliteDb(dbPath);
	const applied = applyMigrationsDir(db, migrationsDir);

	let blobStore = config.blobStore;
	const driver = (env.STORAGE_DRIVER ?? "").trim().toLowerCase();
	if (!blobStore && driver === "local") {
		const blobDir = env.STORAGE_LOCAL_DIR || path.join(repoRoot, "data", "blobs");
		blobStore = createLocalBlobStore(blobDir, parseMaxBlobBytes(env.STORAGE_MAX_BYTES));
	}

	const cliScript = fs.readFileSync(path.join(repoRoot, "cli", "nahboard.mjs"), "utf8");
	const skillMd = fs.readFileSync(path.join(repoRoot, "skills", "nahboard", "SKILL.md"), "utf8");

	const app = createApp({
		db,
		blobStore,
		env,
		cliScript,
		skillMd,
	});

	const server = http.createServer(async (req, res) => {
		try {
			const host = req.headers.host || "127.0.0.1";
			const proto = req.headers["x-forwarded-proto"] || "http";
			const url = `${proto}://${host}${req.url || "/"}`;

			const headers = new Headers();
			for (const [key, value] of Object.entries(req.headers)) {
				if (value === undefined) continue;
				if (Array.isArray(value)) {
					for (const v of value) headers.append(key, v);
				} else {
					headers.set(key, value);
				}
			}

			const method = req.method || "GET";
			const body = method === "GET" || method === "HEAD" ? undefined : Readable.toWeb(req);

			const webReq = new Request(url, { method, headers, body, duplex: "half" });
			const webRes = await app.fetch(webReq, env);

			res.statusCode = webRes.status;
			webRes.headers.forEach((val, key) => {
				res.setHeader(key, val);
			});

			const outBuf = Buffer.from(await webRes.arrayBuffer());
			res.end(outBuf);
		} catch {
			res.statusCode = 500;
			res.setHeader("Content-Type", "application/json");
			res.end(JSON.stringify({ error: "Internal server error" }));
		}
	});

	return {
		app,
		db,
		server,
		appliedMigrations: applied,
		close() {
			return new Promise((resolve) => {
				server.close(() => {
					db.close();
					resolve();
				});
				server.closeAllConnections?.();
			});
		},
	};
}

const isDirectRun =
	process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
	const host = process.env.HOST || "0.0.0.0";
	const port = Number(process.env.PORT || 8787);
	const instance = createNodeServer();
	instance.server.listen(port, host, () => {
		console.log(
			JSON.stringify({
				ts: new Date().toISOString(),
				level: "info",
				event: "server.started",
				runtime: "node-sqlite",
				url: `http://${host}:${port}`,
				dbPath: process.env.NAHBOARD_DB_PATH || "./data/nahboard.sqlite",
				storageDriver: (process.env.STORAGE_DRIVER || "none").toLowerCase(),
				appliedMigrations: instance.appliedMigrations.length,
			}),
		);
	});

	for (const sig of ["SIGINT", "SIGTERM"]) {
		process.on(sig, () => {
			void instance.close().then(() => process.exit(0));
		});
	}
}
