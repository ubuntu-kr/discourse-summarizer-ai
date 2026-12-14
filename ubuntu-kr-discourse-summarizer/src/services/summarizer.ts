import { z } from "zod";
import { DEFAULT_AI_MODEL, type Env, type PostType } from "../types";
import { htmlToPlainText } from "./discourse";

export interface SummarizeInput {
	title: string;
	rawContent: string;
	categoryName?: string;
	tags?: string[];
	authorName?: string;
	customPrompt?: string;
	previousSummary?: string;
}

export interface SummarizationResult {
	postType: PostType;
	shouldPost: boolean;
	skipReason: string | null;
	summary: string;
	extraHashtag: string | null;
}

const POST_TYPE_PREFIX: Record<PostType, string> = {
	showcase: "✨ [프로젝트 공유]",
	guide: "📘 [가이드·팁]",
	news: "📢 [소식]",
	discussion: "💬 [토론]",
	question: "🙋 [질문]",
	skip: "📝 [포럼 글]",
};

export const POST_TYPE_LABEL: Record<PostType, string> = {
	showcase: "✨ 프로젝트 공유",
	guide: "📘 가이드·팁",
	news: "📢 소식·공지",
	discussion: "💬 토론·비교",
	question: "🙋 질문·도움요청",
	skip: "⏭️ 스킵 추천",
};

const AiJsonSchema = z.object({
	post_type: z
		.enum(["showcase", "guide", "news", "discussion", "question", "skip"])
		.catch("discussion"),
	should_post: z.boolean().catch(true),
	skip_reason: z.string().nullable().optional().catch(null),
	summary: z.string().min(1),
	extra_hashtag: z.string().nullable().optional().catch(null),
});

const SYSTEM_PROMPT = `당신은 우분투 한국 커뮤니티(Ubuntu Korea Community) 공식 SNS 에디터입니다.
주어진 Discourse 포럼 게시글을 읽고 (1) 글 유형을 분류하고, (2) 공식 SNS에 공유할 가치가 있는지 판단한 뒤, (3) 자연스러운 한국어 소개 문구를 작성해 JSON으로만 응답하세요.

[글 유형(post_type) 및 발행 기준(should_post)]
- "showcase": 직접 만든 프로그램, 도구, 테마, 패키지, 프로젝트 공유 → should_post: true
- "guide": 설치법, 설정 가이드, 트러블슈팅 해결기, 팁과 강좌 → should_post: true
- "news": 우분투/리눅스 릴리스 소식, 행사·세미나 안내, 커뮤니티 공지 → should_post: true
- "discussion": 기술 비교, 경험 공유, 의미 있는 토론 주제 → should_post: true
- "question": 질문·도움 요청 글
  - 구체적인 배경이나 다른 사용자도 공감할 만한 질문이면 should_post: true
  - 1~2줄짜리 단순 문의, 맥락 없는 에러 로그 복붙, 검색 한 번으로 끝나는 너무 사소한 질문이면 should_post: false
- "skip": 단순 인사, 테스트 글, 광고/구인/홍보, 본문 내용이 거의 없는 글 → should_post: false

[summary 작성 규칙 — 매우 중요]
1. SNS 글 상단에 게시글 제목이 이미 별도로 표시됩니다. 제목을 그대로 반복하지 말고, 반드시 **본문에 담긴 구체적인 핵심 내용**(주요 기능, 해결 방법, 핵심 차이점, 질문 배경 등)을 1~2문장으로 전달하세요.
2. 말투는 반드시 **담백하고 친절한 해요체**로 통일하세요. (예: "~공개되었어요.", "~정리해 주셨어요.", "~기다리고 있어요.")
   - 반말("~알고 싶어?", "~모르겠어?") 금지
   - 반말과 존댓말 혼용 금지
   - 억지 낚시성/광고 봇 말투("~확인하세요!", "~꼭 좋은 이유가 있을까요?", "~궁금하다면?") 금지
3. 글 유형별 톤:
   - showcase: 무엇을 만들었고 어떤 특징이 있는지 구체적으로 소개
   - guide: 어떤 문제를 어떻게 해결·설정하는지 핵심 포인트 요약
   - news / discussion: 핵심 소식이나 주요 논점·비교 포인트 전달
   - question: 어떤 상황에서 막혔는지 요약하고, 경험 있는 커뮤니티 멤버의 도움을 자연스럽게 요청
4. 고유명사·외래어를 임의로 오역하지 마세요. (예: Winamp → Winamp 또는 윈앰프, apt → apt, Popamp → Popamp)
5. summary 안에는 해시태그(#), URL, 이모지, 줄바꿈을 넣지 마세요. 순수 한국어 문장만 작성하세요.
6. summary 길이는 공백 포함 **110자 이내**(최대 130자)로 간결하게 작성하세요.
7. should_post가 false여도 관리자가 수동 발행할 수 있도록 summary는 성실하게 작성하고, skip_reason에 한국어로 짧은 사유(30자 이내)를 적어주세요.

[extra_hashtag 규칙]
- 기본 해시태그(#Ubuntu #우분투한국커뮤니티)는 시스템이 자동으로 붙입니다.
- 글의 핵심 주제를 나타내는 추가 해시태그 1개만 # 기호와 공백 없이 반환하세요. (예: "Ubuntu2604", "Linux", "오픈소스", "네트워크"). 적절한 게 없으면 null.

[출력 형식]
반드시 아래 키만 포함한 유효한 JSON 객체 하나만 출력하세요. 마크다운 코드블록이나 부가 설명을 넣지 마세요.
{
  "post_type": "showcase" | "guide" | "news" | "discussion" | "question" | "skip",
  "should_post": true | false,
  "skip_reason": string | null,
  "summary": string,
  "extra_hashtag": string | null
}`;

