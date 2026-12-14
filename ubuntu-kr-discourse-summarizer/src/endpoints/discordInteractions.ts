import type { Context } from "hono";
import type { Env, PostRecord, PostType } from "../types";
import {
	buildPublishedMessagePayload,
	buildRejectedMessagePayload,
	buildReviewMessagePayload,
	editInteractionOriginalMessage,
} from "../services/discord";
import {
	publishToPlatforms,
	regenerateDraft,
	verifyTopicStillPublishable,
} from "../services/pipeline";

interface DiscordUser {
	id: string;
	username: string;
	global_name?: string | null;
}

interface DiscordInteraction {
	id: string;
	application_id: string;
	type: number;
	token: string;
	member?: {
		nick?: string | null;
		user?: DiscordUser;
	};
	user?: DiscordUser;
	data?: {
		custom_id?: string;
		component_type?: number;
		components?: Array<{
			type: number;
			components?: Array<{
				type: number;
				custom_id: string;
				value?: string;
			}>;
		}>;
	};
}

function hexToUint8Array(hex: string): Uint8Array | null {
	if (!hex || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
		return null;
	}
	const bytes = new Uint8Array(hex.length / 2);
	for (let i = 0; i < bytes.length; i++) {
		bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}
	return bytes;
}

async function verifyDiscordSignature(
	publicKeyHex: string,
	signatureHex: string,
	timestamp: string,
	rawBody: string,
): Promise<boolean> {
	const publicKeyBytes = hexToUint8Array(publicKeyHex);
	const signatureBytes = hexToUint8Array(signatureHex);
	if (!publicKeyBytes || !signatureBytes) return false;

	try {
		const key = await crypto.subtle.importKey(
			"raw",
			publicKeyBytes,
			{ name: "Ed25519" },
			false,
			["verify"],
		);
		const message = new TextEncoder().encode(timestamp + rawBody);
		return await crypto.subtle.verify({ name: "Ed25519" }, key, signatureBytes, message);
	} catch (err) {
		console.error("Discord Ed25519 verification error:", err);
		return false;
	}
}

function getReviewerLabel(interaction: DiscordInteraction): string {
	const nick = interaction.member?.nick;
	const user = interaction.member?.user ?? interaction.user;
	if (!user) return "관리자";
	return nick || user.global_name || user.username;
}

function parseCustomId(customId: string): {
	action: string;
	topicId: number;
	testMode: boolean;
} | null {
	const parts = customId.split(":");
	if (parts.length < 2) return null;
	const action = parts[0];
	const topicId = Number(parts[1]);
	if (!Number.isInteger(topicId) || topicId <= 0) return null;
	const testMode = parts[2] === "test";
	return { action, topicId, testMode };
}

function ephemeralReply(content: string): Response {
	return Response.json({
		type: 4,
		data: {
			content,
			flags: 64, // EPHEMERAL
		},
	});
}

async function getPostByTopicId(env: Env, topicId: number): Promise<PostRecord | null> {
	return await env.DB.prepare("SELECT * FROM posts WHERE topic_id = ?")
		.bind(topicId)
		.first<PostRecord>();
}

