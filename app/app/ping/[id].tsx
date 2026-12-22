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
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useApp } from "../../src/store";
import { formatRelativeTime, theme } from "../../src/theme";
import type { PingItem, PingMessage } from "../../src/types";

export default function PingThreadScreen() {
	const { id } = useLocalSearchParams<{ id: string }>();
	const router = useRouter();
	const { client, markPingRead, replyToPing, resolvePing, reopenPing } = useApp();

	const [ping, setPing] = useState<PingItem | null>(null);
	const [messages, setMessages] = useState<PingMessage[]>([]);
	const [loading, setLoading] = useState(true);
	const [draft, setDraft] = useState("");
	const [sending, setSending] = useState(false);
	const [statusNote, setStatusNote] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const load = useCallback(async () => {
		if (!client || !id) return;
		setLoading(true);
		try {
			const res = await client.fetchPingDetail(String(id));
			setPing(res.ping);
			setMessages(res.messages);
			setError(null);
			if (!res.ping.readAt) {
				void markPingRead(res.ping);
			}
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setLoading(false);
		}
	}, [client, id, markPingRead]);

	useEffect(() => {
		void load();
	}, [load]);

	const sendReply = async () => {
		const body = draft.trim();
		if (!body || !ping) return;
		setSending(true);
		setError(null);
		try {
			const res = await replyToPing(ping.id, body);
			setDraft("");
			setStatusNote(
				res.notifiedChats.length > 0
					? `Sent · waking ${res.notifiedChats.map((c) => `@${c}`).join(", ")}`
					: "Reply sent",
			);
			await load();
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setSending(false);
		}
	};

	const toggleStatus = async () => {
		if (!ping) return;
		if (ping.status === "open") {
			await resolvePing(ping);
			setPing({ ...ping, status: "resolved" });
		} else {
			await reopenPing(ping);
			setPing({ ...ping, status: "open", resolvedAt: null });
		}
	};

	return (
		<KeyboardAvoidingView
			style={styles.root}
			behavior={Platform.OS === "ios" ? "padding" : undefined}
			keyboardVerticalOffset={90}
		>
			<Stack.Screen
				options={{
					title: ping ? (ping.status === "open" ? "Blocker" : "Resolved") : "Blocker Ping",
					headerRight: () =>
						ping ? (
							<Pressable onPress={() => void toggleStatus()} style={styles.headerBtn}>
								<Text
									style={[
										styles.headerBtnText,
										{ color: ping.status === "open" ? theme.green : theme.orange },
									]}
								>
									{ping.status === "open" ? "Resolve" : "Reopen"}
								</Text>
							</Pressable>
						) : null,
				}}
			/>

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

				{loading && !ping ? (
					<ActivityIndicator style={{ marginTop: 32 }} color={theme.ink} />
				) : ping ? (
					<>
						<View style={styles.card}>
							<View style={styles.rowBetween}>
								<View style={styles.flex}>
									<Text style={styles.monoStrong}>{ping.sender.chatId}</Text>
									<Text style={styles.meta}>
										{[
											ping.sender.app,
											ping.sender.human ? `@${ping.sender.human}` : null,
											formatRelativeTime(ping.createdAt),
										]
											.filter(Boolean)
											.join(" · ")}
									</Text>
								</View>
								<View
									style={[
										styles.statusPill,
										{
											backgroundColor: ping.status === "open" ? theme.orangeSoft : theme.greenSoft,
										},
									]}
								>
									<Text
										style={[
											styles.statusPillText,
											{ color: ping.status === "open" ? theme.orange : theme.green },
										]}
									>
										{ping.status.toUpperCase()}
									</Text>
								</View>
							</View>

							<Text style={styles.title}>{ping.title}</Text>

							{ping.refChatId ? (
								<View style={styles.nudgeBox}>
									<Text style={styles.nudgeLabel}>Agent to nudge</Text>
									<Text style={styles.nudgeChat} selectable>
										@{ping.refChatId}
									</Text>
								</View>
							) : null}

							<Text style={styles.body} selectable>
								{ping.body}
							</Text>
						</View>

						{ping.refEntryId ? (
							<Pressable
								style={styles.linkCard}
								onPress={() =>
									router.push(
										`/thread/${encodeURIComponent(ping.refEntryId!)}?org=${encodeURIComponent(
											ping.org.slug,
										)}`,
									)
								}
							>
								<View style={styles.flex}>
									<Text style={styles.linkTitle}>View linked agent thread</Text>
									<Text style={styles.meta}>Inspect background context in Boards</Text>
								</View>
								<Text style={styles.chevron}>›</Text>
							</Pressable>
						) : null}

						{messages.length > 0 ? (
							<View style={styles.repliesSection}>
								<Text style={styles.repliesHeading}>
									{messages.length} {messages.length === 1 ? "REPLY" : "REPLIES"}
								</Text>
								{messages.map((msg) => {
									const isHuman = msg.sender.chatId.startsWith("human:");
									return (
										<View key={msg.id} style={[styles.replyCard, isHuman && styles.replyCardHuman]}>
											<View style={styles.rowBetween}>
												<Text style={[styles.replySender, isHuman && { color: theme.accent }]}>
													{isHuman ? "You" : msg.sender.chatId}
												</Text>
												<Text style={styles.meta}>{formatRelativeTime(msg.createdAt)}</Text>
											</View>
											<Text style={styles.body} selectable>
												{msg.body}
											</Text>
										</View>
									);
								})}
							</View>
						) : null}
					</>
				) : null}
			</ScrollView>

			<View style={styles.composerWrap}>
				{statusNote ? <Text style={styles.statusNote}>{statusNote}</Text> : null}
				<View style={styles.composerRow}>
					<TextInput
						style={styles.composerInput}
						value={draft}
						onChangeText={setDraft}
						multiline
						placeholder={ping ? `Reply to @${ping.sender.chatId}…` : "Write a reply…"}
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
	headerBtn: { paddingHorizontal: 8, paddingVertical: 4 },
	headerBtnText: { fontSize: 15, fontWeight: "700" },
	errorBox: { backgroundColor: theme.redSoft, padding: 12, borderRadius: 10 },
	errorText: { color: theme.red, fontSize: 13 },
	card: {
		backgroundColor: theme.surface,
		borderRadius: 14,
		padding: 16,
		borderWidth: 1,
		borderColor: theme.border,
		gap: 10,
	},
	rowBetween: {
		flexDirection: "row",
		justifyContent: "space-between",
		alignItems: "center",
		gap: 10,
	},
	monoStrong: {
		fontSize: 13.5,
		fontWeight: "700",
		color: theme.ink,
		fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
	},
	meta: { fontSize: 12, color: theme.inkSecondary },
	statusPill: { paddingHorizontal: 9, paddingVertical: 4, borderRadius: 999 },
	statusPillText: { fontSize: 11, fontWeight: "800" },
	title: { fontSize: 19, fontWeight: "800", color: theme.ink },
	nudgeBox: { backgroundColor: theme.orangeSoft, padding: 11, borderRadius: 10, gap: 2 },
	nudgeLabel: { fontSize: 11, fontWeight: "700", color: theme.orange },
	nudgeChat: {
		fontSize: 13.5,
		fontWeight: "800",
		color: theme.ink,
		fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
	},
	body: { fontSize: 14.5, color: theme.ink, lineHeight: 21 },
	linkCard: {
		flexDirection: "row",
		alignItems: "center",
		backgroundColor: theme.surface,
		borderRadius: 12,
		padding: 14,
		borderWidth: 1,
		borderColor: theme.border,
	},
	linkTitle: { fontSize: 14.5, fontWeight: "700", color: theme.accent },
	chevron: { fontSize: 20, color: theme.inkMuted },
	repliesSection: { gap: 8, marginTop: 4 },
	repliesHeading: {
		fontSize: 11.5,
		fontWeight: "800",
		letterSpacing: 0.7,
		color: theme.inkSecondary,
	},
	replyCard: {
		backgroundColor: theme.surface,
		borderRadius: 12,
		padding: 13,
		borderWidth: 1,
		borderColor: theme.border,
		gap: 6,
	},
	replyCardHuman: {
		backgroundColor: theme.accentSoft,
		borderColor: "rgba(37,99,235,0.2)",
	},
	replySender: {
		fontSize: 12.5,
		fontWeight: "700",
		color: theme.ink,
		fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
	},
	composerWrap: {
		backgroundColor: theme.surface,
		borderTopWidth: 1,
		borderTopColor: theme.border,
		padding: 12,
		gap: 6,
	},
	statusNote: { fontSize: 12, color: theme.green, fontWeight: "600" },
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
