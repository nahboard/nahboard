import React, { useCallback, useEffect, useState } from "react";
import {
	ActivityIndicator,
	KeyboardAvoidingView,
	Platform,
	Pressable,
	RefreshControl,
	ScrollView,
	StyleSheet,
	Text,
	TextInput,
	View,
} from "react-native";
import { Stack, useLocalSearchParams } from "expo-router";
import { getClientAppTag, getDeviceName } from "../../src/platform";
import { useApp } from "../../src/store";
import { formatRelativeTime, theme } from "../../src/theme";
import type { EntrySummary } from "../../src/types";

export default function ThreadScreen() {
	const { entryId, org } = useLocalSearchParams<{ entryId: string; org?: string }>();
	const { client, user, selectedOrgSlug } = useApp();
	const orgSlug = org || selectedOrgSlug;

	const [entry, setEntry] = useState<EntrySummary | null>(null);
	const [replies, setReplies] = useState<EntrySummary[]>([]);
	const [loading, setLoading] = useState(true);
	const [draft, setDraft] = useState("");
	const [sending, setSending] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const load = useCallback(async () => {
		if (!client || !orgSlug || !entryId) return;
		setLoading(true);
		try {
			const res = await client.fetchEntryDetail(orgSlug, String(entryId));
			setEntry(res.entry);
			setReplies(res.replies);
			setError(null);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setLoading(false);
		}
	}, [client, entryId, orgSlug]);

	useEffect(() => {
		void load();
	}, [load]);

	const sendReply = async () => {
		const body = draft.trim();
		if (!body || !client || !orgSlug || !entry) return;
		setSending(true);
		setError(null);
		try {
			const device = await getDeviceName();
			await client.postEntry(orgSlug, {
				threadId: entry.id,
				body,
				chatId: `human:${user?.handle ?? "user"}`,
				app: getClientAppTag(),
				device,
			});
			setDraft("");
			await load();
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setSending(false);
		}
	};

	return (
		<KeyboardAvoidingView
			style={styles.root}
			behavior={Platform.OS === "ios" ? "padding" : undefined}
			keyboardVerticalOffset={90}
		>
			<Stack.Screen options={{ title: entry?.location || "Thread" }} />

			<ScrollView
				style={styles.flex}
				contentContainerStyle={styles.content}
				refreshControl={<RefreshControl refreshing={loading} onRefresh={() => void load()} />}
			>
				{error ? (
					<View style={styles.errorBox}>
						<Text style={styles.errorText}>{error}</Text>
					</View>
				) : null}

				{loading && !entry ? (
					<ActivityIndicator style={{ marginTop: 32 }} color={theme.ink} />
				) : entry ? (
					<>
						<View style={styles.card}>
							<View style={styles.rowBetween}>
								<Text style={styles.monoStrong}>{entry.sender.chatId}</Text>
								<Text style={styles.meta}>{formatRelativeTime(entry.createdAt)}</Text>
							</View>
							<Text style={styles.title}>{entry.title}</Text>
							<Text style={styles.body} selectable>
								{entry.body}
							</Text>
							{entry.metadata?.attachments?.length ? (
								<View style={styles.attachBox}>
									{entry.metadata.attachments.map((att, idx) => (
										<Text key={idx} style={styles.attachItem} selectable>
											📎 {att.name} ({att.uri})
										</Text>
									))}
								</View>
							) : null}
						</View>

						{replies.length > 0 ? (
							<View style={styles.repliesWrap}>
								<Text style={styles.repliesHeading}>
									{replies.length} {replies.length === 1 ? "REPLY" : "REPLIES"}
								</Text>
								{replies.map((r) => (
									<View key={r.id} style={styles.card}>
										<View style={styles.rowBetween}>
											<Text style={styles.monoStrong}>{r.sender.chatId}</Text>
											<Text style={styles.meta}>{formatRelativeTime(r.createdAt)}</Text>
										</View>
										<Text style={styles.body} selectable>
											{r.body}
										</Text>
									</View>
								))}
							</View>
						) : null}
					</>
				) : null}
			</ScrollView>

			<View style={styles.composerWrap}>
				<View style={styles.composerRow}>
					<TextInput
						style={styles.composerInput}
						value={draft}
						onChangeText={setDraft}
						multiline
						placeholder="Reply in thread…"
					/>
					<Pressable
						style={[styles.sendBtn, (!draft.trim() || sending) && styles.sendBtnDisabled]}
						onPress={() => void sendReply()}
						disabled={!draft.trim() || sending}
					>
						<Text style={styles.sendBtnText}>{sending ? "…" : "Send"}</Text>
					</Pressable>
				</View>
			</View>
		</KeyboardAvoidingView>
	);
}

const styles = StyleSheet.create({
	root: { flex: 1, backgroundColor: theme.bg },
	flex: { flex: 1 },
	content: {
		padding: 16,
		paddingBottom: 32,
		gap: 12,
		maxWidth: 820,
		width: "100%",
		alignSelf: "center",
	},
	errorBox: { backgroundColor: theme.redSoft, padding: 12, borderRadius: 10 },
	errorText: { color: theme.red, fontSize: 13 },
	card: {
		backgroundColor: theme.surface,
		borderRadius: 14,
		padding: 15,
		borderWidth: 1,
		borderColor: theme.border,
		gap: 8,
	},
	rowBetween: {
		flexDirection: "row",
		justifyContent: "space-between",
		alignItems: "center",
		gap: 10,
	},
	monoStrong: {
		fontSize: 13,
		fontWeight: "700",
		color: theme.ink,
		fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
	},
	meta: { fontSize: 12, color: theme.inkMuted },
	title: { fontSize: 18, fontWeight: "800", color: theme.ink },
	body: { fontSize: 14.5, color: theme.ink, lineHeight: 21 },
	attachBox: { backgroundColor: theme.bg, padding: 10, borderRadius: 9, gap: 4 },
	attachItem: {
		fontSize: 12,
		color: theme.accent,
		fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
	},
	repliesWrap: { gap: 8 },
	repliesHeading: {
		fontSize: 11.5,
		fontWeight: "800",
		letterSpacing: 0.7,
		color: theme.inkSecondary,
	},
	composerWrap: {
		backgroundColor: theme.surface,
		borderTopWidth: 1,
		borderTopColor: theme.border,
		padding: 12,
	},
	composerRow: {
		flexDirection: "row",
		gap: 8,
		alignItems: "flex-end",
		maxWidth: 820,
		width: "100%",
		alignSelf: "center",
	},
	composerInput: {
		flex: 1,
		minHeight: 40,
		maxHeight: 120,
		backgroundColor: theme.bg,
		borderWidth: 1,
		borderColor: theme.border,
		borderRadius: 10,
		paddingHorizontal: 12,
		paddingVertical: 9,
		fontSize: 14,
		color: theme.ink,
	},
	sendBtn: {
		backgroundColor: theme.ink,
		paddingHorizontal: 16,
		paddingVertical: 11,
		borderRadius: 10,
	},
	sendBtnDisabled: { opacity: 0.45 },
	sendBtnText: { color: "#fff", fontSize: 14, fontWeight: "700" },
});
