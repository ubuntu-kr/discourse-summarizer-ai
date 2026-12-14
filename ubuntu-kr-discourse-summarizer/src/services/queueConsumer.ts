import type { Env, PostRecord, PostType, QueueJobMessage } from "../types";
import {
	buildDeletedMessagePayload,
	buildGenerationFailedMessagePayload,
	buildPublishedMessagePayload,
	buildRejectedMessagePayload,
	buildReviewMessagePayload,
	editChannelMessage,
	editInteractionOriginalMessage,
	type DiscordMessagePayload,
} from "./discord";
import {
	deleteFromPlatforms,
	publishToPlatforms,
	regenerateDraft,
	runPipeline,
	verifyTopicStillPublishable,
} from "./pipeline";

async function updateDiscordMessage(
	env: Env,
	applicationId: string,
	interactionToken: string,
	discordMessageId: string | null,
	payload: DiscordMessagePayload,
): Promise<void> {
	const updated = await editInteractionOriginalMessage(
		applicationId,
		interactionToken,
		payload,
	);
	if (!updated && discordMessageId) {
		await editChannelMessage(env, discordMessageId, payload);
	}
}

async function handleRegenerateJob(
	env: Env,
	job: Extract<QueueJobMessage, { type: "regenerate_draft" }>,
): Promise<void> {
	const post = await env.DB.prepare("SELECT * FROM posts WHERE topic_id = ?")
		.bind(job.topicId)
		.first<PostRecord>();

	if (!post) {
		console.warn(`Queue regenerate_draft: topic #${job.topicId} not found in D1`);
		return;
	}
	if (post.status === "published") {
		return;
	}

	const currentText = post.post_text || post.summary;

	try {
		const refreshed = await regenerateDraft(env, post, job.customPrompt);
		const promptNote = job.customPrompt
			? `🔄 ${job.reviewer}님 요청으로 재생성 (프롬프트: "${job.customPrompt.slice(0, 80)}${job.customPrompt.length > 80 ? "..." : ""}")`
			: `🔄 ${job.reviewer}님의 요청으로 초안을 새로 작성했습니다.`;

		const payload = buildReviewMessagePayload({
			topicId: post.topic_id,
			topicTitle: refreshed.topicTitle,
			topicUrl: post.topic_url,
			postType: refreshed.postType,
			shouldPost: refreshed.shouldPost,
			skipReason: refreshed.skipReason,
			postText: refreshed.postText,
			categoryName: refreshed.categoryName,
			testMode: job.testMode,
			statusNote: promptNote,
		});

		await updateDiscordMessage(
			env,
			job.applicationId,
			job.interactionToken,
			post.discord_message_id,
			payload,
		);
	} catch (err) {
		console.error(`Queue regenerate_draft failed for topic #${job.topicId}:`, err);
		const fallback = buildReviewMessagePayload({
			topicId: post.topic_id,
			topicTitle: post.topic_title,
			topicUrl: post.topic_url,
			postType: (post.post_type ?? "discussion") as PostType,
			shouldPost: post.status !== "skipped",
			skipReason: post.skip_reason,
			postText: currentText,
			categoryName: post.category_name,
			testMode: job.testMode,
			statusNote: `⚠️ 재생성에 실패했습니다: ${err instanceof Error ? err.message : String(err)}`,
		});
		await updateDiscordMessage(
			env,
			job.applicationId,
			job.interactionToken,
			post.discord_message_id,
			fallback,
		);
	}
}

