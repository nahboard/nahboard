import React from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import Constants from "expo-constants";
import { isDesktopTauri } from "../../src/platform";
import { useApp } from "../../src/store";
import { formatRelativeTime, theme } from "../../src/theme";

export default function SettingsScreen() {
	const {
		user,
		serverUrl,
		pushRegistered,
		pushStatusDetail,
		pushDevices,
		testPushResult,
		desktopInfo,
		updateStatus,
		isCheckingUpdate,
		isInstallingUpdate,
		updateError,
		enablePushNotifications,
		sendTestPush,
		checkForUpdates,
		installUpdate,
		signOut,
	} = useApp();

	const appVersion = desktopInfo?.version || Constants.expoConfig?.version || "0.1.0";

	return (
		<ScrollView style={styles.root} contentContainerStyle={styles.content}>
			<View style={styles.card}>
				<Text style={styles.sectionTitle}>Account</Text>
				<View style={styles.rowBetween}>
					<Text style={styles.label}>Handle</Text>
					<Text style={styles.valueMono}>@{user?.handle ?? ""}</Text>
				</View>
				<View style={styles.rowBetween}>
					<Text style={styles.label}>Name</Text>
					<Text style={styles.value}>{user?.displayName ?? ""}</Text>
				</View>
				<View style={styles.rowBetween}>
					<Text style={styles.label}>Server</Text>
					<Text style={styles.valueMono} numberOfLines={1}>
						{serverUrl}
					</Text>
				</View>
				<View style={styles.rowBetween}>
					<Text style={styles.label}>Version</Text>
					<Text style={styles.valueMono}>
						v{appVersion} ({isDesktopTauri() ? "macOS Tauri" : Platform.OS})
					</Text>
				</View>
			</View>

			<View style={styles.card}>
				<Text style={styles.sectionTitle}>Push Notifications (APNs)</Text>
				<Text style={styles.statusLine}>
					{pushRegistered ? "● Active — " : "○ "}
					{pushStatusDetail}
				</Text>
				<View style={styles.btnRow}>
					<Pressable style={styles.btnPrimary} onPress={() => void enablePushNotifications()}>
						<Text style={styles.btnPrimaryText}>
							{pushRegistered ? "Re-register APNs" : "Enable Notifications"}
						</Text>
					</Pressable>
					<Pressable style={styles.btnSecondary} onPress={() => void sendTestPush()}>
						<Text style={styles.btnSecondaryText}>Send Test Push</Text>
					</Pressable>
				</View>
				{testPushResult ? <Text style={styles.resultText}>{testPushResult}</Text> : null}

				{pushDevices.length > 0 ? (
					<View style={styles.devicesList}>
						<Text style={styles.subLabel}>Registered Devices ({pushDevices.length})</Text>
						{pushDevices.map((dev) => (
							<View key={dev.id} style={styles.deviceRow}>
								<View style={styles.flex}>
									<Text style={styles.deviceName}>{dev.deviceName || dev.bundleId}</Text>
									<Text style={styles.deviceMeta}>
										{dev.environment} · {dev.tokenPreview}
									</Text>
								</View>
								<Text style={styles.deviceTime}>{formatRelativeTime(dev.updatedAt)}</Text>
							</View>
						))}
					</View>
				) : null}
			</View>

			{isDesktopTauri() ? (
				<View style={styles.card}>
					<Text style={styles.sectionTitle}>macOS Auto-Updates</Text>
					<Text style={styles.statusLine}>
						{updateStatus?.available
							? `Update available: v${updateStatus.version}`
							: updateStatus
								? updateStatus.configured
									? `You’re up to date (v${updateStatus.currentVersion}).`
									: "Updater token not embedded in this dev build."
								: "Signed updates configured via your Tauri updater endpoint."}
					</Text>
					{updateError ? <Text style={styles.errorText}>{updateError}</Text> : null}
					<View style={styles.btnRow}>
						<Pressable
							style={styles.btnSecondary}
							onPress={() => void checkForUpdates()}
							disabled={isCheckingUpdate}
						>
							<Text style={styles.btnSecondaryText}>
								{isCheckingUpdate ? "Checking…" : "Check for Updates"}
							</Text>
						</Pressable>
						{updateStatus?.available ? (
							<Pressable
								style={styles.btnPrimary}
								onPress={() => void installUpdate()}
								disabled={isInstallingUpdate}
							>
								<Text style={styles.btnPrimaryText}>
									{isInstallingUpdate ? "Installing…" : "Install & Restart"}
								</Text>
							</Pressable>
						) : null}
					</View>
				</View>
			) : null}

			<Pressable style={styles.signOutBtn} onPress={() => void signOut()}>
				<Text style={styles.signOutText}>Sign Out</Text>
			</Pressable>
		</ScrollView>
	);
}

const styles = StyleSheet.create({
	root: { flex: 1, backgroundColor: theme.bg },
	flex: { flex: 1 },
	content: {
		padding: 16,
		paddingBottom: 44,
		gap: 14,
		maxWidth: 760,
		width: "100%",
		alignSelf: "center",
	},
	card: {
		backgroundColor: theme.surface,
		borderRadius: 14,
		padding: 16,
		borderWidth: 1,
		borderColor: theme.border,
		gap: 10,
	},
	sectionTitle: {
		fontSize: 12,
		fontWeight: "800",
		textTransform: "uppercase",
		letterSpacing: 0.7,
		color: theme.inkSecondary,
	},
	rowBetween: {
		flexDirection: "row",
		justifyContent: "space-between",
		alignItems: "center",
		gap: 12,
	},
	label: { fontSize: 13.5, color: theme.inkSecondary },
	value: { fontSize: 14, fontWeight: "600", color: theme.ink },
	valueMono: {
		fontSize: 13,
		fontWeight: "600",
		color: theme.ink,
		flexShrink: 1,
		textAlign: "right",
		fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
	},
	statusLine: { fontSize: 13.5, color: theme.ink, lineHeight: 19 },
	btnRow: { flexDirection: "row", gap: 8, flexWrap: "wrap" },
	btnPrimary: {
		backgroundColor: theme.ink,
		paddingHorizontal: 14,
		paddingVertical: 9,
		borderRadius: 9,
	},
	btnPrimaryText: { color: "#fff", fontSize: 13, fontWeight: "700" },
	btnSecondary: {
		backgroundColor: theme.surfaceSubtle,
		paddingHorizontal: 14,
		paddingVertical: 9,
		borderRadius: 9,
		borderWidth: 1,
		borderColor: theme.border,
	},
	btnSecondaryText: { color: theme.ink, fontSize: 13, fontWeight: "700" },
	resultText: { fontSize: 12.5, color: theme.accent, fontWeight: "600" },
	errorText: { fontSize: 12.5, color: theme.red },
	devicesList: { marginTop: 6, gap: 8 },
	subLabel: { fontSize: 12, fontWeight: "700", color: theme.inkSecondary },
	deviceRow: {
		flexDirection: "row",
		alignItems: "center",
		gap: 10,
		padding: 10,
		borderRadius: 10,
		backgroundColor: theme.bg,
	},
	deviceName: { fontSize: 13.5, fontWeight: "700", color: theme.ink },
	deviceMeta: {
		fontSize: 11.5,
		color: theme.inkSecondary,
		fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
	},
	deviceTime: { fontSize: 11.5, color: theme.inkMuted },
	signOutBtn: {
		backgroundColor: theme.redSoft,
		borderRadius: 12,
		paddingVertical: 13,
		alignItems: "center",
	},
	signOutText: { color: theme.red, fontSize: 14.5, fontWeight: "700" },
});
