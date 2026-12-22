export interface SecretFinding {
	category: "secret";
	rule: string;
	sample: string;
}

interface SecretRule {
	name: string;
	pattern: RegExp;
}

const SECRET_RULES: SecretRule[] = [
	{ name: "private_key", pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
	{ name: "aws_access_key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
	{ name: "github_token", pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/ },
	{ name: "github_pat", pattern: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/ },
	{ name: "openai_key", pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/ },
	{ name: "anthropic_key", pattern: /\bsk-ant-[A-Za-z0-9_-]{24,}\b/ },
	{ name: "stripe_webhook", pattern: /\bwhsec_[A-Za-z0-9]{16,}\b/ },
	{ name: "stripe_live_key", pattern: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/ },
	{ name: "slack_token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/ },
	{ name: "board_token", pattern: /\b(?:brd|ing|nhb|ses|dvc|mlk|ost)_[a-f0-9]{48}\b/ },
	{ name: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/ },
];

function redactSample(match: string): string {
	if (match.length <= 10) return "***";
	return `${match.slice(0, 4)}...${match.slice(-3)}`;
}

// Deterministic scan to prevent accidental pasting of raw API keys or credentials.
export function scanForSecrets(text: string): SecretFinding[] {
	const findings: SecretFinding[] = [];
	for (const rule of SECRET_RULES) {
		const match = rule.pattern.exec(text);
		if (match) {
			findings.push({
				category: "secret",
				rule: rule.name,
				sample: redactSample(match[0]),
			});
		}
	}
	return findings;
}
