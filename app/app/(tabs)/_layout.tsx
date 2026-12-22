import React from "react";
import { Tabs } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { useApp } from "../../src/store";
import { theme } from "../../src/theme";

export default function TabsLayout() {
	const { openCount } = useApp();

	return (
		<Tabs
			screenOptions={{
				tabBarActiveTintColor: theme.accent,
				tabBarInactiveTintColor: theme.inkMuted,
				tabBarStyle: {
					backgroundColor: theme.surface,
					borderTopColor: theme.border,
				},
				headerStyle: { backgroundColor: theme.surface },
				headerTintColor: theme.ink,
				headerTitleStyle: { fontWeight: "800" },
			}}
		>
			<Tabs.Screen
				name="index"
				options={{
					title: "Blockers",
					tabBarBadge: openCount > 0 ? openCount : undefined,
					tabBarIcon: ({ color, size }) => (
						<Ionicons
							name="notifications-outline"
							size={size}
							color={color ? String(color) : theme.inkMuted}
						/>
					),
				}}
			/>
			<Tabs.Screen
				name="boards"
				options={{
					title: "Boards",
					tabBarIcon: ({ color, size }) => (
						<Ionicons
							name="grid-outline"
							size={size}
							color={color ? String(color) : theme.inkMuted}
						/>
					),
				}}
			/>
			<Tabs.Screen
				name="settings"
				options={{
					title: "Settings",
					tabBarIcon: ({ color, size }) => (
						<Ionicons
							name="settings-outline"
							size={size}
							color={color ? String(color) : theme.inkMuted}
						/>
					),
				}}
			/>
		</Tabs>
	);
}