function extractRawText(response: unknown): string {
	if (typeof response === "string") return response;
	if (response && typeof response === "object") {
		// OpenAI-compatible ChatCompletions format (Gemma 4, GLM 4.7, Kimi, Qwen3, etc.)
		if ("choices" in response && Array.isArray((response as { choices?: unknown[] }).choices)) {
			const first = (response as { choices: Array<{ message?: { content?: string }; text?: string }> }).choices[0];
			const content = first?.message?.content ?? first?.text;
			if (typeof content === "string") return content;
		}
		// Legacy Workers AI format
		if ("response" in response) {
			const val = (response as { response: unknown }).response;
			if (typeof val === "string") return val;
			if (val && typeof val === "object") return JSON.stringify(val);
		}
	}
	return String(response ?? "");
}

function parseJsonObject(raw: string): unknown {
	// Remove thinking blocks if a reasoning model emits them inline
	let cleaned = raw
		.replace(/<think>[\s\S]*?<\/think>/gi, "")
		.replace(/<thought>[\s\S]*?<\/thought>/gi, "")
		.trim();

	// Strip markdown fences
	const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fenceMatch) {
		cleaned = fenceMatch[1].trim();
	}

	try {
		return JSON.parse(cleaned);
	} catch {
		const start = cleaned.indexOf("{");
		const end = cleaned.lastIndexOf("}");
		if (start !== -1 && end > start) {
			return JSON.parse(cleaned.slice(start, end + 1));
		}
		throw new Error(`Failed to parse AI JSON output: ${cleaned.slice(0, 200)}`);
	}
}

