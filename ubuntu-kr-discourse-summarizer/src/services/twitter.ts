import type { Env, PlatformResult } from "../types";

const X_TWEETS_URL = "https://api.x.com/2/tweets";
const X_OAUTH2_TOKEN_URL = "https://api.x.com/2/oauth2/token";
const PROVIDER_KEY = "twitter";

interface OAuthTokenRow {
	provider: string;
	access_token: string;
	refresh_token: string | null;
	expires_at: number;
	scope: string | null;
	updated_at: string | null;
}

export interface XOAuthTokenResponse {
	token_type?: string;
	expires_in?: number;
	access_token: string;
	refresh_token?: string;
	scope?: string;
}

export function hasTwitterOAuth2Config(env: Env): boolean {
	return Boolean(env.TWITTER_CLIENT_ID && env.TWITTER_CLIENT_SECRET);
}

export function hasTwitterOAuth1Config(env: Env): boolean {
	return Boolean(
		env.TWITTER_API_KEY &&
			env.TWITTER_API_SECRET &&
			env.TWITTER_ACCESS_TOKEN &&
			env.TWITTER_ACCESS_SECRET,
	);
}

export function hasTwitterConfig(env: Env): boolean {
	return hasTwitterOAuth2Config(env) || hasTwitterOAuth1Config(env);
}

export function buildBasicAuthHeader(clientId: string, clientSecret: string): string {
	return `Basic ${btoa(`${clientId}:${clientSecret}`)}`;
}

export async function saveTwitterOAuthTokens(
	env: Env,
	tokens: XOAuthTokenResponse,
	fallbackRefreshToken?: string | null,
): Promise<void> {
	const nowSec = Math.floor(Date.now() / 1000);
	const expiresIn = typeof tokens.expires_in === "number" && tokens.expires_in > 0 ? tokens.expires_in : 7200;
	const expiresAt = nowSec + expiresIn;
	const refreshToken = tokens.refresh_token || fallbackRefreshToken || null;

	await env.DB.prepare(
		`INSERT INTO oauth_tokens (provider, access_token, refresh_token, expires_at, scope, updated_at)
		 VALUES (?, ?, ?, ?, ?, datetime('now'))
		 ON CONFLICT(provider) DO UPDATE SET
		   access_token = excluded.access_token,
		   refresh_token = COALESCE(excluded.refresh_token, oauth_tokens.refresh_token),
		   expires_at = excluded.expires_at,
		   scope = COALESCE(excluded.scope, oauth_tokens.scope),
		   updated_at = datetime('now')`,
	)
		.bind(PROVIDER_KEY, tokens.access_token, refreshToken, expiresAt, tokens.scope ?? null)
		.run();
}

async function refreshTwitterOAuth2Token(
	env: Env,
	refreshToken: string,
): Promise<{ ok: true; accessToken: string } | { ok: false; error: string }> {
	if (!env.TWITTER_CLIENT_ID || !env.TWITTER_CLIENT_SECRET) {
		return { ok: false, error: "TWITTER_CLIENT_ID / TWITTER_CLIENT_SECRET 미설정" };
	}

	const body = new URLSearchParams({
		grant_type: "refresh_token",
		refresh_token: refreshToken,
		client_id: env.TWITTER_CLIENT_ID,
	});

	const res = await fetch(X_OAUTH2_TOKEN_URL, {
		method: "POST",
		headers: {
			Authorization: buildBasicAuthHeader(env.TWITTER_CLIENT_ID, env.TWITTER_CLIENT_SECRET),
			"Content-Type": "application/x-www-form-urlencoded",
		},
		body: body.toString(),
		signal: AbortSignal.timeout(10000),
	});

	if (!res.ok) {
		const errText = await res.text();
		return {
			ok: false,
			error: `X OAuth2 토큰 갱신 실패: HTTP ${res.status}: ${errText}`,
		};
	}

	const data = (await res.json()) as XOAuthTokenResponse;
	if (!data.access_token) {
		return { ok: false, error: "X OAuth2 토큰 응답에 access_token이 없습니다" };
	}

	await saveTwitterOAuthTokens(env, data, refreshToken);
	return { ok: true, accessToken: data.access_token };
}

