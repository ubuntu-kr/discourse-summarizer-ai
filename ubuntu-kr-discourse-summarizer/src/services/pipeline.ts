import type {
	Env,
	PipelineInput,
	PlatformResult,
	PostRecord,
	PostStatus,
	PostType,
} from "../types";
import { EXCLUDED_CATEGORY_IDS, EXCLUDED_CATEGORY_SLUGS } from "../types";
import {
	DISCOURSE_BASE_URL,
	fetchPublicCategory,
	fetchPublicTopic,
} from "./discourse";
import {
	buildSnsPostText,
	fitTextForTwitter,
	summarizeAndClassify,
} from "./summarizer";
import { deleteFromTwitter, hasTwitterConfig, postToTwitter } from "./twitter";
import { deleteFromMastodon, postToMastodon } from "./mastodon";
import { deleteFromBluesky, postToBluesky, type BlueskyLinkCard } from "./bluesky";
import {
	buildGeneratingMessagePayload,
	buildPublishedMessagePayload,
	buildRejectedMessagePayload,
	buildReviewMessagePayload,
	editChannelMessage,
	sendReviewToDiscord,
} from "./discord";

export type { PipelineInput };

export interface PipelineResult {
	success: boolean;
	message?: string;
	title?: string;
	postType?: PostType;
	shouldPost?: boolean;
	skipReason?: string | null;
	summary?: string;
	postText?: string;
	status?: PostStatus;
	discordMode?: "bot" | "webhook" | "none";
	mode?: string;
}

export interface PublishabilityCheck {
	ok: boolean;
	reason?: string;
}

/**
 * Re-verify right before publishing that the topic still exists on Discourse,
 * is publicly readable (not 403/404, deleted, unlisted, or DM), and is not in an excluded category.
 * Fail-closed on any network or API error.
 */
export async function verifyTopicStillPublishable(
	topicId: number,
): Promise<PublishabilityCheck> {
	const topicCheck = await fetchPublicTopic(topicId);
	if (!topicCheck.ok || !topicCheck.topic) {
		return { ok: false, reason: topicCheck.reason || "게시글이 삭제되었거나 비공개 상태입니다" };
	}

	if (EXCLUDED_CATEGORY_IDS.includes(topicCheck.topic.categoryId)) {
		return { ok: false, reason: "제외 카테고리(구인/구직/홍보 등)로 이동되었습니다" };
	}

	const catCheck = await fetchPublicCategory(topicCheck.topic.categoryId);
	if (!catCheck.ok || !catCheck.category) {
		return { ok: false, reason: catCheck.reason || "카테고리가 비공개 상태입니다" };
	}

	if (
		EXCLUDED_CATEGORY_IDS.includes(catCheck.category.id) ||
		EXCLUDED_CATEGORY_SLUGS.includes(catCheck.category.slug)
	) {
		return { ok: false, reason: "제외 카테고리(구인/구직/홍보 등)로 이동되었습니다" };
	}

	return { ok: true };
}

export async function deleteFromPlatforms(
	env: Env,
	urls: {
		twitterUrl: string | null;
		mastodonUrl: string | null;
		blueskyUrl: string | null;
	},
	testMode: boolean,
): Promise<PlatformResult[]> {
	if (testMode) {
		const mocked: PlatformResult[] = [];
		if (urls.twitterUrl) mocked.push({ platform: "twitter", success: true });
		if (urls.mastodonUrl) mocked.push({ platform: "mastodon", success: true });
		if (urls.blueskyUrl) mocked.push({ platform: "bluesky", success: true });
		return mocked;
	}

	const tasks: Promise<PlatformResult>[] = [];
	if (urls.twitterUrl) tasks.push(deleteFromTwitter(env, urls.twitterUrl));
	if (urls.mastodonUrl) tasks.push(deleteFromMastodon(env, urls.mastodonUrl));
	if (urls.blueskyUrl) tasks.push(deleteFromBluesky(env, urls.blueskyUrl));

	const settled = await Promise.allSettled(tasks);
	return settled.map((r): PlatformResult =>
		r.status === "fulfilled"
			? r.value
			: {
					platform: "unknown",
					success: false,
					error: r.reason instanceof Error ? r.reason.message : String(r.reason),
				},
	);
}

