import type { Env, PlatformResult, PostType } from "../types";
import { countGraphemes, getTwitterWeightedLength, POST_TYPE_LABEL } from "./summarizer";

const DISCORD_API_BASE = "https://discord.com/api/v10";

export interface DiscordEmbed {
	title?: string;
	description?: string;
	url?: string;
	color?: number;
	fields?: Array<{ name: string; value: string; inline?: boolean }>;
	footer?: { text: string };
	timestamp?: string;
}

export interface DiscordButton {
	type: 2;
	style: 1 | 2 | 3 | 4;
	label: string;
	custom_id: string;
	disabled?: boolean;
}

export interface DiscordActionRow {
	type: 1;
	components: DiscordButton[];
}

export interface DiscordMessagePayload {
	embeds: DiscordEmbed[];
	components?: DiscordActionRow[];
}

export interface ReviewMessageParams {
	topicId: number;
	topicTitle: string;
	topicUrl: string;
	postType: PostType;
	shouldPost: boolean;
	skipReason: string | null;
	postText: string;
	categoryName?: string | null;
	testMode?: boolean;
	disabled?: boolean;
	statusNote?: string;
}

function makeCustomId(action: string, topicId: number, testMode?: boolean): string {
	return testMode ? `${action}:${topicId}:test` : `${action}:${topicId}`;
}

function quotePreview(text: string): string {
	return text
		.split("\n")
		.map((line) => (line.trim() === "" ? "> \u200B" : `> ${line}`))
		.join("\n");
}

export function buildGeneratingMessagePayload(params: {
	topicTitle: string;
	topicUrl: string;
	categoryName?: string | null;
	testMode?: boolean;
}): DiscordMessagePayload {
	const testPrefix = params.testMode ? "[TEST] " : "";
	return {
		embeds: [
			{
				title: `${testPrefix}⏳ [새 포럼 글 · AI 초안 작성 중] ${params.topicTitle}`,
				description: `새 공개 게시글이 등록되어 AI가 본문을 분석하고 SNS 초안을 작성 중입니다...\n\n🔗 ${params.topicUrl}`,
				url: params.topicUrl,
				color: 0x3b82f6,
				fields: [
					{ name: "카테고리", value: params.categoryName || "-", inline: true },
					{ name: "상태", value: "AI 요약 생성 중", inline: true },
				],
				footer: { text: "Ubuntu Korea Community · 초안이 완성되면 이 메시지가 자동으로 업데이트됩니다" },
				timestamp: new Date().toISOString(),
			},
		],
		components: [],
	};
}

export function buildGenerationFailedMessagePayload(params: {
	topicId: number;
	topicTitle: string;
	topicUrl: string;
	categoryName?: string | null;
	errorMessage: string;
	testMode?: boolean;
}): DiscordMessagePayload {
	const testPrefix = params.testMode ? "[TEST] " : "";
	return {
		embeds: [
			{
				title: `${testPrefix}⚠️ [AI 초안 생성 실패] ${params.topicTitle}`,
				description: `AI 초안 작성 중 오류가 발생했습니다.\n\`${params.errorMessage.slice(0, 300)}\``,
				url: params.topicUrl,
				color: 0xe67e22,
				fields: [{ name: "카테고리", value: params.categoryName || "-", inline: true }],
				footer: { text: "Ubuntu Korea Community · 아래 버튼으로 다시 생성할 수 있습니다" },
				timestamp: new Date().toISOString(),
			},
		],
		components: [
			{
				type: 1,
				components: [
					{
						type: 2,
						style: 2,
						label: "🔄 다시 생성",
						custom_id: makeCustomId("regenerate", params.topicId, params.testMode),
					},
				],
			},
		],
	};
}

