import type { Context } from "hono";
import type { Env } from "../types";
import { fetchPublicTopic } from "../services/discourse";

/**
 * Test endpoint — enqueues a test topic into JOB_QUEUE without signature validation
 * and without actually posting to live SNS when approved.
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
		if (!topicFetch.ok || !topicFetch.topic) {
			return c.json({ success: false, error: `Failed to fetch topic: ${topicFetch.reason}` }, 400);
		}
		title = title || topicFetch.topic.title;
		content = content || topicFetch.topic.cooked;
		slug = topicFetch.topic.slug;
		categoryId = categoryId || topicFetch.topic.categoryId;
		tags = topicFetch.topic.tags;
		authorName = topicFetch.topic.authorName;
	}

	await c.env.JOB_QUEUE.send({
		type: "process_topic",
		input: {
			topicId: body.topic_id,
			topicTitle: title,
			topicSlug: slug,
			topicContent: content,
			categoryId,
			categoryName: body.category_name,
			tags,
			authorName,
		},
		testMode: true,
	});

	return c.json({ success: true, message: "Queued (test mode)" }, 202);
}
