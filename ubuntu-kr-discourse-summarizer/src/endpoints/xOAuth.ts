import type { Context } from "hono";
import type { Env } from "../types";
import {
	buildBasicAuthHeader,
	saveTwitterOAuthTokens,
	type XOAuthTokenResponse,
} from "../services/twitter";

const X_AUTHORIZE_URL = "https://x.com/i/oauth2/authorize";
const X_TOKEN_URL = "https://api.x.com/2/oauth2/token";
const X_USERS_ME_URL = "https://api.x.com/2/users/me";
const X_SCOPES = "tweet.read tweet.write users.read offline.access";
const STATE_TTL_SECONDS = 600; // 10 minutes

interface OAuthStateRow {
	state: string;
	code_verifier: string;
	redirect_uri: string;
	created_at: number;
}

function toBase64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const b of bytes) {
		binary += String.fromCharCode(b);
	}
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function generateRandomBase64Url(numBytes: number): string {
	const bytes = new Uint8Array(numBytes);
	crypto.getRandomValues(bytes);
	return toBase64Url(bytes);
}

async function computeCodeChallenge(verifier: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(verifier),
	);
	return toBase64Url(new Uint8Array(digest));
}

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
	const encoder = new TextEncoder();
	const aHash = await crypto.subtle.digest("SHA-256", encoder.encode(a));
	const bHash = await crypto.subtle.digest("SHA-256", encoder.encode(b));
	const aBytes = new Uint8Array(aHash);
	const bBytes = new Uint8Array(bHash);
	let diff = 0;
	for (let i = 0; i < aBytes.length; i++) {
		diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
	}
	return diff === 0;
}

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function renderHtmlPage(title: string, bodyHtml: string, status = 200): Response {
	const html = `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; max-width: 560px; margin: 48px auto; padding: 0 20px; line-height: 1.6; color: #1f2937; }
    .card { border: 1px solid #e5e7eb; border-radius: 12px; padding: 24px; background: #fff; box-shadow: 0 2px 8px rgba(0,0,0,0.04); }
    code { background: #f3f4f6; padding: 2px 6px; border-radius: 4px; font-size: 0.9em; }
  </style>
</head>
<body>
  <div class="card">
    <h2>${escapeHtml(title)}</h2>
    ${bodyHtml}
  </div>
</body>
</html>`;
	return new Response(html, {
		status,
		headers: { "Content-Type": "text/html; charset=utf-8" },
	});
}

/**
 * Step 1 of one-time X OAuth 2.0 setup:
 *   https://<worker>/oauth/x/start?secret=<DISCOURSE_WEBHOOK_SECRET>
 */
export async function handleXOAuthStart(
	c: Context<{ Bindings: Env }>,
): Promise<Response> {
	const env = c.env;
	const providedSecret = c.req.query("secret") || c.req.header("X-Admin-Secret");
	if (!providedSecret || !env.DISCOURSE_WEBHOOK_SECRET) {
		return renderHtmlPage(
			"접근 거부",
			"<p><code>?secret=&lt;DISCOURSE_WEBHOOK_SECRET&gt;</code> 파라미터가 필요합니다.</p>",
			403,
		);
	}

	const valid = await constantTimeEqual(providedSecret, env.DISCOURSE_WEBHOOK_SECRET);
	if (!valid) {
		return renderHtmlPage("접근 거부", "<p>시크릿 값이 일치하지 않습니다.</p>", 403);
	}

	if (!env.TWITTER_CLIENT_ID || !env.TWITTER_CLIENT_SECRET) {
		return renderHtmlPage(
			"설정 누락",
			"<p><code>TWITTER_CLIENT_ID</code>와 <code>TWITTER_CLIENT_SECRET</code> 시크릿을 먼저 등록해 주세요.</p>",
			500,
		);
	}

	const state = generateRandomBase64Url(32);
	const codeVerifier = generateRandomBase64Url(48);
	const codeChallenge = await computeCodeChallenge(codeVerifier);
	const redirectUri = new URL("/oauth/x/callback", c.req.url).toString();
	const nowSec = Math.floor(Date.now() / 1000);

	// Clean up stale OAuth states and save current PKCE verifier
	await env.DB.prepare("DELETE FROM oauth_states WHERE created_at < ?")
		.bind(nowSec - STATE_TTL_SECONDS)
		.run();
	await env.DB.prepare(
		"INSERT INTO oauth_states (state, code_verifier, redirect_uri, created_at) VALUES (?, ?, ?, ?)",
	)
		.bind(state, codeVerifier, redirectUri, nowSec)
		.run();

	const authUrl = new URL(X_AUTHORIZE_URL);
	authUrl.searchParams.set("response_type", "code");
	authUrl.searchParams.set("client_id", env.TWITTER_CLIENT_ID);
	authUrl.searchParams.set("redirect_uri", redirectUri);
	authUrl.searchParams.set("scope", X_SCOPES);
	authUrl.searchParams.set("state", state);
	authUrl.searchParams.set("code_challenge", codeChallenge);
	authUrl.searchParams.set("code_challenge_method", "S256");

	return c.redirect(authUrl.toString(), 302);
}

