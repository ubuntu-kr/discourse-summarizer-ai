export const DISCOURSE_BASE_URL = "https://discourse.ubuntu-kr.org";

export interface DiscourseCategoryInfo {
	id: number;
	name: string;
	slug: string;
	readRestricted: boolean;
}

export interface DiscourseTopicDetails {
	id: number;
	title: string;
	slug: string;
	categoryId: number;
	tags: string[];
	cooked: string;
	authorUsername?: string;
	authorName?: string;
}

export function decodeHtmlEntities(text: string): string {
	return text
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, "'")
		.replace(/&#(\d+);/g, (_, dec) => {
			const code = Number(dec);
			return Number.isFinite(code) ? String.fromCodePoint(code) : "";
		})
		.replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
			const code = parseInt(hex, 16);
			return Number.isFinite(code) ? String.fromCodePoint(code) : "";
		});
}

/**
 * Convert Discourse cooked HTML into clean plain text while preserving
 * paragraph structure and keeping long code/log blocks from drowning out prose.
 */
export function htmlToPlainText(html: string, maxLength = 3500): string {
	let text = html;

	// Replace large <pre>...</pre> blocks (often terminal dumps/logs) with a short marker if huge
	text = text.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_match, inner: string) => {
		const stripped = decodeHtmlEntities(inner.replace(/<[^>]*>/g, "")).trim();
		if (stripped.length > 300) {
			return `\n[코드/로그 일부: ${stripped.slice(0, 200)}...]\n`;
		}
		return `\n${stripped}\n`;
	});

	// Preserve line breaks for block elements
	text = text
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(p|div|li|h[1-6]|blockquote|tr)>/gi, "\n")
		.replace(/<li[^>]*>/gi, "- ")
		.replace(/<[^>]*>/g, "");

	text = decodeHtmlEntities(text);

	// Normalize whitespace while keeping single newlines
	text = text
		.replace(/\r\n/g, "\n")
		.replace(/[ \t]+/g, " ")
		.replace(/\n{3,}/g, "\n\n")
		.split("\n")
		.map((line) => line.trim())
		.join("\n")
		.trim();

	return text.slice(0, maxLength);
}

export interface CategoryFetchResult {
	ok: boolean;
	category?: DiscourseCategoryInfo;
	reason?: string;
}

export interface TopicFetchResult {
	ok: boolean;
	topic?: DiscourseTopicDetails;
	reason?: string;
}

/**
 * Fetch public category metadata. Returns ok: false if not publicly readable (fail closed).
 */
export async function fetchPublicCategory(
	categoryId: number,
): Promise<CategoryFetchResult> {
	if (!categoryId || categoryId <= 0) {
		return { ok: false, reason: "invalid category_id" };
	}

	try {
		const res = await fetch(`${DISCOURSE_BASE_URL}/c/${categoryId}/show.json`, {
			headers: { Accept: "application/json" },
			signal: AbortSignal.timeout(8000),
		});
		if (!res.ok) {
			return {
				ok: false,
				reason: `category not publicly readable (HTTP ${res.status})`,
			};
		}
		const data = (await res.json()) as {
			category?: {
				id?: number;
				name?: string;
				slug?: string;
				read_restricted?: boolean;
			};
		};
		if (!data.category) {
			return { ok: false, reason: "category payload missing" };
		}
		if (data.category.read_restricted) {
			return { ok: false, reason: "restricted category" };
		}
		return {
			ok: true,
			category: {
				id: data.category.id ?? categoryId,
				name: data.category.name ?? "",
				slug: data.category.slug ?? "",
				readRestricted: Boolean(data.category.read_restricted),
			},
		};
	} catch (err) {
		return {
			ok: false,
			reason: `category check failed (${err instanceof Error ? err.message : String(err)})`,
		};
	}
}

/**
 * Fetch full topic details (including the first post's cooked HTML) via public JSON API.
 * Failing on 403/404 also acts as a second safety guard against restricted topics.
 */
export async function fetchPublicTopic(
	topicId: number,
): Promise<TopicFetchResult> {
	try {
		const res = await fetch(`${DISCOURSE_BASE_URL}/t/${topicId}.json`, {
			headers: { Accept: "application/json" },
			signal: AbortSignal.timeout(8000),
		});
		if (!res.ok) {
			return {
				ok: false,
				reason: `topic not publicly readable (HTTP ${res.status})`,
			};
		}

		const data = (await res.json()) as {
			id?: number;
			title?: string;
			slug?: string;
			category_id?: number;
			visible?: boolean;
			archetype?: string;
			deleted_at?: string | null;
			tags?: Array<string | { name?: string }>;
			post_stream?: {
				posts?: Array<{
					cooked?: string;
					username?: string;
					name?: string;
					hidden?: boolean;
					deleted_at?: string | null;
				}>;
			};
		};

		if (data.visible === false) {
			return { ok: false, reason: "topic is unlisted" };
		}
		if (data.archetype && data.archetype !== "regular") {
			return { ok: false, reason: `non-regular archetype (${data.archetype})` };
		}
		if (data.deleted_at) {
			return { ok: false, reason: "topic is deleted" };
		}

		const firstPost = data.post_stream?.posts?.[0];
		if (!firstPost) {
			return { ok: false, reason: "first post missing" };
		}
		if (firstPost.hidden) {
			return { ok: false, reason: "first post is hidden" };
		}
		if (firstPost.deleted_at) {
			return { ok: false, reason: "first post is deleted" };
		}
		const tags = (data.tags ?? [])
			.map((t) => (typeof t === "string" ? t : t?.name ?? ""))
			.filter(Boolean);

		return {
			ok: true,
			topic: {
				id: data.id ?? topicId,
				title: data.title ?? "",
				slug: data.slug ?? "",
				categoryId: data.category_id ?? 0,
				tags,
				cooked: firstPost?.cooked ?? "",
				authorUsername: firstPost?.username,
				authorName: firstPost?.name || firstPost?.username,
			},
		};
	} catch (err) {
		return {
			ok: false,
			reason: `topic fetch failed (${err instanceof Error ? err.message : String(err)})`,
		};
	}
}
