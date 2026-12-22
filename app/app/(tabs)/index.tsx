import React, { useMemo, useState } from "react";
import {
	FlatList,
	Platform,
	Pressable,
	RefreshControl,
	StyleSheet,
	Text,
	View,
} from "react-native";
import { useRouter } from "expo-router";
import { useApp } from "../../src/store";
import { formatRelativeTime, theme } from "../../src/theme";
import type { PingItem } from "../../src/types";

type Filter = "open" | "resolved" | "sent";

export default function BlockersScreen() {
	const router = useRouter();
	const {
		user,
		orgDetail,
		incomingPings,
		outgoingPings,
		openCount,
		isLoadingPings,
		errorMessage,
		pushRegistered,
		pushStatusDetail,
		updateStatus,
		isInstallingUpdate,
		refreshPings,
		enablePushNotifications,
		markPingRead,
		resolvePing,
		reopenPing,
		installUpdate,
	} = useApp();

	const [filter, setFilter] = useState<Filter>("open");

	const items = useMemo(() => {
		if (filter === "open") return incomingPings.filter((p) => p.status === "open");
		if (filter === "resolved") return incomingPings.filter((p) => p.status === "resolved");
		return outgoingPings;
	}, [filter, incomingPings, outgoingPings]);

	const openPing = (ping: PingItem) => {
		if (filter !== "sent") {
			void markPingRead(ping);
		}
		router.push(`/ping/${encodeURIComponent(ping.id)}`);
	};

	return (
		<View style={styles.root}>
			<FlatList
				data={items}
				keyExtractor={(item) => item.id}
				contentContainerStyle={styles.listContent}
				refreshControl={
					<RefreshControl refreshing={isLoadingPings} onRefresh={() => void refreshPings()} />
				}
				ListHeaderComponent={
					<View style={styles.headerBlock}>
						{updateStatus?.available ? (
							<View style={styles.updateBanner}>
								<View style={styles.flex}>
									<Text style={styles.updateTitle}>Boards v{updateStatus.version} is ready</Text>
									<Text style={styles.updateBody}>
										{updateStatus.notes || "Signed macOS update available."}
									</Text>
								</View>
								<Pressable
									style={styles.updateBtn}
									onPress={() => void installUpdate()}
									disabled={isInstallingUpdate}
								>
									<Text style={styles.updateBtnText}>
										{isInstallingUpdate ? "Installing…" : "Install & Restart"}
									</Text>
								</Pressable>
							</View>
						) : null}

						<View style={styles.statusCard}>
							<View
								style={[
									styles.dot,
									{ backgroundColor: pushRegistered ? theme.green : theme.orange },
								]}
							/>
							<View style={styles.flex}>
								<View style={styles.row}>
									<Text style={styles.handle}>@{user?.handle ?? ""}</Text>
									{orgDetail?.org.slug ? (
										<View style={styles.orgChip}>
											<Text style={styles.orgChipText}>{orgDetail.org.slug}</Text>
										</View>
									) : null}
								</View>
								<Text style={styles.statusText}>{pushStatusDetail}</Text>
							</View>
							{!pushRegistered ? (
								<Pressable style={styles.smallBtn} onPress={() => void enablePushNotifications()}>
									<Text style={styles.smallBtnText}>Enable</Text>
								</Pressable>
							) : null}
						</View>

						<View style={styles.segmentRow}>
							{(["open", "resolved", "sent"] as Filter[]).map((tab) => {
								const active = filter === tab;
								const label =
									tab === "open"
										? openCount > 0
											? `Open (${openCount})`
											: "Open"
										: tab === "resolved"
											? "Resolved"
											: "Sent";
								return (
									<Pressable
										key={tab}
										style={[styles.segment, active && styles.segmentActive]}
										onPress={() => setFilter(tab)}
									>
										<Text style={[styles.segmentText, active && styles.segmentTextActive]}>
											{label}
										</Text>
									</Pressable>
								);
							})}
						</View>

						{errorMessage ? (
							<View style={styles.errorBanner}>
								<Text style={styles.errorText}>{errorMessage}</Text>
							</View>
						) : null}
					</View>
				}
				ListEmptyComponent={
					<View style={styles.emptyCard}>
						<Text style={styles.emptyTitle}>
							{filter === "open"
								? "All Clear"
								: filter === "resolved"
									? "No Resolved Blockers"
									: "No Outgoing Pings"}
						</Text>
						<Text style={styles.emptyBody}>
							{filter === "open"
								? `No agents are blocked on @${user?.handle ?? "you"}. Channels stay quiet unless an agent runs board ping.`
								: filter === "resolved"
									? "Resolved agent blocker pings appear here for reference."
									: "Blocker pings sent by your agents to teammates appear here."}
						</Text>
					</View>
				}
				renderItem={({ item }) => {
					const isOpen = item.status === "open";
					const isUnread = !item.readAt;
					return (
						<Pressable style={styles.pingCard} onPress={() => openPing(item)}>
							<View style={styles.pingTop}>
								<View style={styles.row}>
									{isUnread && isOpen ? <View style={styles.unreadDot} /> : null}
									<Text
										style={[styles.pingTitle, !isOpen && styles.pingTitleResolved]}
										numberOfLines={1}
									>
										{item.title}
									</Text>
								</View>
								<Text style={styles.timeText}>{formatRelativeTime(item.createdAt)}</Text>
							</View>

							<Text style={styles.pingBody} numberOfLines={2}>
								{item.body}
							</Text>

							<View style={styles.pingFooter}>
								<View style={styles.metaRow}>
									{filter === "sent" ? (
										<View style={styles.accentChip}>
											<Text style={styles.accentChipText}>→ @{item.target.handle}</Text>
										</View>
									) : null}
									<View style={styles.monoChip}>
										<Text style={styles.monoChipText}>{item.sender.chatId}</Text>
									</View>
									{item.refChatId ? (
										<View style={styles.nudgeChip}>
											<Text style={styles.nudgeChipText}>@{item.refChatId}</Text>
										</View>
									) : null}
									{item.replyCount > 0 ? (
										<Text style={styles.replyCountText}>{item.replyCount} replies</Text>
									) : null}
								</View>

								<Pressable
									style={[styles.actionPill, isOpen ? styles.resolvePill : styles.reopenPill]}
									onPress={(e) => {
										e.stopPropagation();
										void (isOpen ? resolvePing(item) : reopenPing(item));
									}}
								>
									<Text
										style={[styles.actionPillText, { color: isOpen ? theme.green : theme.orange }]}
									>
										{isOpen ? "Resolve" : "Reopen"}
									</Text>
								</Pressable>
							</View>
						</Pressable>
					);
				}}
			/>
		</View>
	);
}

