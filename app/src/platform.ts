import { Platform } from "react-native";
import Constants from "expo-constants";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";

export const DEFAULT_SERVER_URL =
	(Constants.expoConfig?.extra?.defaultServerUrl as string | undefined) || "http://127.0.0.1:8787";

export const BUNDLE_ID =
	(Constants.expoConfig?.extra?.bundleId as string | undefined) || "com.nahboard.app";

interface TauriGlobal {
	core: {
		invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
	};
	event: {
		listen: <T = unknown>(
			event: string,
			handler: (event: { payload: T }) => void,
		) => Promise<() => void>;
	};
}

function getTauri(): TauriGlobal | null {
	if (Platform.OS !== "web") return null;
	const g = globalThis as unknown as { __TAURI__?: TauriGlobal };
	return g.__TAURI__?.core?.invoke ? g.__TAURI__ : null;
}

export function isDesktopTauri(): boolean {
	return getTauri() !== null;
}

export function getClientAppTag(): string {
	if (isDesktopTauri()) return "boards-macos";
	if (Platform.OS === "ios") return "boards-ios";
	if (Platform.OS === "android") return "boards-android";
	return "boards-web";
}

export interface DesktopInfo {
	platform: string;
	version: string;
	bundleId: string;
	apnsEnvironment: "sandbox" | "production";
	deviceName: string;
	updaterConfigured: boolean;
}

export interface UpdateStatus {
	configured: boolean;
	available: boolean;
	currentVersion: string;
	version: string | null;
	notes: string | null;
}

// =============================================================================
// Storage (SecureStore on iOS/Android, localStorage on macOS Tauri / Web)
// =============================================================================

const TOKEN_KEY = "boards_api_token";
const SERVER_KEY = "boards_server_url";

export async function loadSavedCredentials(): Promise<{ serverUrl: string; token: string }> {
	if (Platform.OS === "web") {
		const serverUrl = globalThis.localStorage?.getItem(SERVER_KEY) || DEFAULT_SERVER_URL;
		const token = globalThis.localStorage?.getItem(TOKEN_KEY) || "";
		return { serverUrl, token };
	}
	const [serverUrl, token] = await Promise.all([
		SecureStore.getItemAsync(SERVER_KEY),
		SecureStore.getItemAsync(TOKEN_KEY),
	]);
	return { serverUrl: serverUrl || DEFAULT_SERVER_URL, token: token || "" };
}

export async function saveCredentials(serverUrl: string, token: string): Promise<void> {
	if (Platform.OS === "web") {
		globalThis.localStorage?.setItem(SERVER_KEY, serverUrl);
		globalThis.localStorage?.setItem(TOKEN_KEY, token);
		return;
	}
	await Promise.all([
		SecureStore.setItemAsync(SERVER_KEY, serverUrl),
		SecureStore.setItemAsync(TOKEN_KEY, token),
	]);
}

export async function clearCredentials(): Promise<void> {
	if (Platform.OS === "web") {
		globalThis.localStorage?.removeItem(TOKEN_KEY);
		return;
	}
	await SecureStore.deleteItemAsync(TOKEN_KEY);
}

// =============================================================================
// Desktop (Tauri macOS) helpers
// =============================================================================

export async function getDesktopInfo(): Promise<DesktopInfo | null> {
	const tauri = getTauri();
	if (!tauri) return null;
	try {
		return await tauri.core.invoke<DesktopInfo>("get_desktop_info");
	} catch {
		return null;
	}
}

export async function getDeviceName(): Promise<string> {
	const info = await getDesktopInfo();
	if (info?.deviceName) return info.deviceName;
	if (Platform.OS !== "web") {
		return Device.deviceName || Device.modelName || Platform.OS;
	}
	return "Browser";
}