async function handleApprovePublishJob(
	env: Env,
	job: Extract<QueueJobMessage, { type: "approve_publish" }>,
	queueMessageId: string,
): Promise<void> {
	const post = await env.DB.prepare("SELECT * FROM posts WHERE topic_id = ?")
		.bind(job.topicId)
		.first<PostRecord>();

	if (!post) {
		console.warn(`Queue approve_publish: topic #${job.topicId} not found in D1`);
		return;
	}

	try {
		// Re-verify topic still exists, is publicly readable, and is not in an excluded category
		if (!job.testMode) {
			const verify = await verifyTopicStillPublishable(post.topic_id);
			if (!verify.ok) {
				const reason = verify.reason || "게시글 검증 실패";
				const blockedBy = `${job.reviewedBy} → 발행 차단 (${reason})`;

				await env.DB.prepare(
					`UPDATE posts
					 SET status = 'rejected',
					     reviewed_by = ?,
					     errors = ?,
					     updated_at = datetime('now')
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
					testMode: job.testMode,
				});

				await updateDiscordMessage(
					env,
					job.applicationId,
					job.interactionToken,
					post.discord_message_id,
					blockedPayload,
				);
				return;
			}
		}

		const results = await publishToPlatforms(
			env,
			job.postText,
			job.testMode,
			{
				uri: post.topic_url,
				title: post.topic_title,
				description: post.summary,
			},
			`ubuntu-kr-pub-${post.topic_id}-${queueMessageId}`,
		);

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
			     published_at = datetime('now'),
			     updated_at = datetime('now')
			 WHERE topic_id = ?`,
		)
			.bind(
				job.postText,
				twitterUrl,
				mastodonUrl,
				blueskyUrl,
				errors.length > 0 ? JSON.stringify(errors) : null,
				job.reviewedBy,
				post.topic_id,
			)
			.run();

		const payload = buildPublishedMessagePayload({
			topicId: post.topic_id,
			topicTitle: post.topic_title,
			topicUrl: post.topic_url,
			postText: job.postText,
			postType: (post.post_type ?? "discussion") as PostType,
			results,
			reviewedBy: job.reviewedBy,
			testMode: job.testMode,
		});

		await updateDiscordMessage(
			env,
			job.applicationId,
			job.interactionToken,
			post.discord_message_id,
			payload,
		);
	} catch (err) {
		console.error(`Queue approve_publish failed for topic #${job.topicId}:`, err);
		await env.DB.prepare(
			`UPDATE posts
			 SET status = 'pending',
			     reviewed_by = NULL,
			     updated_at = datetime('now')
			 WHERE topic_id = ?`,
		)
			.bind(post.topic_id)
			.run();

		const fallback = buildReviewMessagePayload({
			topicId: post.topic_id,
			topicTitle: post.topic_title,
			topicUrl: post.topic_url,
			postType: (post.post_type ?? "discussion") as PostType,
			shouldPost: true,
			skipReason: null,
			postText: job.postText,
			categoryName: post.category_name,
			testMode: job.testMode,
			statusNote: `⚠️ 발행 처리 중 오류가 발생했습니다: ${err instanceof Error ? err.message : String(err)}`,
		});
		await updateDiscordMessage(
			env,
			job.applicationId,
			job.interactionToken,
			post.discord_message_id,
			fallback,
		);
	}
}

async function handleDeletePublishedJob(
	env: Env,
	job: Extract<QueueJobMessage, { type: "delete_published" }>,
): Promise<void> {
	const post = await env.DB.prepare("SELECT * FROM posts WHERE topic_id = ?")
		.bind(job.topicId)
		.first<PostRecord>();

	if (!post) {
		console.warn(`Queue delete_published: topic #${job.topicId} not found in D1`);
		return;
	}

	const results = await deleteFromPlatforms(
		env,
		{
			twitterUrl: post.twitter_url,
			mastodonUrl: post.mastodon_url,
			blueskyUrl: post.bluesky_url,
		},
		job.testMode,
	);

	const twitterDeleted = results.find((r) => r.platform === "twitter")?.success ?? false;
	const mastodonDeleted = results.find((r) => r.platform === "mastodon")?.success ?? false;
	const blueskyDeleted = results.find((r) => r.platform === "bluesky")?.success ?? false;

	const remainingTwitter = twitterDeleted ? null : post.twitter_url;
	const remainingMastodon = mastodonDeleted ? null : post.mastodon_url;
	const remainingBluesky = blueskyDeleted ? null : post.bluesky_url;
	const hasRemainingPlatforms = Boolean(
		remainingTwitter || remainingMastodon || remainingBluesky,
	);

	const failedDeletions = results
		.filter((r) => !r.success)
		.map((r) => ({ platform: r.platform, error: `delete failed: ${r.error}` }));

	const nextStatus = hasRemainingPlatforms ? "published" : "deleted";
	const reviewerNote = hasRemainingPlatforms
		? `${job.deletedBy} (일부 삭제 실패)`
		: job.reason
			? `${job.deletedBy} 삭제 (${job.reason})`
			: `${job.deletedBy} 삭제`;

	await env.DB.prepare(
		`UPDATE posts
		 SET status = ?,
		     twitter_url = ?,
		     mastodon_url = ?,
		     bluesky_url = ?,
		     errors = ?,
		     reviewed_by = ?,
		     updated_at = datetime('now')
		 WHERE topic_id = ?`,
	)
		.bind(
			nextStatus,
			remainingTwitter,
			remainingMastodon,
			remainingBluesky,
			failedDeletions.length > 0 ? JSON.stringify(failedDeletions) : null,
			reviewerNote,
			post.topic_id,
		)
		.run();

	const payload = buildDeletedMessagePayload({
		topicId: post.topic_id,
		topicTitle: post.topic_title,
		topicUrl: post.topic_url,
		postText: post.post_text || post.summary,
		results,
		deletedBy: job.deletedBy,
		reason: job.reason,
		hasRemainingPlatforms,
		testMode: job.testMode,
	});

	await updateDiscordMessage(
		env,
		job.applicationId,
		job.interactionToken,
		post.discord_message_id,
		payload,
	);
}

export async function handleQueueBatch(
	batch: MessageBatch<QueueJobMessage>,
	env: Env,
): Promise<void> {
	for (const message of batch.messages) {
		const job = message.body;
		try {
			switch (job.type) {
				case "process_topic":
					await runPipeline(env, job.input, job.testMode);
					message.ack();
					break;
				case "regenerate_draft":
					await handleRegenerateJob(env, job);
					message.ack();
					break;
				case "approve_publish":
					await handleApprovePublishJob(env, job, message.id);
					message.ack();
					break;
				case "delete_published":
					await handleDeletePublishedJob(env, job);
					message.ack();
					break;
				default:
					console.warn("Unknown queue job message:", job);
					message.ack();
			}
		} catch (err) {
			console.error(`Queue job ${job.type} failed (attempt ${message.attempts}):`, err);
			if (job.type === "process_topic" && message.attempts < 3) {
				message.retry({ delaySeconds: 30 });
			} else {
				if (job.type === "process_topic") {
					try {
						const failedPost = await env.DB.prepare(
							"SELECT * FROM posts WHERE topic_id = ? AND status = 'generating'",
						)
							.bind(job.input.topicId)
							.first<PostRecord>();
						if (failedPost?.discord_message_id) {
							await editChannelMessage(
								env,
								failedPost.discord_message_id,
								buildGenerationFailedMessagePayload({
									topicId: failedPost.topic_id,
									topicTitle: failedPost.topic_title,
									topicUrl: failedPost.topic_url,
									categoryName: failedPost.category_name,
									errorMessage: err instanceof Error ? err.message : String(err),
									testMode: job.testMode,
								}),
							);
						}
					} catch (notifyErr) {
						console.error("Failed to update Discord on generation failure:", notifyErr);
					}
				}
				message.ack();
			}
		}
	}
}