async function approveAndPublishBackground(
	env: Env,
	interaction: DiscordInteraction,
	post: PostRecord,
	postTextToPublish: string,
	reviewedBy: string,
	testMode: boolean,
): Promise<void> {
	const appId = env.DISCORD_APPLICATION_ID || interaction.application_id;

	// Re-verify topic still exists, is publicly readable, and is not in an excluded category
	if (!testMode) {
		const verify = await verifyTopicStillPublishable(post.topic_id);
		if (!verify.ok) {
			const reason = verify.reason || "게시글 검증 실패";
			const blockedBy = `${reviewedBy} → 발행 차단 (${reason})`;

			await env.DB.prepare(
				`UPDATE posts
				 SET status = 'rejected',
				     reviewed_by = ?,
				     errors = ?
				 WHERE topic_id = ?`,
			)
				.bind(
					blockedBy,
					JSON.stringify([{ platform: "discourse", error: reason }]),
					post.topic_id,
				)
				.run();

			const blockedPayload = buildRejectedMessagePayload({
				topicId: post.topic_id,
				topicTitle: post.topic_title,
				topicUrl: post.topic_url,
				summary: `발행 직전 Discourse 재검증에 실패해 SNS 발송을 중단했습니다.\n사유: ${reason}`,
				reviewedBy: blockedBy,
				testMode,
			});

			await editInteractionOriginalMessage(appId, interaction.token, blockedPayload);
			return;
		}
	}

	const results = await publishToPlatforms(env, postTextToPublish, testMode);

	const errors = results
		.filter((r) => !r.success)
		.map((r) => ({ platform: r.platform, error: r.error }));

	const twitterUrl = results.find((r) => r.platform === "twitter")?.url || null;
	const mastodonUrl = results.find((r) => r.platform === "mastodon")?.url || null;
	const blueskyUrl = results.find((r) => r.platform === "bluesky")?.url || null;

	await env.DB.prepare(
		`UPDATE posts
		 SET post_text = ?,
		     twitter_url = ?,
		     mastodon_url = ?,
		     bluesky_url = ?,
		     errors = ?,
		     reviewed_by = ?,
		     published_at = datetime('now')
		 WHERE topic_id = ?`,
	)
		.bind(
			postTextToPublish,
			twitterUrl,
			mastodonUrl,
			blueskyUrl,
			errors.length > 0 ? JSON.stringify(errors) : null,
			reviewedBy,
			post.topic_id,
		)
		.run();

	const payload = buildPublishedMessagePayload({
		topicTitle: post.topic_title,
		topicUrl: post.topic_url,
		postText: postTextToPublish,
		postType: (post.post_type ?? "discussion") as PostType,
		results,
		reviewedBy,
		testMode,
	});

	await editInteractionOriginalMessage(appId, interaction.token, payload);
}