async function getValidOAuth2AccessToken(
	env: Env,
	forceRefresh = false,
): Promise<{ ok: true; accessToken: string; refreshToken: string | null } | { ok: false; error: string }> {
	const row = await env.DB.prepare("SELECT * FROM oauth_tokens WHERE provider = ?")
		.bind(PROVIDER_KEY)
		.first<OAuthTokenRow>();

	if (!row) {
		return {
			ok: false,
			error: "X OAuth 2.0 미연동 (/oauth/x/start 에서 최초 1회 인증 필요)",
		};
	}

	const nowSec = Math.floor(Date.now() / 1000);
	const needsRefresh = forceRefresh || nowSec >= row.expires_at - 300;

	if (!needsRefresh) {
		return { ok: true, accessToken: row.access_token, refreshToken: row.refresh_token };
	}

	if (!row.refresh_token) {
		return {
			ok: false,
			error: "X OAuth 2.0 토큰 만료 및 refresh_token 없음 (/oauth/x/start 재인증 필요)",
		};
	}

	const refreshed = await refreshTwitterOAuth2Token(env, row.refresh_token);
	if (refreshed.ok === false) {
		return refreshed;
	}

	return { ok: true, accessToken: refreshed.accessToken, refreshToken: row.refresh_token };
}

async function postTweetWithBearer(
	accessToken: string,
	text: string,
): Promise<{ status: number; ok: boolean; body: string }> {
	const response = await fetch(X_TWEETS_URL, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${accessToken}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ text }),
		signal: AbortSignal.timeout(10000),
	});

	const body = await response.text();
	return { status: response.status, ok: response.ok, body };
}

async function postToTwitterOAuth2(env: Env, text: string): Promise<PlatformResult> {
	const tokenResult = await getValidOAuth2AccessToken(env, false);
	if (tokenResult.ok === false) {
		return { platform: "twitter", success: false, error: tokenResult.error };
	}

	let res = await postTweetWithBearer(tokenResult.accessToken, text);

	// If token was unexpectedly rejected with 401, force-refresh once and retry
	if (res.status === 401 && tokenResult.refreshToken) {
		const retriedToken = await getValidOAuth2AccessToken(env, true);
		if (retriedToken.ok === false) {
			return { platform: "twitter", success: false, error: retriedToken.error };
		}
		res = await postTweetWithBearer(retriedToken.accessToken, text);
	}

	if (!res.ok) {
		return {
			platform: "twitter",
			success: false,
			error: `HTTP ${res.status}: ${res.body}`,
		};
	}

	const data = JSON.parse(res.body) as { data: { id: string } };
	return {
		platform: "twitter",
		success: true,
		url: `https://x.com/i/web/status/${data.data.id}`,
	};
}

// --- Legacy OAuth 1.0a support (for apps created before 2026-12-01) ---

