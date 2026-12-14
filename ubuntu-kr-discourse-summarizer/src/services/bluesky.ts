import type { Env, PlatformResult } from "../types";

interface BlueskySession {
	accessJwt: string;
	did: string;
}

async function createSession(env: Env): Promise<BlueskySession> {
	const response = await fetch(
		"https://bsky.social/xrpc/com.atproto.server.createSession",
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				identifier: env.BLUESKY_HANDLE,
				password: env.BLUESKY_APP_PASSWORD,
			}),
			signal: AbortSignal.timeout(10000),
		},
	);

	if (!response.ok) {
		const body = await response.text();
		throw new Error(`Bluesky auth failed: HTTP ${response.status}: ${body}`);
	}

	return (await response.json()) as BlueskySession;
}

function buildFacets(text: string) {
	const facets: Array<{
		index: { byteStart: number; byteEnd: number };
		features: Array<{ $type: string; [key: string]: string }>;
	}> = [];

	const encoder = new TextEncoder();

	// URL facets
	const urlRegex = /https?:\/\/[^\s)]+/g;
	let match: RegExpExecArray | null;

	while ((match = urlRegex.exec(text)) !== null) {
		const beforeUrl = text.slice(0, match.index);
		const byteStart = encoder.encode(beforeUrl).length;
		const byteEnd = byteStart + encoder.encode(match[0]).length;

		facets.push({
			index: { byteStart, byteEnd },
			features: [
				{
					$type: "app.bsky.richtext.facet#link",
					uri: match[0],
				},
			],
		});
	}

	// Hashtag facets
	const hashtagRegex = /(?<=\s|^)#([^\s#]+)/g;

	while ((match = hashtagRegex.exec(text)) !== null) {
		const beforeTag = text.slice(0, match.index);
		const byteStart = encoder.encode(beforeTag).length;
		const byteEnd = byteStart + encoder.encode(match[0]).length;

		facets.push({
			index: { byteStart, byteEnd },
			features: [
				{
					$type: "app.bsky.richtext.facet#tag",
					tag: match[1],
				},
			],
		});
	}

	return facets;
}

export interface BlueskyLinkCard {
	uri: string;
	title: string;
	description: string;
}

const DEFAULT_BLUESKY_THUMB_URL =
	"https://discourse.ubuntu-kr.org/uploads/default/original/2X/9/9805dcce972dae64703f6a054a8619e01beff485.jpeg";
const MAX_BLUESKY_BLOB_BYTES = 950_000;

async function uploadDefaultThumbBlob(
	session: BlueskySession,
): Promise<Record<string, unknown> | null> {
	try {
		const imgRes = await fetch(DEFAULT_BLUESKY_THUMB_URL, {
			signal: AbortSignal.timeout(8000),
		});
		if (!imgRes.ok) {
			console.warn(`Bluesky thumb fetch failed: HTTP ${imgRes.status}`);
			return null;
		}

		const bytes = await imgRes.arrayBuffer();
		if (bytes.byteLength === 0 || bytes.byteLength > MAX_BLUESKY_BLOB_BYTES) {
			console.warn(`Bluesky thumb size out of bounds: ${bytes.byteLength} bytes`);
			return null;
		}

		const contentType =
			imgRes.headers.get("content-type")?.split(";")[0]?.trim() || "image/jpeg";

		const uploadRes = await fetch(
			"https://bsky.social/xrpc/com.atproto.repo.uploadBlob",
			{
				method: "POST",
				headers: {
					Authorization: `Bearer ${session.accessJwt}`,
					"Content-Type": contentType,
				},
				body: bytes,
				signal: AbortSignal.timeout(10000),
			},
		);

		if (!uploadRes.ok) {
			const errBody = await uploadRes.text();
			console.warn(`Bluesky uploadBlob failed: HTTP ${uploadRes.status}: ${errBody}`);
			return null;
		}

		const data = (await uploadRes.json()) as { blob?: Record<string, unknown> };
		return data.blob ?? null;
	} catch (err) {
		console.warn("Bluesky thumb upload skipped:", err);
		return null;
	}
}

export async function postToBluesky(
	env: Env,
	text: string,
	linkCard?: BlueskyLinkCard,
): Promise<PlatformResult> {
	try {
		const session = await createSession(env);
		const facets = buildFacets(text);

		const record: Record<string, unknown> = {
			$type: "app.bsky.feed.post",
			text,
			langs: ["ko"],
			createdAt: new Date().toISOString(),
		};
		if (facets.length > 0) {
			record.facets = facets;
		}
		if (linkCard?.uri) {
			const thumb = await uploadDefaultThumbBlob(session);
			const external: Record<string, unknown> = {
				uri: linkCard.uri,
				title: linkCard.title.slice(0, 300),
				description: linkCard.description.slice(0, 300),
			};
			if (thumb) {
				external.thumb = thumb;
			}
			record.embed = {
				$type: "app.bsky.embed.external",
				external,
			};
		}

		const response = await fetch(
			"https://bsky.social/xrpc/com.atproto.repo.createRecord",
			{
				method: "POST",
				headers: {
					Authorization: `Bearer ${session.accessJwt}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					repo: session.did,
					collection: "app.bsky.feed.post",
					record,
				}),
				signal: AbortSignal.timeout(10000),
			},
		);

		if (!response.ok) {
			const body = await response.text();
			return {
				platform: "bluesky",
				success: false,
				error: `HTTP ${response.status}: ${body}`,
			};
		}

		const data = (await response.json()) as { uri: string };
		// Convert AT URI to web URL: at://did/app.bsky.feed.post/rkey -> https://bsky.app/profile/did/post/rkey
		const parts = data.uri.replace("at://", "").split("/");
		const postUrl = `https://bsky.app/profile/${parts[0]}/post/${parts[2]}`;

		return {
			platform: "bluesky",
			success: true,
			url: postUrl,
		};
	} catch (err) {
		return {
			platform: "bluesky",
			success: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

function extractBlueskyRkey(postUrl: string): string | null {
	const match = postUrl.match(/\/post\/([^/?#]+)/);
	return match?.[1] ?? null;
}

export async function deleteFromBluesky(
	env: Env,
	postUrl: string,
): Promise<PlatformResult> {
	const rkey = extractBlueskyRkey(postUrl);
	if (!rkey) {
		return { platform: "bluesky", success: false, error: `Bluesky rkey 추출 실패: ${postUrl}` };
	}

	if (!env.BLUESKY_HANDLE || !env.BLUESKY_APP_PASSWORD) {
		return { platform: "bluesky", success: false, error: "삭제 불가 (env 없음)" };
	}

	try {
		const session = await createSession(env);
		const response = await fetch(
			"https://bsky.social/xrpc/com.atproto.repo.deleteRecord",
			{
				method: "POST",
				headers: {
					Authorization: `Bearer ${session.accessJwt}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					repo: session.did,
					collection: "app.bsky.feed.post",
					rkey,
				}),
				signal: AbortSignal.timeout(10000),
			},
		);

		if (response.ok || response.status === 404) {
			return { platform: "bluesky", success: true };
		}

		const body = await response.text();
		return {
			platform: "bluesky",
			success: false,
			error: `HTTP ${response.status}: ${body}`,
		};
	} catch (err) {
		return {
			platform: "bluesky",
			success: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}
