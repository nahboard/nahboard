import React, {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { AppState, Platform } from "react-native";
import * as Linking from "expo-linking";
import * as Notifications from "expo-notifications";
import { BoardsClient } from "./api";
import {
	BUNDLE_ID,
	checkForDesktopUpdates,
	clearCredentials,
	configureForegroundNotifications,
	DEFAULT_SERVER_URL,
	getClientAppTag,
	getDesktopInfo,
	getDeviceName,
	installDesktopUpdate,
	isDesktopTauri,
	loadSavedCredentials,
	notifyDesktopLocal,
	registerIosPush,
	saveCredentials,
	subscribeMacosApnsEvents,
	syncBadgeCount,
	triggerMacosApnsRegistration,
	type DesktopInfo,
	type UpdateStatus,
} from "./platform";
import type { OrgDetailResponse, OrgItem, PingItem, PushDevice, UserProfile } from "./types";

configureForegroundNotifications();

interface AppContextValue {
	ready: boolean;
	serverUrl: string;
	token: string;
	user: UserProfile | null;
	client: BoardsClient | null;
	isSignedIn: boolean;
	isConnecting: boolean;
	errorMessage: string | null;

	incomingPings: PingItem[];
	outgoingPings: PingItem[];
	openCount: number;
	unreadCount: number;
	isLoadingPings: boolean;
	pendingPingId: string | null;
	clearPendingPingId: () => void;

	orgs: OrgItem[];
	selectedOrgSlug: string;
	orgDetail: OrgDetailResponse | null;
	isLoadingHierarchy: boolean;

	pushRegistered: boolean;
	pushStatusDetail: string;
	pushDevices: PushDevice[];
	serverApnsConfigured: boolean | null;
	testPushResult: string | null;

	desktopInfo: DesktopInfo | null;
	updateStatus: UpdateStatus | null;
	isCheckingUpdate: boolean;
	isInstallingUpdate: boolean;
	updateError: string | null;

	connect: (serverUrl: string, token: string, persist?: boolean) => Promise<void>;
	signOut: () => Promise<void>;
	refreshPings: (silent?: boolean) => Promise<void>;
	refreshHierarchy: () => Promise<void>;
	selectOrg: (slug: string) => Promise<void>;
	markPingRead: (ping: PingItem) => Promise<void>;
	resolvePing: (ping: PingItem) => Promise<void>;
	reopenPing: (ping: PingItem) => Promise<void>;
	replyToPing: (pingId: string, body: string) => Promise<{ notifiedChats: string[] }>;
	enablePushNotifications: () => Promise<void>;
	refreshPushDevices: () => Promise<void>;
	sendTestPush: () => Promise<void>;
	checkForUpdates: () => Promise<void>;
	installUpdate: () => Promise<void>;
}

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: React.ReactNode }) {
	const [ready, setReady] = useState(false);
	const [serverUrl, setServerUrl] = useState(DEFAULT_SERVER_URL);
	const [token, setToken] = useState("");
	const [user, setUser] = useState<UserProfile | null>(null);
	const [isConnecting, setIsConnecting] = useState(false);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);

	const [incomingPings, setIncomingPings] = useState<PingItem[]>([]);
	const [outgoingPings, setOutgoingPings] = useState<PingItem[]>([]);
	const [openCount, setOpenCount] = useState(0);
	const [unreadCount, setUnreadCount] = useState(0);
	const [isLoadingPings, setIsLoadingPings] = useState(false);
	const [pendingPingId, setPendingPingId] = useState<string | null>(null);

	const [orgs, setOrgs] = useState<OrgItem[]>([]);
	const [selectedOrgSlug, setSelectedOrgSlug] = useState("");
	const [orgDetail, setOrgDetail] = useState<OrgDetailResponse | null>(null);
	const [isLoadingHierarchy, setIsLoadingHierarchy] = useState(false);

	const [pushRegistered, setPushRegistered] = useState(false);
	const [pushStatusDetail, setPushStatusDetail] = useState("Checking notifications…");
	const [pushDevices, setPushDevices] = useState<PushDevice[]>([]);
	const [serverApnsConfigured, setServerApnsConfigured] = useState<boolean | null>(null);
	const [testPushResult, setTestPushResult] = useState<string | null>(null);
	const activeDeviceTokenRef = useRef<string | null>(null);
	const seenOpenPingIdsRef = useRef<Set<string>>(new Set());
	const initializedPingPollRef = useRef(false);

	const [desktopInfo, setDesktopInfo] = useState<DesktopInfo | null>(null);
	const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null);
	const [isCheckingUpdate, setIsCheckingUpdate] = useState(false);
	const [isInstallingUpdate, setIsInstallingUpdate] = useState(false);
	const [updateError, setUpdateError] = useState<string | null>(null);

	const client = useMemo(
		() => (token && serverUrl ? new BoardsClient(serverUrl, token) : null),
		[serverUrl, token],
	);
	const clientRef = useRef<BoardsClient | null>(null);
	clientRef.current = client;

	const isSignedIn = Boolean(user && token);

	const refreshPushDevices = useCallback(async (overrideClient?: BoardsClient) => {
		const active = overrideClient ?? clientRef.current;
		if (!active) return;
		try {
			const res = await active.listPushDevices();
			setPushDevices(res.devices);
			setServerApnsConfigured(res.apnsConfigured);
		} catch {
			// Non-fatal
		}
	}, []);

	const refreshPings = useCallback(async (silent = false, overrideClient?: BoardsClient) => {
		const active = overrideClient ?? clientRef.current;
		if (!active) return;
		if (!silent) setIsLoadingPings(true);
		try {
			const [inc, out] = await Promise.all([
				active.fetchPings("incoming", "all"),
				active.fetchPings("outgoing", "all"),
			]);

			// On macOS desktop, fire a local notification for newly observed open pings as a zero-gap fallback.
			if (isDesktopTauri()) {
				const currentOpenIds = new Set(
					inc.pings.filter((p) => p.status === "open").map((p) => p.id),
				);
				if (initializedPingPollRef.current) {
					for (const ping of inc.pings) {
						if (ping.status === "open" && !seenOpenPingIdsRef.current.has(ping.id)) {
							void notifyDesktopLocal(ping.title, `${ping.sender.chatId}: ${ping.body}`);
						}
					}
				}
				seenOpenPingIdsRef.current = currentOpenIds;
				initializedPingPollRef.current = true;
			}

			setIncomingPings(inc.pings);
			setOutgoingPings(out.pings);
			setOpenCount(inc.openCount);
			setUnreadCount(inc.unreadCount);
			setErrorMessage(null);
			void syncBadgeCount(inc.openCount);
		} catch (err) {
			if (!silent) {
				setErrorMessage(err instanceof Error ? err.message : String(err));
			}
		} finally {
			if (!silent) setIsLoadingPings(false);
		}
	}, []);

	const refreshHierarchy = useCallback(
		async (overrideClient?: BoardsClient, targetOrg?: string) => {
			const active = overrideClient ?? clientRef.current;
			if (!active) return;
			setIsLoadingHierarchy(true);
			try {
				const orgsRes = await active.fetchOrgs();
				setOrgs(orgsRes.orgs);
				const slug = targetOrg || selectedOrgSlug || orgsRes.orgs[0]?.slug || "";
				if (slug) {
					setSelectedOrgSlug(slug);
					const detail = await active.fetchOrgDetail(slug);
					setOrgDetail(detail);
				}
			} catch (err) {
				setErrorMessage(err instanceof Error ? err.message : String(err));
			} finally {
				setIsLoadingHierarchy(false);
			}
		},
		[selectedOrgSlug],
	);

	const registerApnsTokenWithBackend = useCallback(
		async (
			deviceToken: string,
			environment: "sandbox" | "production",
			bundleId: string,
			deviceName: string,
			overrideClient?: BoardsClient,
		) => {
			const active = overrideClient ?? clientRef.current;
			if (!active) return;
			activeDeviceTokenRef.current = deviceToken;
			try {
				const res = await active.registerPushDevice({
					deviceToken,
					environment,
					bundleId,
					deviceName,
				});
				setPushRegistered(true);
				setServerApnsConfigured(res.apnsConfigured);
				setPushStatusDetail(
					res.apnsConfigured
						? `Blocker pager active (${res.device.environment} APNs)`
						: "Device saved, but APNs is not configured on server",
				);
				void refreshPushDevices(active);
			} catch (err) {
				setPushRegistered(false);
				setPushStatusDetail(
					`Registration failed: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		},
		[refreshPushDevices],
	);

	const enablePushNotifications = useCallback(
		async (overrideClient?: BoardsClient) => {
			const active = overrideClient ?? clientRef.current;
			if (!active) return;

			if (isDesktopTauri()) {
				setPushStatusDetail("Registering macOS APNs + menu-bar alerts…");
				try {
					await triggerMacosApnsRegistration();
				} catch (err) {
					setPushStatusDetail(err instanceof Error ? err.message : String(err));
				}
				return;
			}

			if (Platform.OS === "ios") {
				setPushStatusDetail("Requesting iOS APNs token…");
				try {
					const info = await registerIosPush();
					await registerApnsTokenWithBackend(
						info.token,
						info.environment,
						info.bundleId,
						info.deviceName,
						active,
					);
				} catch (err) {
					setPushRegistered(false);
					setPushStatusDetail(err instanceof Error ? err.message : String(err));
				}
				return;
			}

			setPushStatusDetail("Web preview mode (use iOS TestFlight or macOS app for APNs)");
		},
		[registerApnsTokenWithBackend],
	);

	const checkForUpdates = useCallback(async () => {
		if (!isDesktopTauri()) return;
		setIsCheckingUpdate(true);
		setUpdateError(null);
		try {
			const status = await checkForDesktopUpdates();
			setUpdateStatus(status);
		} catch (err) {
			setUpdateError(err instanceof Error ? err.message : String(err));
		} finally {
			setIsCheckingUpdate(false);
		}
	}, []);

	const installUpdate = useCallback(async () => {
		if (!isDesktopTauri()) return;
		setIsInstallingUpdate(true);
		setUpdateError(null);
		try {
			await installDesktopUpdate();
		} catch (err) {
			setUpdateError(err instanceof Error ? err.message : String(err));
			setIsInstallingUpdate(false);
		}
	}, []);

	const connect = useCallback(
		async (newServer: string, newToken: string, persist = true) => {
			const cleanedServer = newServer.trim().replace(/\/+$/, "");
			const cleanedToken = newToken.trim();
			if (!cleanedServer || !cleanedToken) {
				setErrorMessage("Enter both a server URL and API token.");
				return;
			}
			setIsConnecting(true);
			setErrorMessage(null);
			try {
				const nextClient = new BoardsClient(cleanedServer, cleanedToken);
				const me = await nextClient.fetchMe();
				setServerUrl(cleanedServer);
				setToken(cleanedToken);
				setUser(me.user);
				clientRef.current = nextClient;
				if (persist) {
					await saveCredentials(cleanedServer, cleanedToken);
				}
				await Promise.all([
					refreshHierarchy(nextClient),
					refreshPings(false, nextClient),
					refreshPushDevices(nextClient),
				]);
				void enablePushNotifications(nextClient);
			} catch (err) {
				setErrorMessage(err instanceof Error ? err.message : String(err));
			} finally {
				setIsConnecting(false);
			}
		},
		[enablePushNotifications, refreshHierarchy, refreshPings, refreshPushDevices],
	);

	const signOut = useCallback(async () => {
		if (activeDeviceTokenRef.current && clientRef.current) {
			await clientRef.current.unregisterPushDevice(activeDeviceTokenRef.current).catch(() => {});
		}
		await clearCredentials();
		activeDeviceTokenRef.current = null;
		initializedPingPollRef.current = false;
		seenOpenPingIdsRef.current = new Set();
		setToken("");
		setUser(null);
		setOrgs([]);
		setSelectedOrgSlug("");
		setOrgDetail(null);
		setIncomingPings([]);
		setOutgoingPings([]);
		setOpenCount(0);
		setUnreadCount(0);
		setPushRegistered(false);
		setPushDevices([]);
		setTestPushResult(null);
		setErrorMessage(null);
		void syncBadgeCount(0);
	}, []);

	const selectOrg = useCallback(
		async (slug: string) => {
			await refreshHierarchy(undefined, slug);
		},
		[refreshHierarchy],
	);

	const markPingRead = useCallback(async (ping: PingItem) => {
		if (ping.readAt || !clientRef.current) return;
		try {
			const res = await clientRef.current.markPingRead(ping.id);
			setIncomingPings((prev) =>
				prev.map((p) =>
					p.id === ping.id ? { ...p, readAt: res.readAt ?? new Date().toISOString() } : p,
				),
			);
			setOpenCount(res.openCount);
			setUnreadCount(res.unreadCount);
			void syncBadgeCount(res.openCount);
		} catch {
			// Non-fatal
		}
	}, []);

	const resolvePing = useCallback(async (ping: PingItem) => {
		if (!clientRef.current) return;
		const res = await clientRef.current.resolvePing(ping.id);
		const apply = (prev: PingItem[]) =>
			prev.map((p) =>
				p.id === ping.id
					? {
							...p,
							status: "resolved" as const,
							resolvedAt: res.resolvedAt ?? new Date().toISOString(),
						}
					: p,
			);
		setIncomingPings(apply);
		setOutgoingPings(apply);
		setOpenCount(res.openCount);
		setUnreadCount(res.unreadCount);
		void syncBadgeCount(res.openCount);
	}, []);

	const reopenPing = useCallback(async (ping: PingItem) => {
		if (!clientRef.current) return;
		const res = await clientRef.current.reopenPing(ping.id);
		const apply = (prev: PingItem[]) =>
			prev.map((p) => (p.id === ping.id ? { ...p, status: "open" as const, resolvedAt: null } : p));
		setIncomingPings(apply);
		setOutgoingPings(apply);
		setOpenCount(res.openCount);
		setUnreadCount(res.unreadCount);
		void syncBadgeCount(res.openCount);
	}, []);

	const replyToPing = useCallback(async (pingId: string, body: string) => {
		if (!clientRef.current) throw new Error("Not signed in");
		const device = await getDeviceName();
		const res = await clientRef.current.replyToPing(pingId, body, getClientAppTag(), device);
		const apply = (prev: PingItem[]) =>
			prev.map((p) =>
				p.id === pingId
					? { ...p, readAt: p.readAt ?? res.message.createdAt, replyCount: p.replyCount + 1 }
					: p,
			);
		setIncomingPings(apply);
		setOutgoingPings(apply);
		setOpenCount(res.openCount);
		setUnreadCount(res.unreadCount);
		void syncBadgeCount(res.openCount);
		return { notifiedChats: res.notifiedChats };
	}, []);

	const sendTestPush = useCallback(async () => {
		if (!clientRef.current) return;
		setTestPushResult("Sending test push…");
		try {
			const res = await clientRef.current.sendTestPush();
			if (!res.apnsConfigured) {
				setTestPushResult("Server APNs secrets are not configured.");
			} else if (res.attempted === 0) {
				setTestPushResult("No APNs devices registered yet.");
			} else if (res.ok) {
				setTestPushResult(`Delivered to ${res.delivered}/${res.attempted} device(s)!`);
			} else {
				const reasons = res.results
					.map((r) => r.reason)
					.filter(Boolean)
					.join(", ");
				setTestPushResult(`Failed (${res.failed}/${res.attempted}): ${reasons || "unknown error"}`);
			}
		} catch (err) {
			setTestPushResult(`Error: ${err instanceof Error ? err.message : String(err)}`);
		}
	}, []);

	// Bootstrap saved credentials + desktop metadata + auto-update check.
	useEffect(() => {
		let active = true;
		void (async () => {
			const [creds, dInfo] = await Promise.all([loadSavedCredentials(), getDesktopInfo()]);
			if (!active) return;
			setServerUrl(creds.serverUrl);
			if (dInfo) setDesktopInfo(dInfo);
			if (creds.token) {
				await connect(creds.serverUrl, creds.token, false);
			}
			setReady(true);
			if (dInfo?.updaterConfigured) {
				void checkForUpdates();
			}
		})();
		return () => {
			active = false;
		};
	}, []);

	// Handle boards://connect?token=...&server=... deep links.
	useEffect(() => {
		const handleUrl = (url: string | null) => {
			if (!url) return;
			try {
				const parsed = Linking.parse(url);
				const targetToken =
					typeof parsed.queryParams?.token === "string" ? parsed.queryParams.token : "";
				const targetServer =
					typeof parsed.queryParams?.server === "string" ? parsed.queryParams.server : serverUrl;
				if (targetToken) {
					void connect(targetServer, targetToken, true);
				}
			} catch {
				// Ignore malformed links
			}
		};
		void Linking.getInitialURL().then(handleUrl);
		const sub = Linking.addEventListener("url", (e) => handleUrl(e.url));
		return () => sub.remove();
	}, [connect, serverUrl]);

	// Listen for iOS push notification arrivals and taps.
	useEffect(() => {
		if (Platform.OS === "web") return;
		const recvSub = Notifications.addNotificationReceivedListener(() => {
			void refreshPings(true);
		});
		const respSub = Notifications.addNotificationResponseReceivedListener((response) => {
			const data = response.notification.request.content.data as { pingId?: string } | undefined;
			if (data?.pingId) {
				setPendingPingId(String(data.pingId));
			}
			void refreshPings(true);
		});
		void Notifications.getLastNotificationResponseAsync().then((resp) => {
			const data = resp?.notification.request.content.data as { pingId?: string } | undefined;
			if (data?.pingId) {
				setPendingPingId(String(data.pingId));
			}
		});
		return () => {
			recvSub.remove();
			respSub.remove();
		};
	}, [refreshPings]);

	// Listen for macOS Tauri native APNs events & menu-bar "Check for Updates".
	useEffect(() => {
		if (!isDesktopTauri()) return;
		let cleanup: (() => void) | null = null;
		void subscribeMacosApnsEvents({
			onToken: async (hexToken) => {
				const info = await getDesktopInfo();
				await registerApnsTokenWithBackend(
					hexToken,
					info?.apnsEnvironment ?? "production",
					info?.bundleId ?? BUNDLE_ID,
					info?.deviceName ?? "Mac",
				);
			},
			onError: (msg) => {
				setPushStatusDetail(`macOS APNs: ${msg} (background poll active)`);
			},
			onTap: (pingId) => {
				if (pingId) setPendingPingId(pingId);
				void refreshPings(true);
			},
			onCheckUpdatesMenu: () => {
				void checkForUpdates();
			},
		}).then((fn) => {
			cleanup = fn;
		});
		return () => cleanup?.();
	}, [checkForUpdates, refreshPings, registerApnsTokenWithBackend]);

	// Refresh when returning to foreground + 20s background ping poll on macOS desktop.
	useEffect(() => {
		if (!isSignedIn) return;
		const appStateSub = AppState.addEventListener("change", (state) => {
			if (state === "active") {
				void refreshPings(true);
			}
		});
		const pollInterval = isDesktopTauri()
			? setInterval(() => {
					void refreshPings(true);
				}, 20_000)
			: null;
		return () => {
			appStateSub.remove();
			if (pollInterval) clearInterval(pollInterval);
		};
	}, [isSignedIn, refreshPings]);

	const value: AppContextValue = {
		ready,
		serverUrl,
		token,
		user,
		client,
		isSignedIn,
		isConnecting,
		errorMessage,
		incomingPings,
		outgoingPings,
		openCount,
		unreadCount,
		isLoadingPings,
		pendingPingId,
		clearPendingPingId: () => setPendingPingId(null),
		orgs,
		selectedOrgSlug,
		orgDetail,
		isLoadingHierarchy,
		pushRegistered,
		pushStatusDetail,
		pushDevices,
		serverApnsConfigured,
		testPushResult,
		desktopInfo,
		updateStatus,
		isCheckingUpdate,
		isInstallingUpdate,
		updateError,
		connect,
		signOut,
		refreshPings,
		refreshHierarchy,
		selectOrg,
		markPingRead,
		resolvePing,
		reopenPing,
		replyToPing,
		enablePushNotifications,
		refreshPushDevices,
		sendTestPush,
		checkForUpdates,
		installUpdate,
	};

	return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
	const ctx = useContext(AppContext);
	if (!ctx) throw new Error("useApp must be used inside AppProvider");
	return ctx;
}