export async function publishToPlatforms(
	env: Env,
	postText: string,
	testMode: boolean,
	linkCard?: BlueskyLinkCard,
	idempotencyKey?: string,
): Promise<PlatformResult[]> {
	if (testMode) {
		return [
			{ platform: "twitter", success: false, error: "테스트 모드 — 발송 안 함" },
			{ platform: "mastodon", success: false, error: "테스트 모드 — 발송 안 함" },
			{ platform: "bluesky", success: false, error: "테스트 모드 — 발송 안 함" },
		];
	}

	const hasTwitter = hasTwitterConfig(env);
	const hasMastodon = Boolean(env.MASTODON_INSTANCE_URL && env.MASTODON_ACCESS_TOKEN);
	const hasBluesky = Boolean(env.BLUESKY_HANDLE && env.BLUESKY_APP_PASSWORD);

	const platformPromises: Promise<PlatformResult>[] = [];
	if (hasTwitter) platformPromises.push(postToTwitter(env, fitTextForTwitter(postText)));
	if (hasMastodon) {
		platformPromises.push(
			postToMastodon(env, postText, { idempotencyKey }),
		);
	}
	if (hasBluesky) platformPromises.push(postToBluesky(env, postText, linkCard));

	const settled = await Promise.allSettled(platformPromises);
	const postedResults = settled.map((r): PlatformResult =>
		r.status === "fulfilled"
			? r.value
			: {
					platform: "unknown",
					success: false,
					error: r.reason instanceof Error ? r.reason.message : String(r.reason),
				},
	);

	return [
		hasTwitter
			? postedResults.find((r) => r.platform === "twitter") ?? {
					platform: "twitter",
					success: false,
					error: "발송 결과 없음",
				}
			: { platform: "twitter", success: false, error: "발송 안 함 (env 없음)" },
		hasMastodon
			? postedResults.find((r) => r.platform === "mastodon") ?? {
					platform: "mastodon",
					success: false,
					error: "발송 결과 없음",
				}
			: { platform: "mastodon", success: false, error: "발송 안 함 (env 없음)" },
		hasBluesky
			? postedResults.find((r) => r.platform === "bluesky") ?? {
					platform: "bluesky",
					success: false,
					error: "발송 결과 없음",
				}
			: { platform: "bluesky", success: false, error: "발송 안 함 (env 없음)" },
	];
}