export async function syncBadgeCount(count: number): Promise<void> {
	const safeCount = Math.max(0, Math.floor(count));
	const tauri = getTauri();
	if (tauri) {
		await tauri.core.invoke("set_tray_badge", { count: safeCount }).catch(() => {});
		return;
	}
	if (Platform.OS === "ios" || Platform.OS === "android") {
		await Notifications.setBadgeCountAsync(safeCount).catch(() => {});
	}
}

export async function notifyDesktopLocal(title: string, body: string): Promise<void> {
	const tauri = getTauri();
	if (!tauri) return;
	await tauri.core.invoke("send_local_notification", { title, body }).catch(() => {});
}

export async function checkForDesktopUpdates(): Promise<UpdateStatus | null> {
	const tauri = getTauri();
	if (!tauri) return null;
	return tauri.core.invoke<UpdateStatus>("check_for_updates");
}

export async function installDesktopUpdate(): Promise<void> {
	const tauri = getTauri();
	if (!tauri) return;
	await tauri.core.invoke("install_update");
}

// =============================================================================
// Push Notification Registration (iOS APNs via Expo + macOS APNs via Tauri)
// =============================================================================

export function configureForegroundNotifications(): void {
	if (Platform.OS === "web") return;
	Notifications.setNotificationHandler({
		handleNotification: async () => ({
			shouldShowBanner: true,
			shouldShowList: true,
			shouldPlaySound: true,
			shouldSetBadge: true,
		}),
	});
}

export async function registerIosPush(): Promise<{
	token: string;
	environment: "sandbox" | "production";
	bundleId: string;
	deviceName: string;
}> {
	if (!Device.isDevice) {
		throw new Error(
			"iOS push notifications require a physical iPhone/iPad (TestFlight or Xcode build).",
		);
	}
	const existing = await Notifications.getPermissionsAsync();
	let status = existing.status;
	if (status !== "granted") {
		const req = await Notifications.requestPermissionsAsync({
			ios: { allowAlert: true, allowBadge: true, allowSound: true },
		});
		status = req.status;
	}
	if (status !== "granted") {
		throw new Error("Notification permission denied in iOS Settings.");
	}

	// getDevicePushTokenAsync returns the raw 64-hex APNs token expected by Boards' direct APNs Worker.
	const devicePush = await Notifications.getDevicePushTokenAsync();
	const rawToken =
		typeof devicePush.data === "string" ? devicePush.data : String(devicePush.data ?? "");
	if (!rawToken) {
		throw new Error("APNs returned an empty device token.");
	}

	const configuredMode = Constants.expoConfig?.extra?.apnsMode;
	const environment: "sandbox" | "production" =
		__DEV__ || configuredMode === "development" ? "sandbox" : "production";

	return {
		token: rawToken,
		environment,
		bundleId: BUNDLE_ID,
		deviceName: Device.deviceName || Device.modelName || "iPhone",
	};
}

export async function subscribeMacosApnsEvents(handlers: {
	onToken: (token: string) => void;
	onError: (message: string) => void;
	onTap: (pingId: string) => void;
	onCheckUpdatesMenu: () => void;
}): Promise<() => void> {
	const tauri = getTauri();
	if (!tauri) return () => {};

	const unlisteners = await Promise.all([
		tauri.event.listen<string>("boards://apns-token", (e) => handlers.onToken(e.payload)),
		tauri.event.listen<string>("boards://apns-error", (e) => handlers.onError(e.payload)),
		tauri.event.listen<string>("boards://apns-tap", (e) => handlers.onTap(e.payload)),
		tauri.event.listen("boards://menu-check-updates", () => handlers.onCheckUpdatesMenu()),
	]);

	return () => {
		for (const unlisten of unlisteners) {
			unlisten();
		}
	};
}

export async function triggerMacosApnsRegistration(): Promise<"sandbox" | "production" | null> {
	const tauri = getTauri();
	if (!tauri) return null;
	const env = await tauri.core.invoke<string>("register_macos_apns");
	return env === "sandbox" ? "sandbox" : "production";
}
