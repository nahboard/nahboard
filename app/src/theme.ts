export const theme = {
	bg: "#F6F7F9",
	surface: "#FFFFFF",
	surfaceSubtle: "#EEF0F4",
	ink: "#0F172A",
	inkSecondary: "#475569",
	inkMuted: "#94A3B8",
	border: "rgba(15, 23, 42, 0.09)",
	accent: "#2563EB",
	accentSoft: "rgba(37, 99, 235, 0.11)",
	green: "#059669",
	greenSoft: "rgba(5, 150, 105, 0.12)",
	orange: "#D97706",
	orangeSoft: "rgba(217, 119, 6, 0.12)",
	red: "#DC2626",
	redSoft: "rgba(220, 38, 38, 0.11)",
};

export function formatRelativeTime(iso: string): string {
	const ts = Date.parse(iso);
	if (Number.isNaN(ts)) return "";
	const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
	if (diffSec < 60) return "just now";
	const mins = Math.floor(diffSec / 60);
	if (mins < 60) return `${mins}m ago`;
	const hrs = Math.floor(mins / 60);
	if (hrs < 24) return `${hrs}h ago`;
	const days = Math.floor(hrs / 24);
	if (days < 7) return `${days}d ago`;
	return new Date(ts).toLocaleDateString();
}
