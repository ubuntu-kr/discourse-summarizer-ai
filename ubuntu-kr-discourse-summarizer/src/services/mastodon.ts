import type { Env, PlatformResult } from "../types";
import { AI_DISCLOSURE, countGraphemes } from "./summarizer";

function normalizeInstanceUrl(rawUrl: string): string {
	const trimmed = rawUrl.trim().replace(/\/+$/, "");
	if (!trimmed) return "";
	if (/^https?:\/\//i.test(trimmed)) return trimmed;
	return `https://${trimmed}`;
}

function normalizeAccessToken(rawToken: string): string {
	return rawToken.trim().replace(/^Bearer\s+/i, "").trim();
}

/**
 * Mastodon default status limit is 500 chars (URLs count as 23 chars on standard instances).
 * Preserve trailing hashtags, URL, and AI disclosure if trimming is ever needed.
 */
function fitTextForMastodon(text: string, maxChars = 500): string {
	const countWithUrlNorm = (s: string) =>
		countGraphemes(s.replace(/https?:\/\/\S+/g, "X".repeat(23)));

	if (countWithUrlNorm(text) <= maxChars) return text;

	const lines = text.split("\n");
	const trailing: string[] = [];
	while (lines.length > 1) {
		const last = lines[lines.length - 1]?.trim() ?? "";
		if (
			last === "" ||
			last === AI_DISCLOSURE ||
			last.startsWith("※ ") ||
			last.startsWith("http") ||
			last.startsWith("#")
		) {
			trailing.unshift(lines.pop()!);
		} else {
			break;
		}
	}

	const body = lines.join("\n").trim();
	const suffixContent = trailing.join("\n").trim();
	const suffix = suffixContent ? `\n\n${suffixContent}` : "";
	const budget = Math.max(20, maxChars - countWithUrlNorm(suffix) - 3);

	const chars = Array.from(body);
	const cut = chars.slice(0, budget).join("");
	const lastSpace = cut.lastIndexOf(" ");
	const trimmedBody = (lastSpace > cut.length * 0.5 ? cut.slice(0, lastSpace) : cut).trimEnd();
	return `${trimmedBody}...${suffix}`;
}

function formatMastodonError(status: number, rawBody: string): string {
	let detail = rawBody.slice(0, 200);
	try {
		const parsed = JSON.parse(rawBody) as { error?: string; error_description?: string };
		if (parsed.error) {
			detail = parsed.error_description
				? `${parsed.error} (${parsed.error_description})`
				: parsed.error;
		}
	} catch {
		// keep raw body snippet
	}

	if (status === 401) {
		return `HTTP 401: ${detail} — 토큰 만료/무효 또는 인스턴스 URL 불일치 (마스토돈 설정 → 개발에서 토큰 재확인 필요)`;
	}
	if (status === 403) {
		return `HTTP 403: ${detail} — 앱 권한에 write:statuses 스코프 필요`;
	}
	return `HTTP ${status}: ${detail}`;
}

export async function postToMastodon(
	env: Env,
	text: string,
	options?: { idempotencyKey?: string },
): Promise<PlatformResult> {
	try {
		const baseUrl = normalizeInstanceUrl(env.MASTODON_INSTANCE_URL || "");
		const accessToken = normalizeAccessToken(env.MASTODON_ACCESS_TOKEN || "");

		if (!baseUrl || !accessToken) {
			return { platform: "mastodon", success: false, error: "발송 안 함 (env 없음)" };
		}

		const url = `${baseUrl}/api/v1/statuses`;
		const statusText = fitTextForMastodon(text);
		const headers: Record<string, string> = {
			Authorization: `Bearer ${accessToken}`,
			"Content-Type": "application/json",
			Accept: "application/json",
			"User-Agent": "ubuntu-kr-discourse-summarizer/1.0 (+https://discourse.ubuntu-kr.org)",
		};

		if (options?.idempotencyKey) {
			headers["Idempotency-Key"] = options.idempotencyKey;
		}

		const response = await fetch(url, {
			method: "POST",
			headers,
			body: JSON.stringify({
				status: statusText,
				visibility: "public",
				language: "ko",
			}),
			signal: AbortSignal.timeout(10000),
		});

		if (!response.ok) {
			const body = await response.text();
			return {
				platform: "mastodon",
				success: false,
				error: formatMastodonError(response.status, body),
			};
		}

		const data = (await response.json()) as { url?: string; uri?: string };
		return {
			platform: "mastodon",
			success: true,
			url: data.url || data.uri || baseUrl,
		};
	} catch (err) {
		return {
			platform: "mastodon",
			success: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

function extractMastodonStatusId(statusUrl: string): string | null {
	const match = statusUrl.match(/\/(\d+)(?:\/)?(?:\?.*)?$/);
	return match?.[1] ?? null;
}

export async function deleteFromMastodon(
	env: Env,
	statusUrl: string,
): Promise<PlatformResult> {
	const statusId = extractMastodonStatusId(statusUrl);
	if (!statusId) {
		return { platform: "mastodon", success: false, error: `상태 ID 추출 실패: ${statusUrl}` };
	}

	try {
		const baseUrl = normalizeInstanceUrl(env.MASTODON_INSTANCE_URL || "");
		const accessToken = normalizeAccessToken(env.MASTODON_ACCESS_TOKEN || "");
		if (!baseUrl || !accessToken) {
			return { platform: "mastodon", success: false, error: "삭제 불가 (env 없음)" };
		}

		const response = await fetch(`${baseUrl}/api/v1/statuses/${statusId}`, {
			method: "DELETE",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				Accept: "application/json",
				"User-Agent": "ubuntu-kr-discourse-summarizer/1.0 (+https://discourse.ubuntu-kr.org)",
			},
			signal: AbortSignal.timeout(10000),
		});

		if (response.ok || response.status === 404) {
			return { platform: "mastodon", success: true };
		}

		const body = await response.text();
		return {
			platform: "mastodon",
			success: false,
			error: formatMastodonError(response.status, body),
		};
	} catch (err) {
		return {
			platform: "mastodon",
			success: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}
