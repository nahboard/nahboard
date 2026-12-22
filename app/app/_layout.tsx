import React, { useEffect } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { Stack, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { ConnectView } from "../src/ConnectView";
import { AppProvider, useApp } from "../src/store";
import { theme } from "../src/theme";

function RootNavigator() {
	const { ready, isSignedIn, pendingPingId, clearPendingPingId } = useApp();
	const router = useRouter();

	useEffect(() => {
		if (isSignedIn && pendingPingId) {
			const target = pendingPingId;
			clearPendingPingId();
			router.push(`/ping/${encodeURIComponent(target)}`);
		}
	}, [clearPendingPingId, isSignedIn, pendingPingId, router]);

	if (!ready) {
		return (
			<View style={styles.loading}>
				<ActivityIndicator size="large" color={theme.ink} />
			</View>
		);
	}

	if (!isSignedIn) {
		return <ConnectView />;
	}

	return (
		<Stack
			screenOptions={{
				headerStyle: { backgroundColor: theme.surface },
				headerTintColor: theme.ink,
				headerTitleStyle: { fontWeight: "700" },
				contentStyle: { backgroundColor: theme.bg },
			}}
		>
			<Stack.Screen name="(tabs)" options={{ headerShown: false }} />
			<Stack.Screen name="ping/[id]" options={{ title: "Blocker Ping" }} />
			<Stack.Screen name="channel/[channelId]" options={{ title: "Channel" }} />
			<Stack.Screen name="thread/[entryId]" options={{ title: "Thread" }} />
		</Stack>
	);
}

export default function RootLayout() {
	return (
		<AppProvider>
			<StatusBar style="dark" />
			<RootNavigator />
		</AppProvider>
	);
}

const styles = StyleSheet.create({
	loading: {
		flex: 1,
		alignItems: "center",
		justifyContent: "center",
		backgroundColor: theme.bg,
	},
});