function percentEncode(str: string): string {
	return encodeURIComponent(str).replace(
		/[!'()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
	);
}

function generateNonce(): string {
	const array = new Uint8Array(16);
	crypto.getRandomValues(array);
	return Array.from(array, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacSha1Sign(key: string, data: string): Promise<string> {
	const encoder = new TextEncoder();
	const cryptoKey = await crypto.subtle.importKey(
		"raw",
		encoder.encode(key),
		{ name: "HMAC", hash: "SHA-1" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign(
		"HMAC",
		cryptoKey,
		encoder.encode(data),
	);
	return btoa(String.fromCharCode(...new Uint8Array(signature)));
}

async function buildOAuth1Header(
	method: string,
	url: string,
	env: Env,
): Promise<string> {
	const oauthParams: Record<string, string> = {
		oauth_consumer_key: env.TWITTER_API_KEY!,
		oauth_nonce: generateNonce(),
		oauth_signature_method: "HMAC-SHA1",
		oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
		oauth_token: env.TWITTER_ACCESS_TOKEN!,
		oauth_version: "1.0",
	};

	const paramString = Object.keys(oauthParams)
		.sort()
		.map((k) => `${percentEncode(k)}=${percentEncode(oauthParams[k]!)}`)
		.join("&");

	const baseString = `${method}&${percentEncode(url)}&${percentEncode(paramString)}`;
	const signingKey = `${percentEncode(env.TWITTER_API_SECRET!)}&${percentEncode(env.TWITTER_ACCESS_SECRET!)}`;

	oauthParams.oauth_signature = await hmacSha1Sign(signingKey, baseString);

	const header = Object.keys(oauthParams)
		.sort()
		.map((k) => `${percentEncode(k)}="${percentEncode(oauthParams[k]!)}"`)
		.join(", ");

	return `OAuth ${header}`;
}

async function postToTwitterOAuth1(env: Env, text: string): Promise<PlatformResult> {
	const authorization = await buildOAuth1Header("POST", X_TWEETS_URL, env);

	const response = await fetch(X_TWEETS_URL, {
		method: "POST",
		headers: {
			Authorization: authorization,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ text }),
		signal: AbortSignal.timeout(10000),
	});

	if (!response.ok) {
		const body = await response.text();
		return {
			platform: "twitter",
			success: false,
			error: `HTTP ${response.status}: ${body}`,
		};
	}

	const data = (await response.json()) as { data: { id: string } };
	return {
		platform: "twitter",
		success: true,
		url: `https://x.com/i/web/status/${data.data.id}`,
	};
}

export async function postToTwitter(
	env: Env,
	text: string,
): Promise<PlatformResult> {
	try {
		if (hasTwitterOAuth2Config(env)) {
			return await postToTwitterOAuth2(env, text);
		}
		if (hasTwitterOAuth1Config(env)) {
			return await postToTwitterOAuth1(env, text);
		}
		return { platform: "twitter", success: false, error: "발송 안 함 (env 없음)" };
	} catch (err) {
		return {
			platform: "twitter",
			success: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

function extractTweetId(tweetUrl: string): string | null {
	const match = tweetUrl.match(/\/status\/(\d+)/);
	return match?.[1] ?? null;
}

async function deleteTweetWithBearer(
	accessToken: string,
	tweetId: string,
): Promise<{ status: number; ok: boolean; body: string }> {
	const response = await fetch(`${X_TWEETS_URL}/${tweetId}`, {
		method: "DELETE",
		headers: {
			Authorization: `Bearer ${accessToken}`,
		},
		signal: AbortSignal.timeout(10000),
	});
	const body = await response.text();
	return { status: response.status, ok: response.ok, body };
}

export async function deleteFromTwitter(
	env: Env,
	tweetUrl: string,
): Promise<PlatformResult> {
	const tweetId = extractTweetId(tweetUrl);
	if (!tweetId) {
		return { platform: "twitter", success: false, error: `트윗 ID 추출 실패: ${tweetUrl}` };
	}

	try {
		if (hasTwitterOAuth2Config(env)) {
			const tokenResult = await getValidOAuth2AccessToken(env, false);
			if (tokenResult.ok === false) {
				return { platform: "twitter", success: false, error: tokenResult.error };
			}

			let res = await deleteTweetWithBearer(tokenResult.accessToken, tweetId);
			if (res.status === 401 && tokenResult.refreshToken) {
				const retriedToken = await getValidOAuth2AccessToken(env, true);
				if (retriedToken.ok === false) {
					return { platform: "twitter", success: false, error: retriedToken.error };
				}
				res = await deleteTweetWithBearer(retriedToken.accessToken, tweetId);
			}

			if (res.ok || res.status === 404) {
				return { platform: "twitter", success: true };
			}
			return { platform: "twitter", success: false, error: `HTTP ${res.status}: ${res.body}` };
		}

		if (hasTwitterOAuth1Config(env)) {
			const deleteUrl = `${X_TWEETS_URL}/${tweetId}`;
			const authorization = await buildOAuth1Header("DELETE", deleteUrl, env);
			const res = await fetch(deleteUrl, {
				method: "DELETE",
				headers: { Authorization: authorization },
				signal: AbortSignal.timeout(10000),
			});
			if (res.ok || res.status === 404) {
				return { platform: "twitter", success: true };
			}
			const body = await res.text();
			return { platform: "twitter", success: false, error: `HTTP ${res.status}: ${body}` };
		}

		return { platform: "twitter", success: false, error: "삭제 불가 (env 없음)" };
	} catch (err) {
		return {
			platform: "twitter",
			success: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}
