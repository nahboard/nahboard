import type {
	EntryDetailResponse,
	MeResponse,
	OrgDetailResponse,
	OrgsResponse,
	PingCountsResponse,
	PingDetailResponse,
	PingReplyResponse,
	PingsResponse,
	PushDevicesResponse,
	RecentEntriesResponse,
	RegisterDeviceResponse,
	SearchResponse,
	TestPushResponse,
} from "./types";

export class BoardsApiError extends Error {
	status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

export class BoardsClient {
	readonly serverUrl: string;
	readonly token: string;

	constructor(serverUrl: string, token: string) {
		this.serverUrl = serverUrl.trim().replace(/\/+$/, "");
		this.token = token.trim();
	}

	private async request<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
		const res = await fetch(`${this.serverUrl}${path}`, {
			method: init?.method ?? "GET",
			headers: {
				Authorization: `Bearer ${this.token}`,
				Accept: "application/json",
				...(init?.body !== undefined ? { "Content-Type": "application/json" } : {}),
			},
			body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
		});
		const text = await res.text();
		let parsed: any = null;
		try {
			parsed = text ? JSON.parse(text) : null;
		} catch {
			parsed = null;
		}
		if (!res.ok) {
			throw new BoardsApiError(res.status, parsed?.error ?? (text || `HTTP ${res.status}`));
		}
		return parsed as T;
	}

	fetchMe(): Promise<MeResponse> {
		return this.request("/api/me");
	}

	fetchOrgs(): Promise<OrgsResponse> {
		return this.request("/api/orgs");
	}

	fetchOrgDetail(orgSlug: string): Promise<OrgDetailResponse> {
		return this.request(`/api/orgs/${encodeURIComponent(orgSlug)}`);
	}

	fetchRecent(
		orgSlug: string,
		opts?: { channelId?: string; workspaceSlug?: string; orgOnly?: boolean; limit?: number },
	): Promise<RecentEntriesResponse> {
		const params = new URLSearchParams({ limit: String(opts?.limit ?? 50) });
		if (opts?.channelId) params.set("channel", opts.channelId);
		if (opts?.orgOnly) params.set("orgOnly", "true");
		else if (opts?.workspaceSlug) params.set("workspace", opts.workspaceSlug);
		return this.request(`/api/orgs/${encodeURIComponent(orgSlug)}/recent?${params.toString()}`);
	}

	fetchEntryDetail(orgSlug: string, entryId: string): Promise<EntryDetailResponse> {
		return this.request(
			`/api/orgs/${encodeURIComponent(orgSlug)}/entries/${encodeURIComponent(entryId)}?limit=40000`,
		);
	}

	searchEntries(orgSlug: string, query: string, limit = 25): Promise<SearchResponse> {
		const params = new URLSearchParams({ q: query, limit: String(limit) });
		return this.request(`/api/orgs/${encodeURIComponent(orgSlug)}/search?${params.toString()}`);
	}

	postEntry(
		orgSlug: string,
		input: {
			channelId?: string;
			threadId?: string;
			title?: string;
			body: string;
			chatId: string;
			app: string;
			device: string;
		},
	) {
		return this.request(`/api/orgs/${encodeURIComponent(orgSlug)}/entries`, {
			method: "POST",
			body: {
				...(input.channelId ? { channel: input.channelId } : {}),
				...(input.threadId ? { threadId: input.threadId } : {}),
				...(input.title?.trim() ? { title: input.title.trim() } : {}),
				body: input.body,
				chatId: input.chatId,
				app: input.app,
				device: input.device,
			},
		});
	}

	fetchPings(
		scope: "incoming" | "outgoing" = "incoming",
		status = "all",
		limit = 50,
	): Promise<PingsResponse> {
		return this.request(`/api/pings?scope=${scope}&status=${status}&limit=${limit}`);
	}

	fetchPingDetail(pingId: string): Promise<PingDetailResponse> {
		return this.request(`/api/pings/${encodeURIComponent(pingId)}`);
	}

	markPingRead(pingId: string): Promise<PingCountsResponse> {
		return this.request(`/api/pings/${encodeURIComponent(pingId)}/read`, { method: "POST" });
	}

	replyToPing(
		pingId: string,
		body: string,
		app: string,
		device: string,
	): Promise<PingReplyResponse> {
		return this.request(`/api/pings/${encodeURIComponent(pingId)}/reply`, {
			method: "POST",
			body: { body, app, device },
		});
	}

	resolvePing(pingId: string): Promise<PingCountsResponse> {
		return this.request(`/api/pings/${encodeURIComponent(pingId)}/resolve`, { method: "POST" });
	}

	reopenPing(pingId: string): Promise<PingCountsResponse> {
		return this.request(`/api/pings/${encodeURIComponent(pingId)}/reopen`, { method: "POST" });
	}

	registerPushDevice(input: {
		deviceToken: string;
		environment: "sandbox" | "production";
		bundleId: string;
		deviceName: string;
	}): Promise<RegisterDeviceResponse> {
		return this.request("/api/push/devices", { method: "POST", body: input });
	}

	listPushDevices(): Promise<PushDevicesResponse> {
		return this.request("/api/push/devices");
	}

	unregisterPushDevice(deviceToken: string): Promise<{ ok: boolean }> {
		return this.request(`/api/push/devices/${encodeURIComponent(deviceToken)}`, {
			method: "DELETE",
		});
	}

	sendTestPush(): Promise<TestPushResponse> {
		return this.request("/api/push/test", { method: "POST", body: {} });
	}
}
