import { Hono } from "hono";
import type { Env, QueueJobMessage } from "./types";
import { handleDiscourseWebhook } from "./endpoints/discourseWebhook";
import { handleDiscordInteraction } from "./endpoints/discordInteractions";
import { handlePostList } from "./endpoints/postList";
import { handleXOAuthCallback, handleXOAuthStart } from "./endpoints/xOAuth";
import { autoPublishExpiredPendingPosts } from "./services/pipeline";
import { handleQueueBatch } from "./services/queueConsumer";

const app = new Hono<{ Bindings: Env }>();

// Webhook endpoint for Discourse
app.post("/webhook/discourse/viral", handleDiscourseWebhook);

// Discord Interactions endpoint (approval buttons & modals)
app.post("/interactions/discord", handleDiscordInteraction);

// X (Twitter) OAuth 2.0 one-time authorization flow
app.get("/oauth/x/start", handleXOAuthStart);
app.get("/oauth/x/callback", handleXOAuthCallback);

// Post history API
app.get("/api/posts/viral", handlePostList);

// Health check
app.get("/", (c) => c.json({ status: "ok", service: "ubuntu-kr-discourse-summarizer" }));

export default {
	fetch: app.fetch,
	async queue(
		batch: MessageBatch<QueueJobMessage>,
		env: Env,
		_ctx: ExecutionContext,
	): Promise<void> {
		await handleQueueBatch(batch, env);
	},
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
} satisfies ExportedHandler<Env, QueueJobMessage>;