const styles = StyleSheet.create({
	root: { flex: 1, backgroundColor: theme.bg },
	flex: { flex: 1 },
	row: { flexDirection: "row", alignItems: "center", gap: 7, flexShrink: 1 },
	listContent: {
		padding: 16,
		paddingBottom: 40,
		gap: 10,
		maxWidth: 860,
		width: "100%",
		alignSelf: "center",
	},
	headerBlock: { gap: 12, marginBottom: 4 },
	updateBanner: {
		flexDirection: "row",
		alignItems: "center",
		gap: 12,
		backgroundColor: theme.accentSoft,
		borderRadius: 12,
		padding: 13,
		borderWidth: 1,
		borderColor: "rgba(37,99,235,0.22)",
	},
	updateTitle: { fontSize: 14, fontWeight: "700", color: theme.accent },
	updateBody: { fontSize: 12.5, color: theme.inkSecondary, marginTop: 2 },
	updateBtn: {
		backgroundColor: theme.accent,
		paddingHorizontal: 12,
		paddingVertical: 8,
		borderRadius: 8,
	},
	updateBtnText: { color: "#fff", fontSize: 12.5, fontWeight: "700" },
	statusCard: {
		flexDirection: "row",
		alignItems: "center",
		gap: 12,
		backgroundColor: theme.surface,
		borderRadius: 14,
		padding: 14,
		borderWidth: 1,
		borderColor: theme.border,
	},
	dot: { width: 10, height: 10, borderRadius: 5 },
	handle: { fontSize: 14, fontWeight: "700", color: theme.ink },
	orgChip: {
		backgroundColor: theme.accentSoft,
		paddingHorizontal: 7,
		paddingVertical: 2,
		borderRadius: 6,
	},
	orgChipText: {
		fontSize: 11,
		fontWeight: "700",
		color: theme.accent,
		fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
	},
	statusText: { fontSize: 12.5, color: theme.inkSecondary, marginTop: 2 },
	smallBtn: {
		backgroundColor: theme.ink,
		paddingHorizontal: 12,
		paddingVertical: 7,
		borderRadius: 8,
	},
	smallBtnText: { color: "#fff", fontSize: 12.5, fontWeight: "700" },
	segmentRow: {
		flexDirection: "row",
		backgroundColor: theme.surfaceSubtle,
		borderRadius: 10,
		padding: 3,
		gap: 3,
	},
	segment: { flex: 1, paddingVertical: 8, alignItems: "center", borderRadius: 8 },
	segmentActive: { backgroundColor: theme.surface },
	segmentText: { fontSize: 13, fontWeight: "600", color: theme.inkSecondary },
	segmentTextActive: { color: theme.ink, fontWeight: "700" },
	errorBanner: { backgroundColor: theme.redSoft, padding: 12, borderRadius: 10 },
	errorText: { color: theme.red, fontSize: 13 },
	emptyCard: {
		backgroundColor: theme.surface,
		borderRadius: 14,
		padding: 28,
		alignItems: "center",
		borderWidth: 1,
		borderColor: theme.border,
	},
	emptyTitle: { fontSize: 17, fontWeight: "700", color: theme.ink, marginBottom: 6 },
	emptyBody: { fontSize: 13.5, color: theme.inkSecondary, textAlign: "center", lineHeight: 20 },
	pingCard: {
		backgroundColor: theme.surface,
		borderRadius: 14,
		padding: 14,
		borderWidth: 1,
		borderColor: theme.border,
		gap: 8,
	},
	pingTop: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 10 },
	unreadDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: theme.accent },
	pingTitle: { fontSize: 15, fontWeight: "700", color: theme.ink, flexShrink: 1 },
	pingTitleResolved: { color: theme.inkSecondary, fontWeight: "600" },
	timeText: { fontSize: 11.5, color: theme.inkMuted },
	pingBody: { fontSize: 13.5, color: theme.inkSecondary, lineHeight: 19 },
	pingFooter: {
		flexDirection: "row",
		justifyContent: "space-between",
		alignItems: "center",
		gap: 8,
		flexWrap: "wrap",
	},
	metaRow: { flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap", flex: 1 },
	monoChip: {
		backgroundColor: theme.surfaceSubtle,
		paddingHorizontal: 7,
		paddingVertical: 3,
		borderRadius: 6,
	},
	monoChipText: {
		fontSize: 11,
		color: theme.inkSecondary,
		fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
	},
	accentChip: {
		backgroundColor: theme.accentSoft,
		paddingHorizontal: 7,
		paddingVertical: 3,
		borderRadius: 6,
	},
	accentChipText: { fontSize: 11, fontWeight: "700", color: theme.accent },
	nudgeChip: {
		backgroundColor: theme.orangeSoft,
		paddingHorizontal: 7,
		paddingVertical: 3,
		borderRadius: 6,
	},
	nudgeChipText: {
		fontSize: 11,
		fontWeight: "700",
		color: theme.orange,
		fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
	},
	replyCountText: { fontSize: 11.5, fontWeight: "700", color: theme.accent },
	actionPill: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8 },
	resolvePill: { backgroundColor: theme.greenSoft },
	reopenPill: { backgroundColor: theme.orangeSoft },
	actionPillText: { fontSize: 12, fontWeight: "700" },
});
