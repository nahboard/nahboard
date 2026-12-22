import type { ExpoConfig } from "expo/config";

const apnsMode =
	(process.env.NAHBOARD_APNS_ENV ?? process.env.BOARDS_APNS_ENV) === "development"
		? "development"
		: "production";
const bundleId =
	process.env.NAHBOARD_BUNDLE_ID || process.env.BOARDS_BUNDLE_ID || "com.nahboard.app";
const defaultServerUrl =
	process.env.NAHBOARD_DEFAULT_SERVER_URL ||
	process.env.BOARDS_DEFAULT_SERVER_URL ||
	"http://127.0.0.1:8787";

const config: ExpoConfig = {
	name: "Nahboard",
	slug: "nahboard",
	scheme: "nahboard",
	version: "0.1.0",
	orientation: "portrait",
	icon: "./assets/icon.png",
	userInterfaceStyle: "light",
	ios: {
		bundleIdentifier: bundleId,
		buildNumber: process.env.NAHBOARD_BUILD_NUMBER || process.env.BOARDS_BUILD_NUMBER || "1",
		supportsTablet: true,
		infoPlist: {
			UIBackgroundModes: ["remote-notification"],
			ITSAppUsesNonExemptEncryption: false,
		},
		entitlements: {
			"aps-environment": apnsMode,
		},
	},
	android: {
		package: bundleId,
		adaptiveIcon: {
			backgroundColor: "#0F172A",
			foregroundImage: "./assets/icon.png",
		},
	},
	web: {
		bundler: "metro",
		output: "single",
		favicon: "./assets/favicon.png",
	},
	plugins: [
		"expo-router",
		"expo-secure-store",
		"expo-status-bar",
		[
			"expo-notifications",
			{
				mode: apnsMode,
			},
		],
	],
	extra: {
		defaultServerUrl,
		bundleId,
		apnsMode,
	},
};

export default config;