/**
 * Step 2 of one-time X OAuth 2.0 setup:
 *   Callback URI registered in X Developer Portal -> /oauth/x/callback
 */
export async function handleXOAuthCallback(
	c: Context<{ Bindings: Env }>,
): Promise<Response> {
	const env = c.env;
	const errorParam = c.req.query("error");
	const errorDesc = c.req.query("error_description");
	if (errorParam) {
		return renderHtmlPage(
			"X 연동 취소 또는 오류",
			`<p>오류 코드: <code>${escapeHtml(errorParam)}</code></p>${
				errorDesc ? `<p>${escapeHtml(errorDesc)}</p>` : ""
			}`,
			400,
		);
	}

	const code = c.req.query("code");
	const state = c.req.query("state");
	if (!code || !state) {
		return renderHtmlPage("잘못된 요청", "<p>code 또는 state 파라미터가 누락되었습니다.</p>", 400);
	}

	if (!env.TWITTER_CLIENT_ID || !env.TWITTER_CLIENT_SECRET) {
		return renderHtmlPage(
			"설정 누락",
			"<p><code>TWITTER_CLIENT_ID</code> / <code>TWITTER_CLIENT_SECRET</code> 시크릿이 설정되지 않았습니다.</p>",
			500,
		);
	}

	const stateRow = await env.DB.prepare("SELECT * FROM oauth_states WHERE state = ?")
		.bind(state)
		.first<OAuthStateRow>();

	// Always delete state immediately (one-time use)
	await env.DB.prepare("DELETE FROM oauth_states WHERE state = ?").bind(state).run();

	const nowSec = Math.floor(Date.now() / 1000);
	if (!stateRow || nowSec - stateRow.created_at > STATE_TTL_SECONDS) {
		return renderHtmlPage(
			"인증 만료",
			"<p>인증 세션이 만료되었거나 유효하지 않습니다. <code>/oauth/x/start</code>부터 다시 시도해 주세요.</p>",
			400,
		);
	}

	const tokenBody = new URLSearchParams({
		grant_type: "authorization_code",
		code,
		redirect_uri: stateRow.redirect_uri,
		code_verifier: stateRow.code_verifier,
		client_id: env.TWITTER_CLIENT_ID,
	});

	const tokenRes = await fetch(X_TOKEN_URL, {
		method: "POST",
		headers: {
			Authorization: buildBasicAuthHeader(env.TWITTER_CLIENT_ID, env.TWITTER_CLIENT_SECRET),
			"Content-Type": "application/x-www-form-urlencoded",
		},
		body: tokenBody.toString(),
		signal: AbortSignal.timeout(10000),
	});

	if (!tokenRes.ok) {
		const errText = await tokenRes.text();
		return renderHtmlPage(
			"토큰 발급 실패",
			`<p>HTTP ${tokenRes.status}</p><pre>${escapeHtml(errText)}</pre>`,
			502,
		);
	}

	const tokens = (await tokenRes.json()) as XOAuthTokenResponse;
	if (!tokens.access_token) {
		return renderHtmlPage("토큰 발급 실패", "<p>응답에 access_token이 없습니다.</p>", 502);
	}

	await saveTwitterOAuthTokens(env, tokens);

	// Best-effort lookup of connected account handle for visual confirmation
	let connectedHandle = "";
	try {
		const meRes = await fetch(X_USERS_ME_URL, {
			headers: { Authorization: `Bearer ${tokens.access_token}` },
			signal: AbortSignal.timeout(8000),
		});
		if (meRes.ok) {
			const meData = (await meRes.json()) as { data?: { username?: string; name?: string } };
			if (meData.data?.username) {
				connectedHandle = `@${meData.data.username}${meData.data.name ? ` (${meData.data.name})` : ""}`;
			}
		}
	} catch (err) {
		console.warn("Failed to fetch X /2/users/me after OAuth:", err);
	}

	const hasRefresh = Boolean(tokens.refresh_token);
	return renderHtmlPage(
		"X(Twitter) OAuth 2.0 연동 완료",
		`<p>토큰이 D1에 안전하게 저장되었습니다. 이제부터 자동 갱신되며 SNS 발행 시 X에도 함께 게시됩니다.</p>
		 <ul>
		   ${connectedHandle ? `<li>연결된 계정: <strong>${escapeHtml(connectedHandle)}</strong></li>` : ""}
		   <li>자동 갱신(Refresh Token): <strong>${hasRefresh ? "활성화됨" : "없음 (offline.access 확인 필요)"}</strong></li>
		   <li>권한 범위: <code>${escapeHtml(tokens.scope || X_SCOPES)}</code></li>
		 </ul>
		 <p>이 창은 닫으셔도 됩니다.</p>`,
		200,
	);
}
