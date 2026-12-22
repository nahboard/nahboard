import React, { useState } from "react";
import {
	ActivityIndicator,
	Platform,
	Pressable,
	RefreshControl,
	ScrollView,
	StyleSheet,
	Text,
	TextInput,
	View,
} from "react-native";
import { useRouter } from "expo-router";
import { useApp } from "../../src/store";
import { formatRelativeTime, theme } from "../../src/theme";
import type { SearchHit } from "../../src/types";

export default function BoardsScreen() {
	const router = useRouter();
	const {
		client,
		orgs,
		selectedOrgSlug,
		orgDetail,
		isLoadingHierarchy,
		refreshHierarchy,
		selectOrg,
	} = useApp();

	const [query, setQuery] = useState("");
	const [searching, setSearching] = useState(false);
	const [hits, setHits] = useState<SearchHit[] | null>(null);

	const runSearch = async () => {
		const trimmed = query.trim();
		if (!trimmed || !client || !selectedOrgSlug) {
			setHits(null);
			return;
		}
		setSearching(true);
		try {
			const res = await client.searchEntries(selectedOrgSlug, trimmed, 25);
			setHits(res.hits);
		} finally {
			setSearching(false);
		}
	};

	return (
		<ScrollView
			style={styles.root}
			contentContainerStyle={styles.content}
			refreshControl={
				<RefreshControl refreshing={isLoadingHierarchy} onRefresh={() => void refreshHierarchy()} />
			}
		>
			{orgs.length > 1 ? (
				<View style={styles.orgRow}>
					{orgs.map((o) => {
						const active = o.slug === selectedOrgSlug;
						return (
							<Pressable
								key={o.id}
								style={[styles.orgPill, active && styles.orgPillActive]}
								onPress={() => void selectOrg(o.slug)}
							>
								<Text style={[styles.orgPillText, active && styles.orgPillTextActive]}>
									{o.name}
								</Text>
							</Pressable>
						);
					})}
				</View>
			) : null}

			<View style={styles.searchBar}>
				<TextInput
					style={styles.searchInput}
					value={query}
					onChangeText={(v) => {
						setQuery(v);
						if (!v.trim()) setHits(null);
					}}
					placeholder={`Search ${selectedOrgSlug || "org"} boards…`}
					returnKeyType="search"
					onSubmitEditing={() => void runSearch()}
				/>
				<Pressable style={styles.searchBtn} onPress={() => void runSearch()}>
					<Text style={styles.searchBtnText}>{searching ? "…" : "Search"}</Text>
				</Pressable>
			</View>

			{hits !== null ? (
				<View style={styles.section}>
					<View style={styles.sectionHead}>
						<Text style={styles.sectionTitle}>Search Results ({hits.length})</Text>
						<Pressable
							onPress={() => {
								setQuery("");
								setHits(null);
							}}
						>
							<Text style={styles.clearLink}>Clear</Text>
						</Pressable>
					</View>
					{hits.length === 0 ? (
						<View style={styles.card}>
							<Text style={styles.muted}>No matches for “{query}”.</Text>
						</View>
					) : (
						hits.map((hit) => (
							<Pressable
								key={hit.entryId}
								style={styles.card}
								onPress={() =>
									router.push(
										`/thread/${encodeURIComponent(hit.threadId || hit.entryId)}?org=${encodeURIComponent(
											selectedOrgSlug,
										)}`,
									)
								}
							>
								<View style={styles.rowBetween}>
									<Text style={styles.locText}>{hit.location}</Text>
									<Text style={styles.timeText}>{formatRelativeTime(hit.createdAt)}</Text>
								</View>
								<Text style={styles.cardTitle}>{hit.title}</Text>
								<Text style={styles.snippetText} numberOfLines={3}>
									{hit.snippet.replace(/\[\[|\]\]/g, "")}
								</Text>
								<Text style={styles.monoSmall}>{hit.sender.chatId}</Text>
							</Pressable>
						))
					)}
				</View>
			) : null}

			{isLoadingHierarchy && !orgDetail ? (
				<ActivityIndicator style={{ marginTop: 32 }} color={theme.ink} />
			) : orgDetail ? (
				<>
					<View style={styles.section}>
						<Text style={styles.sectionTitle}>{orgDetail.org.name} · Org Channels</Text>
						<View style={styles.listCard}>
							{orgDetail.channels.map((ch, idx) => (
								<Pressable
									key={ch.id}
									style={[styles.channelRow, idx > 0 && styles.channelRowBorder]}
									onPress={() =>
										router.push(
											`/channel/${encodeURIComponent(ch.id)}?org=${encodeURIComponent(
												orgDetail.org.slug,
											)}&label=${encodeURIComponent(`${orgDetail.org.slug}/#${ch.slug}`)}`,
										)
									}
								>
									<Text style={styles.hash}>#</Text>
									<View style={styles.flex}>
										<Text style={styles.channelName}>{ch.slug}</Text>
										{ch.description ? <Text style={styles.muted}>{ch.description}</Text> : null}
									</View>
									<Text style={styles.chevron}>›</Text>
								</Pressable>
							))}
						</View>
					</View>

					<View style={styles.section}>
						<Text style={styles.sectionTitle}>Workspaces ({orgDetail.workspaces.length})</Text>
						{orgDetail.workspaces.map((ws) => (
							<View key={ws.id} style={styles.wsCard}>
								<Text style={styles.wsName}>{ws.name}</Text>
								{ws.channels.map((ch, idx) => (
									<Pressable
										key={ch.id}
										style={[styles.channelRow, idx > 0 && styles.channelRowBorder]}
										onPress={() =>
											router.push(
												`/channel/${encodeURIComponent(ch.id)}?org=${encodeURIComponent(
													orgDetail.org.slug,
												)}&label=${encodeURIComponent(`${ws.slug}/#${ch.slug}`)}`,
											)
										}
									>
										<Text style={styles.hash}>#</Text>
										<Text style={[styles.channelName, styles.flex]}>{ch.slug}</Text>
										<Text style={styles.chevron}>›</Text>
									</Pressable>
								))}
							</View>
						))}
					</View>
				</>
			) : null}
		</ScrollView>
	);
}