export async function runPipeline(
	env: Env,
	input: PipelineInput,
	testMode: boolean,
): Promise<PipelineResult> {
	// Skip replies (only process the first post in a topic)
	if (input.postsCount !== undefined && input.postsCount > 1) {
		return { success: true, message: "Skipped: reply, not a new topic" };
	}

	// Skip excluded categories by webhook metadata
	if (EXCLUDED_CATEGORY_IDS.includes(input.categoryId)) {
		return { success: true, message: "Skipped: excluded category (by ID)" };
	}
	if (input.categorySlug && EXCLUDED_CATEGORY_SLUGS.includes(input.categorySlug)) {
		return { success: true, message: "Skipped: excluded category (by slug)" };
	}

	// Check category visibility & get human-readable category name (fail closed in live mode)
	let categoryName = input.categoryName || "";
	if (!testMode || input.categoryId > 0) {
		const catCheck = await fetchPublicCategory(input.categoryId);
		if (!catCheck.ok) {
			return { success: true, message: `Skipped: ${catCheck.reason}` };
		}
		categoryName = catCheck.category.name || categoryName;
		if (
			EXCLUDED_CATEGORY_IDS.includes(catCheck.category.id) ||
			EXCLUDED_CATEGORY_SLUGS.includes(catCheck.category.slug)
		) {
			return { success: true, message: "Skipped: excluded category (verified)" };
		}
	}

	// Fetch actual topic body from Discourse public JSON API.
	// Discourse's `topic_created` webhook omits `cooked` HTML, so fetching `/t/{id}.json`
	// gives the AI the full first post content, tags, and author (and also verifies public access).
	let topicTitle = input.topicTitle;
	let topicSlug = input.topicSlug;
	let topicContent = input.topicContent || "";
	let tags = input.tags ?? [];
	let authorName = input.authorName;

	if (!testMode || !topicContent) {
		const topicFetch = await fetchPublicTopic(input.topicId);
		if (!topicFetch.ok) {
			if (!testMode) {
				return { success: true, message: `Skipped: ${topicFetch.reason}` };
			}
		} else {
			topicTitle = topicFetch.topic.title || topicTitle;
			topicSlug = topicFetch.topic.slug || topicSlug;
			topicContent = topicFetch.topic.cooked || topicContent;
			if (topicFetch.topic.tags.length > 0) tags = topicFetch.topic.tags;
			authorName = topicFetch.topic.authorName || authorName;
		}
	}

	const topicUrl = `${DISCOURSE_BASE_URL}/t/${topicSlug}/${input.topicId}`;

	// Dedup check (allow retrying if a previous attempt stopped while 'generating')
	const existing = await env.DB.prepare(
		"SELECT id, status, discord_message_id FROM posts WHERE topic_id = ?",
	)
		.bind(input.topicId)
		.first<{ id: number; status: PostStatus; discord_message_id: string | null }>();
	if (existing && existing.status !== "generating") {
		return { success: true, message: "Already processed" };
	}

	// Immediately notify Discord (Bot mode) right after permission checks pass, before AI runs
	let discordMessageId: string | null = existing?.discord_message_id ?? null;
	let discordMode: "bot" | "webhook" | "none" = "none";

	if (!discordMessageId && env.DISCORD_BOT_TOKEN && env.DISCORD_CHANNEL_ID) {
		try {
			const generatingPayload = buildGeneratingMessagePayload({
				topicTitle,
				topicUrl,
				categoryName: categoryName || null,
				testMode,
			});
			const sent = await sendReviewToDiscord(env, generatingPayload);
			discordMessageId = sent.messageId;
			discordMode = sent.mode;
		} catch (err) {
			console.error("Initial Discord notification failed:", err);
		}
	}

	if (!existing) {
		await env.DB.prepare(
			`INSERT INTO posts (
				topic_id, topic_title, topic_url, summary,
				status, category_name, discord_notified, discord_message_id, updated_at
			) VALUES (?, ?, ?, '', 'generating', ?, ?, ?, datetime('now'))`,
		)
			.bind(
				input.topicId,
				topicTitle,
				topicUrl,
				categoryName || null,
				discordMessageId ? 1 : 0,
				discordMessageId,
			)
			.run();
	}

	// AI classification & summarization
	const aiResult = await summarizeAndClassify(env, {
		title: topicTitle,
		rawContent: topicContent || topicTitle,
		categoryName,
		tags,
		authorName,
	});

	// Assemble clean SNS post text
	const postText = buildSnsPostText({
		postType: aiResult.postType,
		title: topicTitle,
		summary: aiResult.summary,
		extraHashtag: aiResult.extraHashtag,
		topicUrl,
	});

	const initialStatus: PostStatus = aiResult.shouldPost ? "pending" : "skipped";

	// Update D1 row with generated draft (SNS publishing happens only after approval or 6h Cron)
	await env.DB.prepare(
		`UPDATE posts
		 SET topic_title = ?,
		     topic_url = ?,
		     summary = ?,
		     status = ?,
		     post_type = ?,
		     skip_reason = ?,
		     post_text = ?,
		     category_name = ?,
		     updated_at = datetime('now')
		 WHERE topic_id = ?`,
	)
		.bind(
			topicTitle,
			topicUrl,
			aiResult.summary,
			initialStatus,
			aiResult.postType,
			aiResult.skipReason,
			postText,
			categoryName || null,
			input.topicId,
		)
		.run();

	// Update the initial Discord message in-place with the generated draft & buttons,
	// or send a new message if initial Bot notification wasn't sent.
	try {
		const reviewPayload = buildReviewMessagePayload({
			topicId: input.topicId,
			topicTitle,
			topicUrl,
			postType: aiResult.postType,
			shouldPost: aiResult.shouldPost,
			skipReason: aiResult.skipReason,
			postText,
			categoryName: categoryName || null,
			testMode,
		});

		let updatedExisting = false;
		if (discordMessageId) {
			updatedExisting = await editChannelMessage(env, discordMessageId, reviewPayload);
			if (updatedExisting) {
				discordMode = "bot";
			}
		}

		if (!updatedExisting) {
			const sent = await sendReviewToDiscord(env, reviewPayload);
			discordMode = sent.mode;
			await env.DB.prepare(
				"UPDATE posts SET discord_notified = 1, discord_message_id = ? WHERE topic_id = ?",
			)
				.bind(sent.messageId, input.topicId)
				.run();
		}
	} catch (err) {
		console.error("Discord notification failed:", err);
	}

	return {
		success: true,
		title: topicTitle,
		postType: aiResult.postType,
		shouldPost: aiResult.shouldPost,
		skipReason: aiResult.skipReason,
		summary: aiResult.summary,
		postText,
		status: initialStatus,
		discordMode,
		mode: testMode ? "test" : "live",
	};
}

/**
 * Re-fetch the Discourse topic and regenerate a fresh AI draft when an admin clicks "다시 생성".
 */