export async function handleDiscordInteraction(
	c: Context<{ Bindings: Env }>,
): Promise<Response> {
	const env = c.env;
	if (!env.DISCORD_PUBLIC_KEY) {
		return c.json({ error: "DISCORD_PUBLIC_KEY is not configured" }, 500);
	}

	const signature = c.req.header("X-Signature-Ed25519");
	const timestamp = c.req.header("X-Signature-Timestamp");
	if (!signature || !timestamp) {
		return c.text("Missing signature headers", 401);
	}

	const rawBody = await c.req.text();
	const isValid = await verifyDiscordSignature(
		env.DISCORD_PUBLIC_KEY,
		signature,
		timestamp,
		rawBody,
	);
	if (!isValid) {
		return c.text("Invalid request signature", 401);
	}

	const interaction = JSON.parse(rawBody) as DiscordInteraction;

	// 1. PING (required by Discord Developer Portal verification)
	if (interaction.type === 1) {
		return c.json({ type: 1 });
	}

	const customId = interaction.data?.custom_id;
	if (!customId) {
		return ephemeralReply("알 수 없는 요청입니다.");
	}

	const parsed = parseCustomId(customId);
	if (!parsed) {
		return ephemeralReply("잘못된 요청 형식입니다.");
	}

	const { action, topicId, testMode } = parsed;
	const reviewer = getReviewerLabel(interaction);
	const post = await getPostByTopicId(env, topicId);

	if (!post) {
		return ephemeralReply(`게시글(#${topicId}) 정보를 DB에서 찾을 수 없습니다.`);
	}

	// 2. MESSAGE_COMPONENT (Button clicks)
	if (interaction.type === 3) {
		if (action === "approve") {
			// Atomic lock: transition to 'published' only if not already published
			const lockResult = await env.DB.prepare(
				`UPDATE posts
				 SET status = 'published', reviewed_by = ?
				 WHERE topic_id = ? AND status != 'published'`,
			)
				.bind(reviewer, topicId)
				.run();

			if ((lockResult.meta?.changes ?? 0) === 0) {
				return ephemeralReply("이미 SNS에 발행된 게시글입니다.");
			}

			const textToPublish = post.post_text || `${post.topic_title}\n\n${post.summary}\n\n${post.topic_url}`;

			c.executionCtx.waitUntil(
				approveAndPublishBackground(
					env,
					interaction,
					post,
					textToPublish,
					reviewer,
					testMode,
				).catch((err) => console.error("Approve publish error:", err)),
			);

			// Immediately update message to "발행 중..." with disabled buttons
			const loadingPayload = buildReviewMessagePayload({
				topicId: post.topic_id,
				topicTitle: post.topic_title,
				topicUrl: post.topic_url,
				postType: (post.post_type ?? "discussion") as PostType,
				shouldPost: true,
				skipReason: null,
				postText: textToPublish,
				categoryName: post.category_name,
				testMode,
				disabled: true,
				statusNote: `⏳ ${reviewer}님이 승인했습니다. 게시글 상태 재검증 후 SNS에 발행 중...`,
			});

			return c.json({ type: 7, data: loadingPayload });
		}

		if (action === "edit") {
			if (post.status === "published") {
				return ephemeralReply("이미 SNS에 발행된 게시글입니다.");
			}

			const currentText = (post.post_text || `${post.topic_title}\n\n${post.summary}\n\n${post.topic_url}`).slice(0, 300);

			return c.json({
				type: 9, // MODAL
				data: {
					custom_id: testMode ? `edit_submit:${topicId}:test` : `edit_submit:${topicId}`,
					title: "SNS 포스트 수정 후 발행",
					components: [
						{
							type: 1,
							components: [
								{
									type: 4, // TEXT_INPUT
									custom_id: "edited_post_text",
									label: "SNS 본문 (최대 300자, 해시태그·URL 포함)",
									style: 2, // PARAGRAPH
									value: currentText,
									required: true,
									min_length: 10,
									max_length: 300,
								},
							],
						},
					],
				},
			});
		}

		if (action === "regenerate") {
			if (post.status === "published") {
				return ephemeralReply("이미 발행된 게시글은 다시 생성할 수 없습니다.");
			}

			return c.json({
				type: 9, // MODAL
				data: {
					custom_id: testMode
						? `regenerate_submit:${topicId}:test`
						: `regenerate_submit:${topicId}`,
					title: "AI 초안 다시 생성",
					components: [
						{
							type: 1,
							components: [
								{
									type: 4, // TEXT_INPUT
									custom_id: "custom_prompt",
									label: "추가 요청 프롬프트 (선택, 비워두면 기본 재생성)",
									style: 2, // PARAGRAPH
									placeholder:
										"예: 초보자도 이해하기 쉽게 써줘 / 핵심 기능 2가지만 강조해줘 / 조금 더 차분한 톤으로",
									required: false,
									max_length: 400,
								},
							],
						},
					],
				},
			});
		}

		if (action === "reject") {
			if (post.status === "published") {
				return ephemeralReply("이미 SNS에 발행된 게시글입니다.");
			}

			await env.DB.prepare(
				"UPDATE posts SET status = 'rejected', reviewed_by = ? WHERE topic_id = ?",
			)
				.bind(reviewer, topicId)
				.run();

			const payload = buildRejectedMessagePayload({
				topicId: post.topic_id,
				topicTitle: post.topic_title,
				topicUrl: post.topic_url,
				summary: post.summary,
				reviewedBy: reviewer,
				testMode,
			});

			return c.json({ type: 7, data: payload });
		}

		if (action === "reopen") {
			if (post.status === "published") {
				return ephemeralReply("이미 SNS에 발행된 게시글입니다.");
			}

			await env.DB.prepare(
				"UPDATE posts SET status = 'pending', reviewed_by = NULL WHERE topic_id = ?",
			)
				.bind(topicId)
				.run();

			const payload = buildReviewMessagePayload({
				topicId: post.topic_id,
				topicTitle: post.topic_title,
				topicUrl: post.topic_url,
				postType: (post.post_type ?? "discussion") as PostType,
				shouldPost: true,
				skipReason: null,
				postText: post.post_text || `${post.topic_title}\n\n${post.summary}\n\n${post.topic_url}`,
				categoryName: post.category_name,
				testMode,
				statusNote: `↩️ ${reviewer}님이 검토 상태로 되돌렸습니다.`,
			});

			return c.json({ type: 7, data: payload });
		}
	}

	// 3. MODAL_SUBMIT
	if (interaction.type === 5 && action === "regenerate_submit") {
		if (post.status === "published") {
			return ephemeralReply("이미 발행된 게시글은 다시 생성할 수 없습니다.");
		}

		const customPrompt =
			interaction.data?.components?.[0]?.components?.[0]?.value?.trim() || undefined;
		const appId = env.DISCORD_APPLICATION_ID || interaction.application_id;
		const currentText = post.post_text || post.summary;

		c.executionCtx.waitUntil(
			(async () => {
				try {
					const refreshed = await regenerateDraft(env, post, customPrompt);
					const promptNote = customPrompt
						? `🔄 ${reviewer}님 요청으로 재생성 (프롬프트: "${customPrompt.slice(0, 80)}${customPrompt.length > 80 ? "..." : ""}")`
						: `🔄 ${reviewer}님의 요청으로 초안을 새로 작성했습니다.`;

					const payload = buildReviewMessagePayload({
						topicId: post.topic_id,
						topicTitle: refreshed.topicTitle,
						topicUrl: post.topic_url,
						postType: refreshed.postType,
						shouldPost: refreshed.shouldPost,
						skipReason: refreshed.skipReason,
						postText: refreshed.postText,
						categoryName: refreshed.categoryName,
						testMode,
						statusNote: promptNote,
					});
					await editInteractionOriginalMessage(appId, interaction.token, payload);
				} catch (err) {
					console.error("Regenerate error:", err);
					const fallback = buildReviewMessagePayload({
						topicId: post.topic_id,
						topicTitle: post.topic_title,
						topicUrl: post.topic_url,
						postType: (post.post_type ?? "discussion") as PostType,
						shouldPost: post.status !== "skipped",
						skipReason: post.skip_reason,
						postText: currentText,
						categoryName: post.category_name,
						testMode,
						statusNote: `⚠️ 재생성에 실패했습니다: ${err instanceof Error ? err.message : String(err)}`,
					});
					await editInteractionOriginalMessage(appId, interaction.token, fallback);
				}
			})(),
		);

		const loadingPayload = buildReviewMessagePayload({
			topicId: post.topic_id,
			topicTitle: post.topic_title,
			topicUrl: post.topic_url,
			postType: (post.post_type ?? "discussion") as PostType,
			shouldPost: post.status !== "skipped",
			skipReason: post.skip_reason,
			postText: currentText,
			categoryName: post.category_name,
			testMode,
			disabled: true,
			statusNote: customPrompt
				? `🔄 ${reviewer}님의 추가 프롬프트로 AI가 다시 작성 중입니다...`
				: `🔄 ${reviewer}님 요청으로 AI가 초안을 다시 작성 중입니다...`,
		});

		return c.json({ type: 7, data: loadingPayload });
	}

	if (interaction.type === 5 && action === "edit_submit") {
		const editedText = interaction.data?.components?.[0]?.components?.[0]?.value?.trim();
		if (!editedText) {
			return ephemeralReply("수정된 본문이 비어 있습니다.");
		}

		const lockResult = await env.DB.prepare(
			`UPDATE posts
			 SET status = 'published', reviewed_by = ?
			 WHERE topic_id = ? AND status != 'published'`,
		)
			.bind(reviewer, topicId)
			.run();

		if ((lockResult.meta?.changes ?? 0) === 0) {
			return ephemeralReply("이미 SNS에 발행된 게시글입니다.");
		}

		c.executionCtx.waitUntil(
			approveAndPublishBackground(
				env,
				interaction,
				post,
				editedText,
				`${reviewer} (수정)`,
				testMode,
			).catch((err) => console.error("Edit publish error:", err)),
		);

		const loadingPayload = buildReviewMessagePayload({
			topicId: post.topic_id,
			topicTitle: post.topic_title,
			topicUrl: post.topic_url,
			postType: (post.post_type ?? "discussion") as PostType,
			shouldPost: true,
			skipReason: null,
			postText: editedText,
			categoryName: post.category_name,
			testMode,
			disabled: true,
			statusNote: `⏳ ${reviewer}님이 수정한 내용으로 게시글 상태 재검증 후 SNS에 발행 중...`,
		});

		return c.json({ type: 7, data: loadingPayload });
	}

	return ephemeralReply("지원하지 않는 동작입니다.");
}
