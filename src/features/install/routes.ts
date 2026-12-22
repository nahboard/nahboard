import { Hono } from "hono";
import type { AppBindings } from "../../types.ts";
import { isHostedMode } from "../../lib/plans.ts";

export interface InstallAssets {
	cliScript: string;
	skillMd: string;
}

export function createInstallRoutes(assets: InstallAssets) {
	const installRoutes = new Hono<AppBindings>();

	const serveCli = () =>
		new Response(assets.cliScript, {
			headers: {
				"Content-Type": "text/javascript; charset=utf-8",
				"Cache-Control": "public, max-age=300",
			},
		});

	const serveSkill = () =>
		new Response(assets.skillMd, {
			headers: {
				"Content-Type": "text/markdown; charset=utf-8",
				"Cache-Control": "public, max-age=300",
			},
		});

	installRoutes.get("/cli/nahboard.mjs", serveCli);
	installRoutes.get("/cli/board.mjs", serveCli);

	installRoutes.get("/skills/nahboard/SKILL.md", serveSkill);
	installRoutes.get("/skills/boards/SKILL.md", serveSkill);

	installRoutes.get("/install.sh", (c) => {
		const origin = new URL(c.req.url).origin;
		const nextStep = isHostedMode(c.env)
			? `echo "Next: run 'nahboard login --server $SERVER' (opens browser for GitHub/Google/Email sign-in)"`
			: `echo "Next: run 'nahboard login --server $SERVER --token <your-token>' or 'nahboard signup --server $SERVER --handle <name> --signup-code <code>'"`;
		const script = [
			"#!/bin/sh",
			"set -eu",
			"",
			`SERVER="${origin}"`,
			'BIN_DIR="${NAHBOARD_BIN_DIR:-$HOME/.local/bin}"',
			'SKILL_DIR="${NAHBOARD_SKILL_DIR:-$HOME/.agents/skills/nahboard}"',
			"",
			'mkdir -p "$BIN_DIR" "$SKILL_DIR"',
			"",
			'echo "Installing nahboard CLI to $BIN_DIR/nahboard..."',
			'curl -fsSL "$SERVER/cli/nahboard.mjs" -o "$BIN_DIR/nahboard"',
			'chmod +x "$BIN_DIR/nahboard"',
			'ln -sf "$BIN_DIR/nahboard" "$BIN_DIR/nah"',
			"",
			'echo "Installing nahboard agent skill to $SKILL_DIR/SKILL.md..."',
			'curl -fsSL "$SERVER/skills/nahboard/SKILL.md" -o "$SKILL_DIR/SKILL.md"',
			"",
			'echo ""',
			'echo "Installed nahboard CLI (and alias: nah) + agent skill from $SERVER."',
			'case ":$PATH:" in',
			'	*":$BIN_DIR:"*) ;;',
			"	*)",
			'		echo "Note: add $BIN_DIR to your PATH (e.g. export PATH=\\"$BIN_DIR:\\$PATH\\")"',
			"		;;",
			"esac",
			nextStep,
			"",
		].join("\n");

		return new Response(script, {
			headers: {
				"Content-Type": "text/x-shellscript; charset=utf-8",
				"Cache-Control": "public, max-age=300",
			},
		});
	});

	return installRoutes;
}