export async function regenerateDraft(
	env: Env,
	post: PostRecord,
	customPrompt?: string,
): Promise<{
	topicTitle: string;
	postType: PostType;
	shouldPost: boolean;
	skipReason: string | null;
	summary: string;
	postText: string;
	categoryName: string | null;
}> {
	let topicTitle = post.topic_title;
	let rawContent = post.summary;
	let tags: string[] = [];
	let authorName: string | undefined;
	let categoryName = post.category_name;

	const topicFetch = await fetchPublicTopic(post.topic_id);
	if (topicFetch.ok && topicFetch.topic) {
		topicTitle = topicFetch.topic.title || topicTitle;
		rawContent = topicFetch.topic.cooked || rawContent;
		tags = topicFetch.topic.tags;
		authorName = topicFetch.topic.authorName;

		if (!categoryName && topicFetch.topic.categoryId > 0) {
			const catCheck = await fetchPublicCategory(topicFetch.topic.categoryId);
			if (catCheck.ok && catCheck.category) {
				categoryName = catCheck.category.name;
			}
		}
	}

	const aiResult = await summarizeAndClassify(
		env,
		{
			title: topicTitle,
			rawContent,
			categoryName: categoryName ?? undefined,
			tags,
			authorName,
			customPrompt,
			previousSummary: post.summary,
		},
		{ temperature: customPrompt ? 0.5 : 0.75 },
	);

	const postText = buildSnsPostText({
		postType: aiResult.postType,
		title: topicTitle,
		summary: aiResult.summary,
		extraHashtag: aiResult.extraHashtag,
		topicUrl: post.topic_url,
	});

	// If admin explicitly requested regeneration with a custom prompt, keep it ready for approval
	const shouldPost = customPrompt ? true : aiResult.shouldPost;
	const nextStatus: PostStatus = shouldPost ? "pending" : "skipped";

	await env.DB.prepare(
		`UPDATE posts
		 SET topic_title = ?,
		     summary = ?,
		     post_type = ?,
		     skip_reason = ?,
		     post_text = ?,
		     category_name = ?,
		     status = ?,
		     updated_at = datetime('now')
		 WHERE topic_id = ? AND status != 'published'`,
	)
		.bind(
			topicTitle,
			aiResult.summary,
			aiResult.postType,
			shouldPost ? null : aiResult.skipReason,
			postText,
			categoryName,
			nextStatus,
			post.topic_id,
		)
		.run();

	return {
		topicTitle,
		postType: aiResult.postType,
		shouldPost,
		skipReason: shouldPost ? null : aiResult.skipReason,
		summary: aiResult.summary,
		postText,
		categoryName,
	};
}

/**
 * Cron job (every 3 hours): auto-publish pending drafts that have received
 * no approve/reject/skip action in Discord for 6+ hours.
 * Re-verifies public visibility on Discourse right before publishing.
 */
