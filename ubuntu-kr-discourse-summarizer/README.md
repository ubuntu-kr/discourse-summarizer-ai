# Ubuntu Korea Discourse Summarizer AI

Ubuntu Korea Discourse 포럼의 새 게시글을 Cloudflare Workers AI(`@cf/google/gemma-4-26b-a4b-it`)로 분류·요약하고, **Discord 운영진 승인(Human-in-the-loop)**을 거쳐 Twitter/X, Mastodon, Bluesky에 발행하는 Cloudflare Worker입니다.

## 동작 흐름

1. **Discourse 웹훅 수신 (`POST /webhook/discourse/viral`)**
   - HMAC 서명 검증, 비공개/제외 카테고리 차단 (fail-closed)
   - Discourse 공개 JSON API(`/t/{id}.json`, `/c/{categoryId}/show.json`)에서 **실제 첫 포스트 본문, 카테고리명, 태그, 작성자**를 조회
2. **AI 유형 분류 & 초안 생성 (Workers AI)**
   - 기본 모델: `@cf/google/gemma-4-26b-a4b-it` (`wrangler.jsonc`의 `vars.AI_MODEL`로 변경 가능)
   - 글 유형 분류(`showcase` / `guide` / `news` / `discussion` / `question` / `skip`) 및 발행 적합성(`should_post`) 판단
   - 본문 핵심 내용 기반의 자연스러운 해요체 요약 + 안전한 해시태그/길이 조립
3. **Discord 승인 워크플로우 (`POST /interactions/discord`)**
   - 초안을 D1에 `pending`(또는 `skipped`) 상태로 저장하고 Discord 채널에 승인 버튼과 함께 전송
   - **✅ SNS 발행**: 승인 즉시 설정된 SNS(Twitter, Mastodon, Bluesky)에 발행 후 결과로 메시지 업데이트
   - **✏️ 수정 후 발행**: Discord 모달에서 문구를 직접 수정한 뒤 즉시 발행
   - **🔄 다시 생성**: Discord 모달에서 추가 프롬프트(선택)를 입력해 AI 초안을 원하는 방향으로 재생성
   - **❌ 건너뛰기**: SNS 발행을 건너뜀 (`↩️ 다시 검토하기`로 복구 가능)
4. **자동 발행 Cron (`0 */3 * * *`, 3시간마다 실행)**
   - 생성 후 **6시간 이상** 승인/거절이 이루어지지 않은 `pending` 초안을 자동 발행합니다.
   - AI가 스킵을 추천한 글(`skipped`)이나 관리자가 건너뛴 글(`rejected`)은 자동 발행하지 않습니다.
   - 자동 발행 직전 Discourse 공개 여부·삭제 여부·제외 카테고리 이동 여부를 재확인한 뒤 안전하게 발행하고, 기존 Discord 메시지도 결과로 갱신합니다.

## 배포 및 설정

### 1. Cloudflare Queue 생성 (최초 1회)

AI 추론(thinking 모드) 및 SNS 발행을 `waitUntil()` 30초 제한 없이 비동기로 안정 처리하기 위해 Queue를 사용합니다.

```bash
npx wrangler queues create ubuntu-kr-discourse-summarizer-jobs
```

### 2. D1 마이그레이션 적용

```bash
npx wrangler d1 migrations apply ubuntu-kr-discourse-summarizer --remote
```

### 3. Discord Bot & Interactions 설정 (승인 버튼 활성화)

1. [Discord Developer Portal](https://discord.com/developers/applications)에서 앱 생성 (또는 기존 앱 사용)
2. **Bot** 탭에서 Bot Token 발급 후 운영진 승인 채널에 봇 초대 (권한: `View Channels`, `Send Messages`, `Embed Links`)
3. **General Information** 탭에서:
   - `Public Key` 복사
   - `Interactions Endpoint URL`에 `https://<your-worker-domain>/interactions/discord` 입력 후 저장 (Worker가 먼저 배포되어 있고 `DISCORD_PUBLIC_KEY` 시크릿이 등록되어 있어야 검증 통과)
4. Cloudflare Worker 시크릿 등록:

```bash
npx wrangler secret put DISCORD_BOT_TOKEN
npx wrangler secret put DISCORD_CHANNEL_ID
npx wrangler secret put DISCORD_PUBLIC_KEY
# 선택 사항 (Interaction 응답 시 payload의 application_id를 자동 사용)
# npx wrangler secret put DISCORD_APPLICATION_ID
```

> `DISCORD_BOT_TOKEN` / `DISCORD_CHANNEL_ID`가 아직 설정되지 않은 경우 기존 `DISCORD_WEBHOOK_URL`로 미리보기만 전송되며, SNS 자동 발행은 차단됩니다.

### 4. X (Twitter) OAuth 2.0 설정

2026년 12월 1일 이후 생성된 X 앱은 OAuth 2.0을 사용해야 합니다.

1. X Developer Portal → 앱 → **OAuth 2.0 키 → 사용자 인증 설정**:
   - 앱 권한: `읽기 및 쓰기 (Read and write)`
   - 앱 유형: `웹 앱, 자동화 앱 또는 봇`
   - 콜백 URI: `https://<your-worker-domain>/oauth/x/callback`
   - 웹사이트 URL: `https://discourse.ubuntu-kr.org`
2. 시크릿 등록 및 배포:
   ```bash
   npx wrangler secret put TWITTER_CLIENT_ID
   npx wrangler secret put TWITTER_CLIENT_SECRET
   npm run deploy
   ```
3. 브라우저에서 공식 X 계정으로 로그인한 상태로 아래 주소에 접속해 1회 승인:
   ```
   https://<your-worker-domain>/oauth/x/start?secret=<DISCOURSE_WEBHOOK_SECRET>
   ```
   이후 Refresh Token이 D1(`oauth_tokens`)에 저장되어 자동으로 갱신됩니다.

### 5. 배포

```bash
npm run deploy
```

## 엔드포인트

- `POST /webhook/discourse/viral` — Discourse `topic_created` 웹훅 수신
- `POST /interactions/discord` — Discord 버튼/모달 인터랙션 처리 (Ed25519 서명 검증)
- `GET /api/posts/viral` — D1에 저장된 게시글 처리 이력 조회
- `GET /` — 헬스 체크