export function buildReviewMessagePayload(params: ReviewMessageParams): DiscordMessagePayload {
	const testPrefix = params.testMode ? "[TEST] " : "";
	const isSkip = !params.shouldPost;
	const title = isSkip
		? `${testPrefix}⏭️ [AI 스킵 추천] ${params.topicTitle}`
		: `${testPrefix}📝 [SNS 발행 대기] ${params.topicTitle}`;

	const color = isSkip ? 0x95a5a6 : 0xf59e0b;
	const descriptionParts: string[] = [];

	if (isSkip && params.skipReason) {
		descriptionParts.push(`**스킵 사유:** ${params.skipReason}`);
		descriptionParts.push(`**초안 미리보기:**\n${quotePreview(params.postText)}`);
	} else {
		descriptionParts.push(quotePreview(params.postText));
	}

	if (params.statusNote) {
		descriptionParts.push(`\n*${params.statusNote}*`);
	}

	const graphemes = countGraphemes(params.postText);
	const twitterWeight = getTwitterWeightedLength(params.postText);
	const lengthInfo =
		twitterWeight > 280
			? `${graphemes}/300자 (X: ${twitterWeight}/280, 자동 축약)`
			: `${graphemes}/300자`;

	const fields: Array<{ name: string; value: string; inline?: boolean }> = [
		{ name: "분류", value: POST_TYPE_LABEL[params.postType] ?? params.postType, inline: true },
		{ name: "카테고리", value: params.categoryName || "-", inline: true },
		{ name: "글자 수", value: lengthInfo, inline: true },
	];

	const buttons: DiscordButton[] = [
		{
			type: 2,
			style: 3,
			label: isSkip ? "✅ 그래도 발행" : "✅ SNS 발행",
			custom_id: makeCustomId("approve", params.topicId, params.testMode),
			disabled: params.disabled,
		},
		{
			type: 2,
			style: 1,
			label: "✏️ 수정 후 발행",
			custom_id: makeCustomId("edit", params.topicId, params.testMode),
			disabled: params.disabled,
		},
		{
			type: 2,
			style: 2,
			label: "🔄 다시 생성",
			custom_id: makeCustomId("regenerate", params.topicId, params.testMode),
			disabled: params.disabled,
		},
	];

	if (!isSkip) {
		buttons.push({
			type: 2,
			style: 4,
			label: "❌ 건너뛰기",
			custom_id: makeCustomId("reject", params.topicId, params.testMode),
			disabled: params.disabled,
		});
	}

	return {
		embeds: [
			{
				title,
				description: descriptionParts.join("\n\n"),
				url: params.topicUrl,
				color,
				fields,
				footer: {
					text: isSkip
						? "Ubuntu Korea Community · AI 스킵 추천 (자동 발행 안 됨)"
						: "Ubuntu Korea Community · 6시간 내 미응답 시 자동 발행됩니다",
				},
				timestamp: new Date().toISOString(),
			},
		],
		components: [{ type: 1, components: buttons }],
	};
}

export function buildPublishedMessagePayload(params: {
	topicId: number;
	topicTitle: string;
	topicUrl: string;
	postText: string;
	postType: PostType;
	results: PlatformResult[];
	reviewedBy: string;
	testMode?: boolean;
	disabled?: boolean;
	statusNote?: string;
}): DiscordMessagePayload {
	const testPrefix = params.testMode ? "[TEST] " : "";
	const attempted = params.results.filter((r) => !r.error?.includes("env 없음"));
	const anySucceeded = params.results.some((r) => r.success);
	const allSucceeded = attempted.length > 0 && attempted.every((r) => r.success);
	const color = allSucceeded ? 0x2ecc71 : 0xe67e22;

	const fields = params.results.map((r) => ({
		name: r.platform.charAt(0).toUpperCase() + r.platform.slice(1),
		value: r.success ? `[View post](${r.url})` : `Failed: ${r.error}`,
		inline: true,
	}));

	fields.push({
		name: "분류",
		value: POST_TYPE_LABEL[params.postType] ?? params.postType,
		inline: true,
	});
	fields.push({
		name: "승인자",
		value: params.reviewedBy,
		inline: true,
	});

	const descriptionParts = [quotePreview(params.postText)];
	if (params.statusNote) {
		descriptionParts.push(`*${params.statusNote}*`);
	}

	const components: DiscordActionRow[] = anySucceeded
		? [
				{
					type: 1,
					components: [
						{
							type: 2,
							style: 4,
							label: "🗑️ SNS 게시물 삭제",
							custom_id: makeCustomId("delete_prompt", params.topicId, params.testMode),
							disabled: params.disabled,
						},
					],
				},
			]
		: [];

	return {
		embeds: [
			{
				title: `${testPrefix}${allSucceeded ? "✅ [SNS 발행 완료]" : "⚠️ [SNS 발행 결과]"} ${params.topicTitle}`,
				description: descriptionParts.join("\n\n"),
				url: params.topicUrl,
				color,
				fields,
				footer: { text: "Ubuntu Korea Community · 삭제 버튼은 SNS 게시물만 삭제합니다" },
				timestamp: new Date().toISOString(),
			},
		],
		components,
	};
}

export function buildDeletedMessagePayload(params: {
	topicId: number;
	topicTitle: string;
	topicUrl: string;
	postText: string;
	results: PlatformResult[];
	deletedBy: string;
	reason?: string;
	hasRemainingPlatforms: boolean;
	testMode?: boolean;
}): DiscordMessagePayload {
	const testPrefix = params.testMode ? "[TEST] " : "";
	const allDeleted = !params.hasRemainingPlatforms;

	const fields = params.results.map((r) => ({
		name: r.platform.charAt(0).toUpperCase() + r.platform.slice(1),
		value: r.success ? "삭제 완료" : `삭제 실패: ${r.error}`,
		inline: true,
	}));
	fields.push({
		name: "처리자",
		value: params.deletedBy,
		inline: true,
	});

	const descriptionParts: string[] = [];
	if (params.reason) {
		descriptionParts.push(`**삭제 사유:** ${params.reason}`);
	}
	descriptionParts.push(quotePreview(params.postText));

	const components: DiscordActionRow[] = params.hasRemainingPlatforms
		? [
				{
					type: 1,
					components: [
						{
							type: 2,
							style: 4,
							label: "🗑️ 남은 SNS 게시물 다시 삭제",
							custom_id: makeCustomId("delete_prompt", params.topicId, params.testMode),
						},
					],
				},
			]
		: [
				{
					type: 1,
					components: [
						{
							type: 2,
							style: 2,
							label: "↩️ 다시 검토 / 재발행",
							custom_id: makeCustomId("reopen", params.topicId, params.testMode),
						},
					],
				},
			];

	return {
		embeds: [
			{
				title: `${testPrefix}${allDeleted ? "🗑️ [SNS 게시물 삭제 완료]" : "⚠️ [SNS 일부 삭제 실패]"} ${params.topicTitle}`,
				description: descriptionParts.join("\n\n"),
				url: params.topicUrl,
				color: allDeleted ? 0x64748b : 0xe67e22,
				fields,
				footer: { text: "Ubuntu Korea Community · Discourse 원글은 영향받지 않습니다" },
				timestamp: new Date().toISOString(),
			},
		],
		components,
	};
}

