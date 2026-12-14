import { Hono } from "hono";
import type { Env } from "./types";
import { handleDiscourseWebhook } from "./endpoints/discourseWebhook";
import { handleDiscordInteraction } from "./endpoints/discordInteractions";
import { handlePostList } from "./endpoints/postList";
import { autoPublishExpiredPendingPosts } from "./services/pipeline";

const app = new Hono<{ Bindings: Env }>();

// Webhook endpoint for Discourse
app.post("/webhook/discourse/viral", handleDiscourseWebhook);

// Discord Interactions endpoint (approval buttons & modals)
app.post("/interactions/discord", handleDiscordInteraction);

// Post history API
app.get("/api/posts/viral", handlePostList);

// Health check
app.get("/", (c) => c.json({ status: "ok", service: "ubuntu-kr-discourse-summarizer" }));

export default {
	fetch: app.fetch,
	async scheduled(
		_controller: ScheduledController,
		env: Env,
		ctx: ExecutionContext,
	): Promise<void> {
		ctx.waitUntil(
			autoPublishExpiredPendingPosts(env).catch((err) =>
				console.error("Scheduled auto-publish error:", err),
			),
		);
	},
};