export async function autoPublishExpiredPendingPosts(env: Env): Promise<{
	checked: number;
	published: number;
	cancelled: number;
	recovered: number;
}> {
	// First, recover any posts stuck in 'published' without published_at (crashed mid-publish >10m ago)
	const stuckRows = await env.DB.prepare(
		`SELECT * FROM posts
		 WHERE status = 'published'
		   AND published_at IS NULL
		   AND COALESCE(updated_at, created_at) <= datetime('now', '-10 minutes')
		 LIMIT 20`,
	).all<PostRecord>();

	let recovered = 0;
	for (const stuck of stuckRows.results ?? []) {
		try {
			const res = await env.DB.prepare(
				`UPDATE posts
				 SET status = 'pending',
				     reviewed_by = NULL,
				     updated_at = datetime('now')
				 WHERE topic_id = ? AND status = 'published' AND published_at IS NULL`,
			)
				.bind(stuck.topic_id)
				.run();

			if ((res.meta?.changes ?? 0) === 1) {
				recovered++;
				if (stuck.discord_message_id) {
					const postText =
						stuck.post_text || `${stuck.topic_title}\n\n${stuck.summary}\n\n${stuck.topic_url}`;
					await editChannelMessage(
						env,
						stuck.discord_message_id,
						buildReviewMessagePayload({
							topicId: stuck.topic_id,
							topicTitle: stuck.topic_title,
							topicUrl: stuck.topic_url,
							postType: (stuck.post_type ?? "discussion") as PostType,
							shouldPost: true,
							skipReason: null,
							postText,
							categoryName: stuck.category_name,
							disabled: false,
							statusNote: "🛠️ 이전 발행 처리가 중단되어 검토 상태로 자동 복구했습니다.",
						}),
					);
				}
			}
		} catch (err) {
			console.error(`Failed to recover stuck post #${stuck.topic_id}:`, err);
		}
	}

	const rows = await env.DB.prepare(
		`SELECT * FROM posts
		 WHERE status = 'pending'
		   AND COALESCE(updated_at, created_at) <= datetime('now', '-6 hours')
		 ORDER BY COALESCE(updated_at, created_at) ASC
		 LIMIT 20`,
	).all<PostRecord>();

	const pendingPosts = rows.results ?? [];
	let published = 0;
	let cancelled = 0;

	for (const post of pendingPosts) {
		try {
			// Re-verify the topic & category are still completely public and not excluded
			const verify = await verifyTopicStillPublishable(post.topic_id);

			if (!verify.ok) {
				const cancelReason = verify.reason || "게시글 검증 실패";
				const reviewerLabel = `자동 취소 (${cancelReason})`;
				const cancelLock = await env.DB.prepare(
					`UPDATE posts
					 SET status = 'rejected',
					     reviewed_by = ?,
					     errors = ?,
					     updated_at = datetime('now')
					 WHERE topic_id = ? AND status = 'pending'`,
				)
					.bind(
						reviewerLabel,
						JSON.stringify([{ platform: "discourse", error: cancelReason }]),
						post.topic_id,
					)
					.run();

				if ((cancelLock.meta?.changes ?? 0) === 1) {
					cancelled++;
					if (post.discord_message_id) {
						await editChannelMessage(
							env,
							post.discord_message_id,
							buildRejectedMessagePayload({
								topicId: post.topic_id,
								topicTitle: post.topic_title,
								topicUrl: post.topic_url,
								summary: post.summary,
								reviewedBy: reviewerLabel,
							}),
						);
					}
				}
				continue;
			}

			// Atomic lock to avoid double-publishing if an admin clicked approve simultaneously
			const autoReviewer = "자동 발행 (6시간 미응답)";
			const lockResult = await env.DB.prepare(
				`UPDATE posts
				 SET status = 'published',
				     reviewed_by = ?,
				     updated_at = datetime('now')
				 WHERE topic_id = ? AND status = 'pending'`,
			)
				.bind(autoReviewer, post.topic_id)
				.run();

			if ((lockResult.meta?.changes ?? 0) === 0) {
				continue;
			}

			const textToPublish =
				post.post_text || `${post.topic_title}\n\n${post.summary}\n\n${post.topic_url}`;
			const results = await publishToPlatforms(
				env,
				textToPublish,
				false,
				{
					uri: post.topic_url,
					title: post.topic_title,
					description: post.summary,
				},
				`ubuntu-kr-cron-${post.topic_id}-${Date.now()}`,
			);

			const errors = results
				.filter((r) => !r.success)
				.map((r) => ({ platform: r.platform, error: r.error }));

			const twitterUrl = results.find((r) => r.platform === "twitter")?.url || null;
			const mastodonUrl = results.find((r) => r.platform === "mastodon")?.url || null;
			const blueskyUrl = results.find((r) => r.platform === "bluesky")?.url || null;

			await env.DB.prepare(
				`UPDATE posts
				 SET twitter_url = ?,
				     mastodon_url = ?,
				     bluesky_url = ?,
				     errors = ?,
				     published_at = datetime('now'),
				     updated_at = datetime('now')
				 WHERE topic_id = ?`,
			)
				.bind(
					twitterUrl,
					mastodonUrl,
					blueskyUrl,
					errors.length > 0 ? JSON.stringify(errors) : null,
					post.topic_id,
				)
				.run();

			const publishedPayload = buildPublishedMessagePayload({
				topicId: post.topic_id,
				topicTitle: post.topic_title,
				topicUrl: post.topic_url,
				postText: textToPublish,
				postType: (post.post_type ?? "discussion") as PostType,
				results,
				reviewedBy: autoReviewer,
			});

			let updatedDiscord = false;
			if (post.discord_message_id) {
				updatedDiscord = await editChannelMessage(env, post.discord_message_id, publishedPayload);
			}
			if (!updatedDiscord) {
				await sendReviewToDiscord(env, publishedPayload);
			}

			published++;
		} catch (err) {
			console.error(`Cron auto-publish failed for topic #${post.topic_id}:`, err);
		}
	}

	console.log(
		`Cron auto-publish complete: checked=${pendingPosts.length}, published=${published}, cancelled=${cancelled}, recovered=${recovered}`,
	);
	return { checked: pendingPosts.length, published, cancelled, recovered };
}
