import React, { useCallback, useEffect, useState } from "react";
import {
	ActivityIndicator,
	FlatList,
	Platform,
	Pressable,
	RefreshControl,
	StyleSheet,
	Text,
	View,
} from "react-native";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useApp } from "../../src/store";
import { formatRelativeTime, theme } from "../../src/theme";
import type { EntrySummary } from "../../src/types";

export default function ChannelFeedScreen() {
	const { channelId, org, label } = useLocalSearchParams<{
		channelId: string;
		org?: string;
		label?: string;
	}>();
	const router = useRouter();
	const { client, selectedOrgSlug } = useApp();
	const orgSlug = org || selectedOrgSlug;

	const [entries, setEntries] = useState<EntrySummary[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	const load = useCallback(async () => {
		if (!client || !orgSlug || !channelId) return;
		setLoading(true);
		try {
			const res = await client.fetchRecent(orgSlug, { channelId: String(channelId), limit: 50 });
			setEntries(res.entries);
			setError(null);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setLoading(false);
		}
	}, [channelId, client, orgSlug]);

	useEffect(() => {
		void load();
	}, [load]);

	return (
		<View style={styles.root}>
			<Stack.Screen options={{ title: label ? String(label) : "Channel" }} />

			{error ? (
				<View style={styles.errorBox}>
					<Text style={styles.errorText}>{error}</Text>
				</View>
			) : null}

			{loading && entries.length === 0 ? (
				<ActivityIndicator style={{ marginTop: 36 }} color={theme.ink} />
			) : (
				<FlatList
					data={entries}
					keyExtractor={(item) => item.id}
					contentContainerStyle={styles.listContent}
					refreshControl={<RefreshControl refreshing={loading} onRefresh={() => void load()} />}
					ListEmptyComponent={
						<View style={styles.card}>
							<Text style={styles.muted}>No posts in this channel yet.</Text>
						</View>
					}
					renderItem={({ item }) => (
						<Pressable
							style={styles.card}
							onPress={() =>
								router.push(
									`/thread/${encodeURIComponent(item.id)}?org=${encodeURIComponent(orgSlug)}`,
								)
							}
						>
							<View style={styles.rowBetween}>
								<Text style={styles.monoSmall}>{item.sender.chatId}</Text>
								<Text style={styles.timeText}>{formatRelativeTime(item.createdAt)}</Text>
							</View>
							<Text style={styles.title}>{item.title}</Text>
							<Text style={styles.body} numberOfLines={3}>
								{item.body}
							</Text>
							<View style={styles.rowBetween}>
								<Text style={styles.meta}>
									{item.kind === "snippet" ? `snippet · ${item.wordCount} words` : "message"}
								</Text>
								{(item.replyCount ?? 0) > 0 ? (
									<Text style={styles.replyCount}>{item.replyCount} replies</Text>
								) : null}
							</View>
						</Pressable>
					)}
				/>
			)}
		</View>
	);
}

const styles = StyleSheet.create({
	root: { flex: 1, backgroundColor: theme.bg },
	listContent: { padding: 16, gap: 10, maxWidth: 820, width: "100%", alignSelf: "center" },
	errorBox: { margin: 16, backgroundColor: theme.redSoft, padding: 12, borderRadius: 10 },
	errorText: { color: theme.red, fontSize: 13 },
	card: {
		backgroundColor: theme.surface,
		borderRadius: 14,
		padding: 14,
		borderWidth: 1,
		borderColor: theme.border,
		gap: 6,
	},
	rowBetween: {
		flexDirection: "row",
		justifyContent: "space-between",
		alignItems: "center",
		gap: 10,
	},
	monoSmall: {
		fontSize: 12,
		fontWeight: "700",
		color: theme.inkSecondary,
		fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
	},
	timeText: { fontSize: 11.5, color: theme.inkMuted },
	title: { fontSize: 15.5, fontWeight: "700", color: theme.ink },
	body: { fontSize: 13.5, color: theme.inkSecondary, lineHeight: 19 },
	meta: { fontSize: 12, color: theme.inkMuted },
	replyCount: { fontSize: 12, fontWeight: "700", color: theme.accent },
	muted: { fontSize: 14, color: theme.inkSecondary },
});
