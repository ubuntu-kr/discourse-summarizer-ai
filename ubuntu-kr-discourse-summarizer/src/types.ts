import { z } from "zod";

export const DEFAULT_AI_MODEL = "@cf/google/gemma-4-26b-a4b-it";

export interface Env {
	DB: D1Database;
	AI: Ai;
	JOB_QUEUE: Queue<QueueJobMessage>;
	AI_MODEL?: string;
	DISCOURSE_WEBHOOK_SECRET: string;
	// X (Twitter) OAuth 2.0 (required for apps created on/after 2026-12-01)
	TWITTER_CLIENT_ID?: string;
	TWITTER_CLIENT_SECRET?: string;
	// Legacy X (Twitter) OAuth 1.0a fallback
	TWITTER_API_KEY?: string;
	TWITTER_API_SECRET?: string;
	TWITTER_ACCESS_TOKEN?: string;
	TWITTER_ACCESS_SECRET?: string;
	MASTODON_INSTANCE_URL?: string;
	MASTODON_ACCESS_TOKEN?: string;
	BLUESKY_HANDLE?: string;
	BLUESKY_APP_PASSWORD?: string;
	// Legacy webhook fallback (notifications without interactive buttons)
	DISCORD_WEBHOOK_URL?: string;
	// Discord Bot & Interactions (enables interactive approval buttons + edit modal)
	DISCORD_BOT_TOKEN?: string;
	DISCORD_CHANNEL_ID?: string;
	DISCORD_PUBLIC_KEY?: string;
	DISCORD_APPLICATION_ID?: string;
}

export interface DiscourseWebhookPayload {
	topic: {
		id: number;
		title: string;
		slug: string;
		excerpt?: string;
		cooked?: string;
		posts_count: number;
		created_at: string;
		tags?: string[];
		category_id: number;
		category_slug?: string;
		archetype?: string;
		visible?: boolean;
	};
}

// Categories to skip (won't be posted to social media)
export const EXCLUDED_CATEGORY_SLUGS = [
	"구인구직홍보", // 구인/구직/홍보
];
export const EXCLUDED_CATEGORY_IDS: number[] = [
	37, // 구인/구직/홍보 (promo)
];

export type PostType =
	| "showcase"
	| "guide"
	| "news"
	| "discussion"
	| "question"
	| "skip";

export type PostStatus =
	| "generating"
	| "pending"
	| "skipped"
	| "published"
	| "rejected"
	| "deleted";

export interface PipelineInput {
	topicId: number;
	topicTitle: string;
	topicSlug: string;
	topicContent?: string;
	categoryId: number;
	categorySlug?: string;
	categoryName?: string;
	tags?: string[];
	authorName?: string;
	postsCount?: number;
}

export type QueueJobMessage =
	| {
			type: "process_topic";
			input: PipelineInput;
			testMode: boolean;
	  }
	| {
			type: "regenerate_draft";
			topicId: number;
			customPrompt?: string;
			reviewer: string;
			applicationId: string;
			interactionToken: string;
			testMode: boolean;
	  }
	| {
			type: "approve_publish";
			topicId: number;
			postText: string;
			reviewedBy: string;
			applicationId: string;
			interactionToken: string;
			testMode: boolean;
	  }
	| {
			type: "delete_published";
			topicId: number;
			reason?: string;
			deletedBy: string;
			applicationId: string;
			interactionToken: string;
			testMode: boolean;
	  };

export interface PostRecord {
	id: number;
	topic_id: number;
	topic_title: string;
	topic_url: string;
	summary: string;
	status: PostStatus;
	post_type: PostType | null;
	skip_reason: string | null;
	post_text: string | null;
	category_name: string | null;
	discord_message_id: string | null;
	reviewed_by: string | null;
	published_at: string | null;
	twitter_url: string | null;
	mastodon_url: string | null;
	bluesky_url: string | null;
	discord_notified: number;
	created_at: string;
	updated_at: string | null;
	errors: string | null;
}

export interface PlatformResult {
	platform: string;
	success: boolean;
	url?: string;
	error?: string;
}

export const PostSchema = z.object({
	id: z.number(),
	topic_id: z.number(),
	topic_title: z.string(),
	topic_url: z.string(),
	summary: z.string(),
	status: z.enum(["generating", "pending", "skipped", "published", "rejected", "deleted"]),
	post_type: z.enum(["showcase", "guide", "news", "discussion", "question", "skip"]).nullable(),
	skip_reason: z.string().nullable(),
	post_text: z.string().nullable(),
	category_name: z.string().nullable(),
	discord_message_id: z.string().nullable(),
	reviewed_by: z.string().nullable(),
	published_at: z.string().nullable(),
	twitter_url: z.string().nullable(),
	mastodon_url: z.string().nullable(),
	bluesky_url: z.string().nullable(),
	discord_notified: z.number(),
	created_at: z.string(),
	updated_at: z.string().nullable(),
	errors: z.string().nullable(),
});