export function buildRejectedMessagePayload(params: {
	topicId: number;
	topicTitle: string;
	topicUrl: string;
	summary: string;
	reviewedBy: string;
	testMode?: boolean;
}): DiscordMessagePayload {
	const testPrefix = params.testMode ? "[TEST] " : "";
	return {
		embeds: [
			{
				title: `${testPrefix}🚫 [발행 건너뜀] ${params.topicTitle}`,
				description: `**${params.reviewedBy}**님이 SNS 발행을 건너뛰었습니다.\n\n> ${params.summary}`,
				url: params.topicUrl,
				color: 0x64748b,
				footer: { text: "Ubuntu Korea Community" },
				timestamp: new Date().toISOString(),
			},
		],
		components: [
			{
				type: 1,
				components: [
					{
						type: 2,
						style: 2,
						label: "↩️ 다시 검토하기",
						custom_id: makeCustomId("reopen", params.topicId, params.testMode),
					},
				],
			},
		],
	};
}

/**
 * Send draft to Discord for human approval.
 * Uses Bot API (with interactive buttons) when DISCORD_BOT_TOKEN & DISCORD_CHANNEL_ID are set,
 * otherwise falls back to DISCORD_WEBHOOK_URL without buttons.
 */
export async function sendReviewToDiscord(
	env: Env,
	payload: DiscordMessagePayload,
): Promise<{ messageId: string | null; mode: "bot" | "webhook" | "none" }> {
	if (env.DISCORD_BOT_TOKEN && env.DISCORD_CHANNEL_ID) {
		const res = await fetch(
			`${DISCORD_API_BASE}/channels/${env.DISCORD_CHANNEL_ID}/messages`,
			{
				method: "POST",
				headers: {
					Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify(payload),
				signal: AbortSignal.timeout(8000),
			},
		);

		if (!res.ok) {
			const errBody = await res.text();
			throw new Error(`Discord Bot send failed: HTTP ${res.status}: ${errBody}`);
		}

		const data = (await res.json()) as { id?: string };
		return { messageId: data.id ?? null, mode: "bot" };
	}

	if (env.DISCORD_WEBHOOK_URL) {
		const webhookPayload: DiscordMessagePayload = {
			embeds: payload.embeds.map((embed) => ({
				...embed,
				footer: {
					text: "Ubuntu Korea Community · 승인 버튼 활성화를 위해 DISCORD_BOT_TOKEN / DISCORD_CHANNEL_ID 설정이 필요합니다",
				},
			})),
		};

		const res = await fetch(env.DISCORD_WEBHOOK_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(webhookPayload),
			signal: AbortSignal.timeout(8000),
		});

		if (!res.ok) {
			const errBody = await res.text();
			throw new Error(`Discord webhook send failed: HTTP ${res.status}: ${errBody}`);
		}

		return { messageId: null, mode: "webhook" };
	}

	return { messageId: null, mode: "none" };
}

/**
 * Edit an existing Discord channel message via Bot token (used by Cron auto-publish).
 */
export async function editChannelMessage(
	env: Env,
	messageId: string,
	payload: DiscordMessagePayload,
): Promise<boolean> {
	if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_CHANNEL_ID || !messageId) {
		return false;
	}

	const res = await fetch(
		`${DISCORD_API_BASE}/channels/${env.DISCORD_CHANNEL_ID}/messages/${messageId}`,
		{
			method: "PATCH",
			headers: {
				Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(8000),
		},
	);

	if (!res.ok) {
		const errBody = await res.text();
		console.error(`Failed to edit Discord channel message ${messageId}: HTTP ${res.status}: ${errBody}`);
		return false;
	}

	return true;
}

/**
 * Edit the original Discord message after a deferred interaction completes.
 */
export async function editInteractionOriginalMessage(
	applicationId: string,
	interactionToken: string,
	payload: DiscordMessagePayload,
): Promise<boolean> {
	const res = await fetch(
		`${DISCORD_API_BASE}/webhooks/${applicationId}/${interactionToken}/messages/@original`,
		{
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(8000),
		},
	);

	if (!res.ok) {
		const errBody = await res.text();
		console.error(`Failed to edit Discord interaction message: HTTP ${res.status}: ${errBody}`);
		return false;
	}

	return true;
}