function sanitizeHashtag(tag: string | null | undefined): string | null {
	if (!tag) return null;
	const cleaned = tag
		.replace(/^#+/, "")
		.replace(/[^\p{L}\p{N}_]/gu, "")
		.trim();
	if (!cleaned || cleaned.length > 24) return null;
	const lower = cleaned.toLowerCase();
	if (lower === "ubuntu" || lower === "우분투" || lower === "우분투한국커뮤니티") {
		return null;
	}
	return cleaned;
}

function sanitizeSummary(text: string): string {
	const cleaned = text
		.replace(/https?:\/\/\S+/g, "")
		.replace(/#[^\s#]+/g, "")
		.replace(/\s+/g, " ")
		.trim();
	return truncateText(cleaned, 140);
}

export function truncateText(text: string, maxLength: number): string {
	if (maxLength <= 3) return "";
	if (text.length <= maxLength) return text;
	const cut = text.slice(0, maxLength - 3);
	const lastSpace = cut.lastIndexOf(" ");
	return (lastSpace > Math.floor(maxLength * 0.4) ? cut.slice(0, lastSpace) : cut).trimEnd() + "...";
}

export async function summarizeAndClassify(
	env: Env,
	input: SummarizeInput,
	options?: { temperature?: number },
): Promise<SummarizationResult> {
	const plainContent = htmlToPlainText(input.rawContent, 3500);
	const model = (env.AI_MODEL || DEFAULT_AI_MODEL) as keyof AiModels;

	const userLines = [
		`카테고리: ${input.categoryName || "미지정"}`,
		input.tags && input.tags.length > 0 ? `태그: ${input.tags.join(", ")}` : null,
		input.authorName ? `작성자: ${input.authorName}` : null,
		`제목: ${input.title}`,
		`본문:\n${plainContent || "(본문 없음)"}`,
		input.previousSummary
			? `\n[이전 초안 (그대로 반복하지 말고 개선할 것)]\n${input.previousSummary}`
			: null,
		input.customPrompt?.trim()
			? `\n[운영진 추가 요청 — 출력 JSON 형식과 길이 제한을 지키면서 최우선 반영]\n${input.customPrompt.trim()}`
			: null,
	].filter(Boolean);

	const aiInput: Record<string, unknown> = {
		messages: [
			{ role: "system", content: SYSTEM_PROMPT },
			{ role: "user", content: userLines.join("\n") },
		],
		response_format: { type: "json_object" },
		max_tokens: 2048,
		temperature: options?.temperature ?? 0.4,
	};

	// Cast model/input because newer Workers AI models (e.g. gemma-4-26b-a4b-it)
	// may be newer than locally generated worker-configuration.d.ts
	const response = await (env.AI.run as (m: string, i: Record<string, unknown>) => Promise<unknown>)(
		model as string,
		aiInput,
	);

	const rawText = extractRawText(response);

	try {
		const parsed = AiJsonSchema.parse(parseJsonObject(rawText));
		const postType: PostType = parsed.post_type;
		const shouldPost = postType === "skip" ? false : parsed.should_post;
		const summary = sanitizeSummary(parsed.summary);
		const extraHashtag = sanitizeHashtag(parsed.extra_hashtag);
		const skipReason = !shouldPost
			? (parsed.skip_reason?.trim() || (postType === "skip" ? "SNS 공유 대상 아님" : "내용이 단순하거나 짧음"))
			: null;

		return {
			postType,
			shouldPost,
			skipReason,
			summary: summary || truncateText(plainContent || input.title, 120),
			extraHashtag,
		};
	} catch (err) {
		console.error("AI JSON parsing failed, falling back to plain text:", err, rawText.slice(0, 300));
		const fallbackSummary = sanitizeSummary(
			rawText.replace(/<think>[\s\S]*?<\/think>/gi, "") || plainContent || input.title,
		);
		return {
			postType: "discussion",
			shouldPost: true,
			skipReason: null,
			summary: fallbackSummary || truncateText(input.title, 120),
			extraHashtag: null,
		};
	}
}

/**
 * Assemble the final SNS post text cleanly, guaranteed to fit within Bluesky's 300-grapheme limit
 * without breaking hashtags or URLs.
 */
export function buildSnsPostText(params: {
	postType: PostType;
	title: string;
	summary: string;
	extraHashtag: string | null;
	topicUrl: string;
	maxChars?: number;
}): string {
	const maxChars = params.maxChars ?? 300;
	const prefix = POST_TYPE_PREFIX[params.postType] ?? POST_TYPE_PREFIX.discussion;
	const titleLine = `${prefix} ${params.title.trim()}`;

	const hashtags = ["#Ubuntu", "#우분투한국커뮤니티"];
	if (params.extraHashtag) {
		hashtags.push(`#${params.extraHashtag}`);
	}
	const hashtagLine = hashtags.join(" ");
	const footer = `${hashtagLine}\n${params.topicUrl}`;

	// Reserve space for titleLine + "\n\n" + summary + "\n\n" + footer
	const overhead = titleLine.length + 2 + 2 + footer.length;
	const maxSummaryLen = maxChars - overhead;

	if (maxSummaryLen >= 30) {
		const finalSummary = truncateText(params.summary.trim(), maxSummaryLen);
		return `${titleLine}\n\n${finalSummary}\n\n${footer}`;
	}

	// If title + URL is unusually long, shorten title slightly so summary still fits
	const trimmedTitle = truncateText(titleLine, Math.max(40, maxChars - footer.length - 64));
	const remaining = Math.max(20, maxChars - trimmedTitle.length - 4 - footer.length);
	const finalSummary = truncateText(params.summary.trim(), remaining);
	return `${trimmedTitle}\n\n${finalSummary}\n\n${footer}`;
}

/**
 * Twitter/X counts URLs as 23 chars and CJK characters as weight 2 (max 280 weighted units).
 */
export function getTwitterWeightedLength(text: string): number {
	const withoutUrls = text.replace(/https?:\/\/\S+/g, "X".repeat(23));
	let weight = 0;
	for (const ch of withoutUrls) {
		const code = ch.codePointAt(0) ?? 0;
		// Basic Latin / ASCII counts as 1, CJK/Emoji/most non-Latin counts as 2
		weight += code <= 0x10ff ? 1 : 2;
	}
	return weight;
}

/**
 * Ensure text fits Twitter's 280 weighted-char limit while preserving the trailing URL and hashtags.
 */
export function fitTextForTwitter(text: string): string {
	if (getTwitterWeightedLength(text) <= 280) return text;

	const lines = text.split("\n");
	const urlLine = lines[lines.length - 1]?.startsWith("http") ? lines.pop()! : "";
	const tagLine = lines[lines.length - 1]?.startsWith("#") ? lines.pop()! : "";
	const body = lines.join("\n").trim();

	const suffixParts = [tagLine, urlLine].filter(Boolean);
	const suffix = suffixParts.length > 0 ? `\n\n${suffixParts.join("\n")}` : "";
	const suffixWeight = getTwitterWeightedLength(suffix);
	const budget = 280 - suffixWeight - 3; // reserve "..."

	if (budget <= 10) {
		return [body.slice(0, 40) + "...", urlLine].filter(Boolean).join("\n\n");
	}

	let acc = "";
	let weight = 0;
	for (const ch of body) {
		const code = ch.codePointAt(0) ?? 0;
		const w = code <= 0x10ff ? 1 : 2;
		if (weight + w > budget) break;
		acc += ch;
		weight += w;
	}
	const lastSpace = acc.lastIndexOf(" ");
	const cut = (lastSpace > acc.length * 0.5 ? acc.slice(0, lastSpace) : acc).trimEnd();
	return `${cut}...${suffix}`;
}