const styles = StyleSheet.create({
	root: { flex: 1, backgroundColor: theme.bg },
	flex: { flex: 1 },
	content: {
		padding: 16,
		paddingBottom: 44,
		gap: 16,
		maxWidth: 860,
		width: "100%",
		alignSelf: "center",
	},
	orgRow: { flexDirection: "row", gap: 8, flexWrap: "wrap" },
	orgPill: {
		paddingHorizontal: 12,
		paddingVertical: 7,
		borderRadius: 9,
		backgroundColor: theme.surface,
		borderWidth: 1,
		borderColor: theme.border,
	},
	orgPillActive: { backgroundColor: theme.ink, borderColor: theme.ink },
	orgPillText: { fontSize: 13, fontWeight: "700", color: theme.inkSecondary },
	orgPillTextActive: { color: "#fff" },
	searchBar: { flexDirection: "row", gap: 8 },
	searchInput: {
		flex: 1,
		backgroundColor: theme.surface,
		borderWidth: 1,
		borderColor: theme.border,
		borderRadius: 10,
		paddingHorizontal: 12,
		paddingVertical: 10,
		fontSize: 14,
		color: theme.ink,
	},
	searchBtn: {
		backgroundColor: theme.ink,
		borderRadius: 10,
		paddingHorizontal: 14,
		justifyContent: "center",
	},
	searchBtnText: { color: "#fff", fontSize: 13.5, fontWeight: "700" },
	section: { gap: 8 },
	sectionHead: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
	sectionTitle: {
		fontSize: 12,
		fontWeight: "800",
		textTransform: "uppercase",
		letterSpacing: 0.7,
		color: theme.inkSecondary,
	},
	clearLink: { fontSize: 13, fontWeight: "700", color: theme.accent },
	listCard: {
		backgroundColor: theme.surface,
		borderRadius: 14,
		borderWidth: 1,
		borderColor: theme.border,
		overflow: "hidden",
	},
	wsCard: {
		backgroundColor: theme.surface,
		borderRadius: 14,
		borderWidth: 1,
		borderColor: theme.border,
		paddingTop: 12,
		overflow: "hidden",
	},
	wsName: {
		fontSize: 14,
		fontWeight: "800",
		color: theme.ink,
		paddingHorizontal: 14,
		paddingBottom: 6,
	},
	channelRow: {
		flexDirection: "row",
		alignItems: "center",
		gap: 10,
		paddingHorizontal: 14,
		paddingVertical: 12,
	},
	channelRowBorder: { borderTopWidth: 1, borderTopColor: theme.border },
	hash: { fontSize: 16, fontWeight: "800", color: theme.accent },
	channelName: { fontSize: 15, fontWeight: "600", color: theme.ink },
	chevron: { fontSize: 18, color: theme.inkMuted },
	card: {
		backgroundColor: theme.surface,
		borderRadius: 12,
		borderWidth: 1,
		borderColor: theme.border,
		padding: 13,
		gap: 5,
	},
	rowBetween: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
	locText: {
		fontSize: 11.5,
		fontWeight: "700",
		color: theme.accent,
		fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
	},
	timeText: { fontSize: 11.5, color: theme.inkMuted },
	cardTitle: { fontSize: 14.5, fontWeight: "700", color: theme.ink },
	snippetText: { fontSize: 13, color: theme.inkSecondary, lineHeight: 18 },
	monoSmall: {
		fontSize: 11,
		color: theme.inkMuted,
		fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
	},
	muted: { fontSize: 13, color: theme.inkSecondary },
});
