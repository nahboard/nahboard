import React, { useState } from "react";
import {
	ActivityIndicator,
	KeyboardAvoidingView,
	Platform,
	Pressable,
	SafeAreaView,
	ScrollView,
	StyleSheet,
	Text,
	TextInput,
	View,
} from "react-native";
import { useApp } from "./store";
import { theme } from "./theme";

export function ConnectView() {
	const { serverUrl, connect, isConnecting, errorMessage } = useApp();
	const [urlInput, setUrlInput] = useState(serverUrl);
	const [tokenInput, setTokenInput] = useState("");

	const submit = () => {
		void connect(urlInput, tokenInput, true);
	};

	return (
		<SafeAreaView style={styles.safe}>
			<KeyboardAvoidingView
				style={styles.flex}
				behavior={Platform.OS === "ios" ? "padding" : undefined}
			>
				<ScrollView contentContainerStyle={styles.container} keyboardShouldPersistTaps="handled">
					<View style={styles.card}>
						<View style={styles.brandRow}>
							<View style={styles.badge}>
								<Text style={styles.badgeText}>N</Text>
							</View>
							<View>
								<Text style={styles.eyebrow}>NAHBOARD</Text>
								<Text style={styles.title}>Connect to Nahboard</Text>
							</View>
						</View>

						<Text style={styles.subtitle}>
							Sign in with your Nahboard API token to receive blocker ping notifications and reply
							directly to agents.
						</Text>

						{errorMessage ? (
							<View style={styles.errorBox}>
								<Text style={styles.errorText}>{errorMessage}</Text>
							</View>
						) : null}

						<Text style={styles.label}>Server URL</Text>
						<TextInput
							style={styles.input}
							value={urlInput}
							onChangeText={setUrlInput}
							autoCapitalize="none"
							autoCorrect={false}
							keyboardType="url"
							placeholder="https://nahboard.example.com"
						/>

						<Text style={styles.label}>API Token</Text>
						<TextInput
							style={[styles.input, styles.mono]}
							value={tokenInput}
							onChangeText={setTokenInput}
							autoCapitalize="none"
							autoCorrect={false}
							secureTextEntry
							placeholder="nhb_..."
							onSubmitEditing={submit}
						/>

						<Pressable
							style={[styles.button, isConnecting && styles.buttonDisabled]}
							onPress={submit}
							disabled={isConnecting}
						>
							{isConnecting ? (
								<ActivityIndicator color="#fff" />
							) : (
								<Text style={styles.buttonText}>Connect</Text>
							)}
						</Pressable>

						<Text style={styles.hint}>
							Tip: Copy your token from ~/.config/boards/credentials.json, or open a
							boards://connect?token=... link on iOS.
						</Text>
					</View>
				</ScrollView>
			</KeyboardAvoidingView>
		</SafeAreaView>
	);
}

const styles = StyleSheet.create({
	safe: { flex: 1, backgroundColor: theme.bg },
	flex: { flex: 1 },
	container: {
		flexGrow: 1,
		justifyContent: "center",
		alignItems: "center",
		padding: 20,
	},
	card: {
		width: "100%",
		maxWidth: 440,
		backgroundColor: theme.surface,
		borderRadius: 16,
		padding: 24,
		borderWidth: 1,
		borderColor: theme.border,
	},
	brandRow: { flexDirection: "row", alignItems: "center", gap: 12, marginBottom: 12 },
	badge: {
		width: 38,
		height: 38,
		borderRadius: 10,
		backgroundColor: theme.ink,
		alignItems: "center",
		justifyContent: "center",
	},
	badgeText: { color: "#fff", fontSize: 18, fontWeight: "800" },
	eyebrow: { fontSize: 11, fontWeight: "700", letterSpacing: 1, color: theme.inkMuted },
	title: { fontSize: 22, fontWeight: "800", color: theme.ink },
	subtitle: { fontSize: 14, color: theme.inkSecondary, lineHeight: 20, marginBottom: 18 },
	errorBox: {
		backgroundColor: theme.redSoft,
		borderRadius: 10,
		padding: 12,
		marginBottom: 14,
	},
	errorText: { color: theme.red, fontSize: 13, fontWeight: "500" },
	label: { fontSize: 12, fontWeight: "700", color: theme.inkSecondary, marginBottom: 6 },
	input: {
		borderWidth: 1,
		borderColor: theme.border,
		borderRadius: 10,
		paddingHorizontal: 12,
		paddingVertical: 11,
		fontSize: 14,
		color: theme.ink,
		backgroundColor: theme.bg,
		marginBottom: 14,
	},
	mono: { fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }) },
	button: {
		backgroundColor: theme.ink,
		borderRadius: 10,
		paddingVertical: 13,
		alignItems: "center",
		marginTop: 4,
	},
	buttonDisabled: { opacity: 0.6 },
	buttonText: { color: "#fff", fontSize: 15, fontWeight: "700" },
	hint: { fontSize: 12, color: theme.inkMuted, marginTop: 14, lineHeight: 17 },
});
