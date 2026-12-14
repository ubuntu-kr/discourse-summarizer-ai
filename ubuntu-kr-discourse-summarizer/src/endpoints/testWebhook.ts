import type { Context } from "hono";
import type { Env } from "../types";
import { runPipeline } from "../services/pipeline";
import { fetchPublicTopic } from "../services/discourse";

/**
 * Test endpoint — runs the full AI classification + Discord approval draft pipeline
 * without signature validation and without actually posting to live SNS when approved.
 *
 * Usage:
 *   curl -X POST https://<worker>/webhook/discourse/viral/test \
 *     -H "Content-Type: application/json" \
 *     -d '{"topic_id": 123}'
 */
export async function handleTestWebhook(
	c: Context<{ Bindings: Env }>,
): Promise<Response> {
	const body = await c.req.json<{
		topic_id: number;
		title?: string;
		content?: string;
		category_id?: number;
		category_name?: string;
	}>();

	let title = body.title || "";
	let content = body.content || "";
	let slug = "test";
	let categoryId = body.category_id ?? 0;
	let tags: string[] = [];
	let authorName: string | undefined;

	if (!title || !content) {
		const topicFetch = await fetchPublicTopic(body.topic_id);
		if (!topicFetch.ok) {
			return c.json({ success: false, error: `Failed to fetch topic: ${topicFetch.reason}` }, 400);
		}
		title = title || topicFetch.topic.title;
		content = content || topicFetch.topic.cooked;
		slug = topicFetch.topic.slug;
		categoryId = categoryId || topicFetch.topic.categoryId;
		tags = topicFetch.topic.tags;
		authorName = topicFetch.topic.authorName;
	}

	c.executionCtx.waitUntil(
		runPipeline(
			c.env,
			{
				topicId: body.topic_id,
				topicTitle: title,
				topicSlug: slug,
				topicContent: content,
				categoryId,
				categoryName: body.category_name,
				tags,
				authorName,
			},
			true,
		).catch((err) => console.error("Pipeline error:", err)),
	);

	return c.json({ success: true, message: "Accepted (test mode)" }, 202);
}
