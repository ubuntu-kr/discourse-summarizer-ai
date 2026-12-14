import type { Context } from "hono";
import type { Env, PostRecord, PostType } from "../types";
import {
	buildPublishedMessagePayload,
	buildRejectedMessagePayload,
	buildReviewMessagePayload,
} from "../services/discord";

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
	const appId = env.DISCORD_APPLICATION_ID || interaction.application_id;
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
				 SET status = 'published',
				     reviewed_by = ?,
				     updated_at = datetime('now')
				 WHERE topic_id = ? AND status != 'published'`,
			)
				.bind(reviewer, topicId)
				.run();

			if ((lockResult.meta?.changes ?? 0) === 0) {
				return ephemeralReply("이미 SNS에 발행된 게시글입니다.");
			}

			const textToPublish =
				post.post_text || `${post.topic_title}\n\n${post.summary}\n\n${post.topic_url}`;

			try {
				await env.JOB_QUEUE.send({
					type: "approve_publish",
					topicId: post.topic_id,
					postText: textToPublish,
					reviewedBy: reviewer,
					applicationId: appId,
					interactionToken: interaction.token,
					testMode,
				});
			} catch (err) {
				await env.DB.prepare(
					`UPDATE posts
					 SET status = 'pending', reviewed_by = NULL, updated_at = datetime('now')
					 WHERE topic_id = ?`,
				)
					.bind(topicId)
					.run();
				console.error("Failed to enqueue approve_publish:", err);
				return ephemeralReply("작업 큐 등록에 실패했습니다. 잠시 후 다시 시도해 주세요.");
			}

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

			const currentText = (
				post.post_text || `${post.topic_title}\n\n${post.summary}\n\n${post.topic_url}`
			).slice(0, 300);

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
				`UPDATE posts
				 SET status = 'rejected',
				     reviewed_by = ?,
				     updated_at = datetime('now')
				 WHERE topic_id = ?`,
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

		if (action === "delete_prompt") {
			const hasAnyPublishedUrl = Boolean(
				post.twitter_url || post.mastodon_url || post.bluesky_url,
			);
			if (!hasAnyPublishedUrl) {
				return ephemeralReply("삭제할 SNS 게시물이 남아 있지 않습니다.");
			}

			return c.json({
				type: 9, // MODAL
				data: {
					custom_id: testMode
						? `delete_submit:${topicId}:test`
						: `delete_submit:${topicId}`,
					title: "SNS 게시물 삭제 확인",
					components: [
						{
							type: 1,
							components: [
								{
									type: 4, // TEXT_INPUT
									custom_id: "delete_reason",
									label: "삭제 사유 (선택 · Discourse 원글은 삭제되지 않음)",
									style: 2, // PARAGRAPH
									placeholder: "예: 원글 삭제됨 / 내용 수정 필요 (비워두고 제출해도 삭제됩니다)",
									required: false,
									max_length: 200,
								},
							],
						},
					],
				},
			});
		}

		if (action === "reopen") {
			if (post.status === "published") {
				return ephemeralReply("이미 SNS에 발행된 게시글입니다.");
			}

			await env.DB.prepare(
				`UPDATE posts
				 SET status = 'pending',
				     reviewed_by = NULL,
				     published_at = NULL,
				     errors = NULL,
				     updated_at = datetime('now')
				 WHERE topic_id = ?`,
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
				statusNote: `↩️ ${reviewer}님이 재검토/재발행 상태로 되돌렸습니다.`,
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
		const currentText = post.post_text || post.summary;

		try {
			await env.JOB_QUEUE.send({
				type: "regenerate_draft",
				topicId: post.topic_id,
				customPrompt,
				reviewer,
				applicationId: appId,
				interactionToken: interaction.token,
				testMode,
			});
		} catch (err) {
			console.error("Failed to enqueue regenerate_draft:", err);
			return ephemeralReply("재생성 작업 큐 등록에 실패했습니다. 잠시 후 다시 시도해 주세요.");
		}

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

	if (interaction.type === 5 && action === "delete_submit") {
		const hasAnyPublishedUrl = Boolean(
			post.twitter_url || post.mastodon_url || post.bluesky_url,
		);
		if (!hasAnyPublishedUrl) {
			return ephemeralReply("이미 삭제되었거나 발행된 SNS 게시물이 없습니다.");
		}

		const reason =
			interaction.data?.components?.[0]?.components?.[0]?.value?.trim() || undefined;

		try {
			await env.JOB_QUEUE.send({
				type: "delete_published",
				topicId: post.topic_id,
				reason,
				deletedBy: reviewer,
				applicationId: appId,
				interactionToken: interaction.token,
				testMode,
			});
		} catch (err) {
			console.error("Failed to enqueue delete_published:", err);
			return ephemeralReply("삭제 작업 큐 등록에 실패했습니다. 잠시 후 다시 시도해 주세요.");
		}

		const currentResults = [
			post.twitter_url
				? { platform: "twitter", success: true, url: post.twitter_url }
				: { platform: "twitter", success: false, error: "미발행" },
			post.mastodon_url
				? { platform: "mastodon", success: true, url: post.mastodon_url }
				: { platform: "mastodon", success: false, error: "미발행" },
			post.bluesky_url
				? { platform: "bluesky", success: true, url: post.bluesky_url }
				: { platform: "bluesky", success: false, error: "미발행" },
		];

		const loadingPayload = buildPublishedMessagePayload({
			topicId: post.topic_id,
			topicTitle: post.topic_title,
			topicUrl: post.topic_url,
			postText: post.post_text || post.summary,
			postType: (post.post_type ?? "discussion") as PostType,
			results: currentResults,
			reviewedBy: post.reviewed_by || reviewer,
			testMode,
			disabled: true,
			statusNote: `⏳ ${reviewer}님 요청으로 SNS 게시물을 삭제 중입니다...`,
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
			 SET status = 'published',
			     reviewed_by = ?,
			     updated_at = datetime('now')
			 WHERE topic_id = ? AND status != 'published'`,
		)
			.bind(reviewer, topicId)
			.run();

		if ((lockResult.meta?.changes ?? 0) === 0) {
			return ephemeralReply("이미 SNS에 발행된 게시글입니다.");
		}

		try {
			await env.JOB_QUEUE.send({
				type: "approve_publish",
				topicId: post.topic_id,
				postText: editedText,
				reviewedBy: `${reviewer} (수정)`,
				applicationId: appId,
				interactionToken: interaction.token,
				testMode,
			});
		} catch (err) {
			await env.DB.prepare(
				`UPDATE posts
				 SET status = 'pending', reviewed_by = NULL, updated_at = datetime('now')
				 WHERE topic_id = ?`,
			)
				.bind(topicId)
				.run();
			console.error("Failed to enqueue edit_submit publish:", err);
			return ephemeralReply("발행 작업 큐 등록에 실패했습니다. 잠시 후 다시 시도해 주세요.");
		}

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
