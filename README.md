# AI 비서실 — 웹 대시보드 (ai-office-web)

대표님이 Google로 로그인해 **지시**를 넣으면, 릴레이 서버(FastAPI, 별도 저장소·별도 호스트)가
메타 뮤즈와 피클에게 번갈아 물어 **자동 회의**(4·6·8턴) 답을 만들어 줍니다. 이 저장소는 그 화면입니다.

- 프레임워크 없음, 빌드 없음 — `index.html`을 열면 그대로 동작합니다.
- 외부 CDN은 Google 로그인 스크립트(`https://accounts.google.com/gsi/client`) 하나뿐입니다.
- **프런트엔드에 비밀값은 없습니다.** 들어가는 값은 `config.js`의 두 개뿐입니다.

## 파일

| 파일 | 설명 |
| --- | --- |
| `index.html` | 화면 뼈대 — 로그인 게이트, 탭 2개, 입력창 |
| `styles.css` | 색·간격 변수(라이트/다크), 말풍선 3색, 390px 모바일 |
| `app.js` | 로그인·발송·25초 폴링·28초 피드 동기화·말풍선 렌더링 |
| `config.js` | **대표님이 채우는 값 2개** (릴레이 주소, Google 클라이언트 ID) |
| `README.md` | 이 문서 |

## 화면 구성

**로그인 게이트** — Google Identity Services 버튼. 로그인에 성공하면 릴레이가 준 24시간 세션 토큰을
`sessionStorage`에만 저장합니다(`localStorage` 사용 안 함, 탭을 닫으면 사라짐). 어느 요청이든 401이 오면
토큰을 지우고 로그인 화면으로 돌아갑니다.

**탭 ① 비서실 지시**
- 대상 선택(기본 **뮤즈**, **피클** 선택 가능)
- 질문 한 개 입력 + 방식 선택: **1회 질문** / **자동 회의**
- 자동 회의를 고르면 **4턴 / 6턴 / 8턴** 알약이 보이고(기본 4턴), 고른 값이 `meeting_turns`로 전송됩니다.
  선택값(방식·턴 수·대상)은 `sessionStorage`에 저장되어 새로 고침해도 유지됩니다.
- 보내면 **25초마다** `replies`를 폴링해 답을 화면에 붙이고, **받는 즉시 `ack`**를 보냅니다.
- 입력창 placeholder는 손을 대면(포커스) 사라지고, 메시지마다 `회의 n/N` 배지와
  "다음 답변은 기다려요" 상태 알림이 붙습니다.

**탭 ② 에이전트 채팅방**
- **28초마다** `feed`를 동기화해 발송된 대화 전체를 보여 줍니다.
- 머리말에 "정리·되돌리기는 회의에서만 할 수 있어요" 안내가 있습니다.

**말풍선 3색**

| 누가 | 위치 | 색 |
| --- | --- | --- |
| 대표님 | 오른쪽 | 노랑 `#FEE500` |
| 피클 | 왼쪽 | 민트 |
| 뮤즈 | 왼쪽 | 연보라 |

각 말풍선에 아바타·이름표(대표님/피클/뮤즈)·발송 시각이 붙고, 회의 첫 턴 머리말에는 `(자동 회의 n/max)`가
붙습니다. 2번째 턴 이후의 중계문은 노란 **발송 대기** 한 줄(`⏳ 회의 2/4 · 피클 AI에게 전달 중`)로 접혀
있고, 눌러서 펼치면 중계문 원문을 볼 수 있습니다.

## 대표님이 채워야 할 값 2개 (`config.js`)

```js
window.AI_OFFICE_CONFIG = {
  RELAY_URL: "",          // 예: https://ai-office-relay.onrender.com
  GOOGLE_CLIENT_ID: ""    // 예: 1234567890-abc.apps.googleusercontent.com
};
```

- 값은 **대표님이** 채웁니다. 비어 있으면 화면 위쪽에 "config.js에 값 두 개를 넣어 주세요" 안내가 뜹니다.
- **API 키·시크릿·공용 키 같은 비밀값은 절대 넣지 마세요.** 이 파일은 GitHub Pages로 공개됩니다.
  클라이언트 ID는 공개되어도 되는 값입니다.

## GitHub Pages 배포

1. GitHub에 **Public** 저장소 `ai-office-web`을 만듭니다.
2. 이 폴더의 파일 5개를 `main` 브랜치 루트(`/`)에 push합니다.
3. 저장소 **Settings → Pages → Build and deployment**
   - Source: **Deploy from a branch**
   - Branch: **main**, 폴더: **/(root)** → **Save**
4. 1~2분 뒤 `https://<계정>.github.io/ai-office-web/` 이 열립니다.
5. `config.js`의 두 값을 채우고 다시 push합니다(또는 GitHub 웹 편집기에서 수정).

## Google Cloud 설정

- OAuth 클라이언트 ID(웹 애플리케이션) 하나를 만듭니다.
- **승인된 JavaScript 원본**에 Pages 주소를 넣습니다.
  - `https://<계정>.github.io`
  - `https://<계정>.github.io/ai-office-web`
  - (로컬 시험용) `http://localhost:8080`
- OAuth 동의 화면이 "테스트" 상태라면 **테스트 사용자**에 대표님 Google 계정을 넣습니다.
- 릴레이 서버의 `ALLOWED_ORIGINS`(CORS)에도 같은 Pages 주소를 등록해야 호출이 통과합니다.

## 릴레이 API (이 화면이 소비하는 계약)

| 요청 | 본문 | 응답 |
| --- | --- | --- |
| `POST {RELAY}/api/auth/google` | `{credential}` | `{token, email}` |
| `POST {RELAY}/api/muse-chat/send` | `{message, topic, meeting_turns}` | `{id}` |
| `GET {RELAY}/api/muse-chat/replies?since=<ISO>` | — | 완료된 답변 목록 |
| `POST {RELAY}/api/muse-chat/ack` | `{ids:[...]}` | — |
| `GET {RELAY}/api/agent-chat/feed?since=<ISO>` | — | 피드 레코드 목록 |

- 이후 요청은 `Authorization: Bearer <token>`.
- 피드 레코드: `id, message, source(web|agent-room|pickle), status(pending|done), reply, created_at, replied_at, asked, meeting_id, topic, turn_index, max_turns, turns_left`
- `topic`은 메시지 앞부분 120자로 채워 보냅니다.
- 대상이 피클일 때 본문에 `target: "pickle"`을 함께 보냅니다(계약에 없는 힌트 필드).
  릴레이가 이 필드를 무시하면 기본값인 뮤즈가 답합니다.

## 확인 방법

```bash
python3 -m http.server 8080
# 브라우저에서 http://localhost:8080
```
값이 비어 있으면 안내 배너와 로그인 화면의 체크리스트(✓/✗)로 무엇이 빠졌는지 보여 줍니다.

## 품질 확인에 쓴 기준

- `app.js` 문법 검사, HTML 태그 균형 검사(미닫힘 0)
- `localStorage` 미사용(`grep -c localStorage app.js` → 0)
- 색·폰트는 CSS 변수 한곳(`:root` + 다크 모드 블록)에 모음, `#FEE500`은 대표님 말풍선에 사용
- 390px 폭까지 레이아웃 확인, 다크 모드에서 읽기 좋은 대비
