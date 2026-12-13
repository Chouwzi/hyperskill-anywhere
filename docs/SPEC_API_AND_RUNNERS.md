# Hyperskill Academy API, Auth, Submissions & Local Test Runners Specification

> **Source of Truth**: Reverse-engineered directly from JetBrains IntelliJ IDEA plugin **`HyperskillAcademy-2026.23-2026.2`** (`hs-core.jar`, `hs-edu-format.jar`, and language modules `hs-jvm-core.jar`, `hs-Java.jar`, `hs-Kotlin.jar`, `hs-Python.jar`, `hs-JavaScript.jar`, `hs-Go.jar`, `hs-Rust.jar`, `hs-Shell.jar`, `hs-Cpp.jar`, `hs-CSharp.jar`, `hs-Php.jar`, `hs-Scala.jar`).
>
> **Scope**: Implementation-ready specification for `hyperskill-anywhere` (headless CLI / Termux / Neovim client) covering OAuth2 PKCE authentication, the full Hyperskill REST & Centrifugo v2 WebSocket API, submission & grading contracts for all task types, local test runner execution & output parsing across languages, and local build/publish environment readiness.
>
> **Security Note**: This document contains only public protocol specifications and public plugin constants extracted from the distributed JetBrains Marketplace JARs. It contains zero personal credentials, tokens, or PII.

---

## 1. Plugin Provenance & HTTP/JSON Conventions

### 1.1 Inspected Plugin Artifacts

| Artifact | Package Root | Responsibility |
|---|---|---|
| `hs-core.jar` | `org.hyperskill.academy.learning.*` | OAuth2 PKCE, Retrofit REST client, WebSocket Centrifugo v2 grading, `CheckAction`, submissions, `TestsOutputParser`, `GradleScriptMigration`, quiz engine |
| `hs-edu-format.jar` | `org.hyperskill.academy.learning.courseFormat.*` | Course/Lesson/Task/Attempt/CheckResult models, `TaskFile`, YAML/JSON format version (`21`) |
| `hs-jvm-core.jar` | `org.hyperskill.academy.jvm.gradle.*` | Gradle wrapper execution, `NewGradleEduTaskChecker`, `GradleTestResultCollector`, `GradleStderrAnalyzer`, `RunGradleUtilsKt` |
| `hs-Java.jar` / `hs-Kotlin.jar` / `hs-Scala.jar` | `org.hyperskill.academy.{java,kotlin,scala}.*` | JVM language configurators, `MainFileProvider`, Gradle templates (`hyperskill-settings.gradle.ft`, `hyperskill-*-build.gradle.ft`) |
| `hs-Python.jar` | `org.hyperskill.academy.python.learning.*` | Legacy `tests.py` (`hs-test-python`) runner & `unittest` runner, `PyStderrAnalyzer` |
| `hs-JavaScript.jar` | `org.hyperskill.academy.javascript.learning.*` | Jest runner (`package.json`), `JsTestResultCollector`, `JsCodeExecutor` |
| `hs-Go.jar` | `org.hyperskill.academy.go.*` | `go test` runner (`GoEduTaskChecker`) |
| `hs-Rust.jar` | `org.hyperskill.academy.rust.*` | `cargo test` runner (`RsEduTaskChecker`, `RsTestResultCollector`, `RsStderrAnalyzer`) |
| `hs-Shell.jar` | `org.hyperskill.academy.shell.*` | Shell configurator (remote/output/code tasks only; no local `EduTask` runner) |
| `hs-Cpp.jar` / `hs-CSharp.jar` / `hs-Php.jar` | `org.hyperskill.academy.{cpp,csharp,php}.*` | CMake (Catch2/GoogleTest), Rider/NUnit (`dotnet test`), PHPUnit runners |

### 1.2 Global HTTP & Serialization Defaults

Extracted from `ConnectorUtils.createMapper()`, `RetrofitExtKt`, `RetrofitHelperImpl`, and `HyperskillConnector`:

- **Base URL**: `https://hyperskill.org/` (`HyperskillNamesKt.HYPERSKILL_DEFAULT_URL = "https://hyperskill.org"`, host `hyperskill.org`).
- **JSON Naming & Deserialization**:
  - `PropertyNamingStrategies.SNAKE_CASE`
  - `DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES = false`
  - Explicit `@JsonProperty` annotations govern wire field names (`AUTO_DETECT_*` disabled).
  - Polymorphic deserializers registered on `HyperskillConnector.objectMapper`:
    - `PyCharmStepOptions` -> `JacksonStepOptionsDeserializer` (migrates `format_version` up to `21`)
    - `Reply` -> `HyperskillReplyDeserializer`
- **Default HTTP Headers**:
  - `Authorization: Bearer <access_token>` (on authenticated requests; omit for anonymous `GET /api/steps?ids=...`)
  - `User-Agent: Hyperskill Academy/version(<pluginVersion>)/<os.name>/<productCode>` (CLI should send a clean equivalent, e.g., `Hyperskill Academy/version(2026.23-2026.2)/<os>/CLI` or custom agent if accepted)
  - `Content-Type: application/json; charset=utf-8` for JSON bodies; `application/x-www-form-urlencoded` for `/oauth2/token/`.
- **Query Param Interceptor (`HyperskillConnector.requestInterceptor`)**:
  - The IDE plugin appends `?ide_rpc_port=<port>` to **every** Hyperskill API request (`BuiltInServerManager.getPort()`, default `63342`).
  - For CLI clients without an always-on RPC server, either pass the active callback port during auth or omit/pass `63342` if server-side telemetry expects it (Hyperskill backend treats it as optional/advisory for "Open in IDE" links).
- **Timeouts & Concurrency** (`RetrofitExtKt` / `RetrofitHelperImpl`):
  - Connect timeout: `60s`, Read timeout: `60s`
  - Max concurrent requests: `10` (`Dispatcher.maxRequests = 10`)

---

## 2. OAuth2 PKCE & Authentication Protocol

Extracted from `hs-core.jar!/hyperskill/oauth.properties`, `HyperskillConnector.java`, `EduOAuthCodeFlowConnector.java`, `EduLoginConnector.java`, `EduOAuthEndpoints.java`, `OAuthUtils.java`, `TokenInfo.java`, `ExpiresDeserializer.java`, and `HyperskillRestService.java`.

### 2.1 Public OAuth2 Constants

| Constant | Verified Value | Source |
|---|---|---|
| Authorization Endpoint | `https://hyperskill.org/oauth2/authorize/` | `HyperskillConnector.getAuthorizationUrlBuilder()` |
| Token / Refresh Endpoint | `https://hyperskill.org/oauth2/token/` | `EduOAuthCodeFlowConnector.baseOAuthTokenUrl = "oauth2/token/"` |
| `client_id` | `GKpYyTCgF2KRywYibxdPZ8wLSfVMAeJU38F1uG1Z` | `hs-core.jar!/hyperskill/oauth.properties` (`hyperskillClientId`) |
| `client_secret` | **None** (public client using PKCE `S256`) | `EduOAuthCodeFlowConnector.retrieveLoginToken()` |
| `scope` | `read write` | `HyperskillConnector.getAuthorizationUrlBuilder()` |
| Redirect Host | **`127.0.0.1`** (explicitly overrides base class `"localhost"`) | `HyperskillConnector.redirectHost = "127.0.0.1"` |
| Redirect Path | `/api/hyperskill/oauth` | `EduNames.JBA = "Hyperskill"` -> lowercase service name `"hyperskill"` |
| Valid Redirect Ports | **`63342` through `63362` inclusive** (`63342..63362`) | `OAuthUtils.isBuiltinPortValid()` (`63342 + 20`) |
| Full `redirect_uri` | `http://127.0.0.1:<port>/api/hyperskill/oauth` (default port `63342`) | `EduOAuthCodeFlowConnector.getRedirectUri()` |

> **CRITICAL IMPLEMENTATION DETAIL**: Hyperskill's OAuth server strictly matches the registered redirect URI pattern `http://127.0.0.1:<port>/api/hyperskill/oauth` with `<port>` in `63342..63362`. Do **NOT** use `localhost` or arbitrary ephemeral ports (e.g. `8080`, `3000`, `0`), as Hyperskill will reject the authorization request with `invalid_redirect_uri`.

### 2.2 Authorization Request (PKCE S256)

1. Generate two cryptographically random 32-byte values (`crypto.randomBytes(32)`):
   - `state = base64urlNoPad(randomBytes(32))`
   - `code_verifier = base64urlNoPad(randomBytes(32))`
2. Compute the S256 challenge over US-ASCII bytes of `code_verifier`:
   - `code_challenge = base64urlNoPad(SHA256(ascii(code_verifier)))`
3. Construct `GET https://hyperskill.org/oauth2/authorize/` with query parameters:

```text
client_id=GKpYyTCgF2KRywYibxdPZ8wLSfVMAeJU38F1uG1Z
grant_type=code
redirect_uri=http://127.0.0.1:63342/api/hyperskill/oauth
response_type=code
scope=read write
utm_source=ide
utm_medium=ide
utm_campaign=ide
utm_content=login
state=<state>
code_challenge=<code_challenge>
code_challenge_method=S256
```

*(Note: `grant_type=code` is included in the authorize URL query string by `HyperskillConnector.getAuthorizationUrlBuilder()` alongside `response_type=code`.)*

### 2.3 Local Callback Handling & Security Checks

Extracted from `HyperskillRestService` & `EduOAuthCodeFlowConnector.isValidOAuthRequest()`:

- Success callback regex: `^.*/api/hyperskill/oauth\?code=[\w+,.-]*&state=[\w+,.-]*` (order of query params may vary; parse via standard URL query parser).
- Error callback query: `?error=<error_code>` (e.g. `access_denied`).
- **Validation**:
  1. Reject if HTTP `Origin` header is present and non-empty (prevents cross-origin CSRF probing of loopback).
  2. Reject if query `state` does not strictly equal the generated `state` (constant-time compare recommended).
- **Browser Response**: On valid callback, respond with `302 Found` (`Location: https://hyperskill.org/courses/`) or a minimal HTML "Login succeeded — you can close this tab" page.

#### Built-in IDE RPC Endpoints (Reference Only)

For completeness, the IDE plugin also registers these routes on `127.0.0.1:<port>` (allowing `Origin: https://hyperskill.org`):
- `GET /api/hyperskill/info` — returns JSON IDE/plugin version metadata so Hyperskill web UI shows "Solve in IDE".
- `GET /api/hyperskill?stage_id=<id>&project_id=<id>[&user_id=<id>]` — opens a project stage in the IDE.
- `GET /api/hyperskill?step_id=<id>[&language=<lang>&user_id=<id>]` — opens a standalone topic problem in the IDE.

A CLI does not need a persistent daemon for these unless an optional `hs listen` helper is desired.

### 2.4 Token Exchange & Guest Validation

Immediately after receiving `code`:

```http
POST https://hyperskill.org/oauth2/token/ HTTP/1.1
Content-Type: application/x-www-form-urlencoded

client_id=GKpYyTCgF2KRywYibxdPZ8wLSfVMAeJU38F1uG1Z&redirect_uri=http%3A%2F%2F127.0.0.1%3A63342%2Fapi%2Fhyperskill%2Foauth&code=<AUTH_CODE>&grant_type=authorization_code&code_verifier=<CODE_VERIFIER>
```

**Response (`200 OK`, `application/json`)**:
```json
{
  "access_token": "<opaque_or_jwt_token>",
  "refresh_token": "<refresh_token>",
  "expires_in": 36000
}
```

**Post-Exchange Profile Verification** (`HyperskillConnector.login()`):
1. Convert relative `expires_in` (seconds) to absolute Unix epoch seconds: `expires_at = Math.floor(Date.now() / 1000) + expires_in` (`ExpiresDeserializer`).
2. Call `GET https://hyperskill.org/api/profiles/current` with `Authorization: Bearer <access_token>`.
3. Extract `profiles[0]`. **If `is_guest === true`, REJECT the login** and discard tokens (Hyperskill returns a guest profile if the browser wasn't signed into a real account).
4. Persist `access_token`, `refresh_token`, `expires_at`, and user profile metadata (`id`, `fullname`, `project`).

### 2.5 Token Refresh & Revocation Handling

Extracted from `TokenInfo.isUpToDate()`, `EduOAuthCodeFlowConnector.getFreshAccessToken()`, `getNewTokens()`, and `StepikBasedConnector.withTokenRefreshIfFailed()`:

- **Proactive Refresh Threshold**: Token is considered expired when `nowEpochSec >= expires_at - 600` (10-minute safety buffer). Synchronize refresh calls with a mutex/single-flight promise so concurrent requests do not race refresh tokens.
- **Refresh Request**:
  ```http
  POST https://hyperskill.org/oauth2/token/ HTTP/1.1
  Content-Type: application/x-www-form-urlencoded

  grant_type=refresh_token&client_id=GKpYyTCgF2KRywYibxdPZ8wLSfVMAeJU38F1uG1Z&refresh_token=<REFRESH_TOKEN>
  ```
- **Revoked / Broken Token Detection**:
  - If refresh returns HTTP `400`, `401`, or `403` AND body equals `{"error": "invalid_grant"}` (or parses to `{ error: "invalid_grant" }`), **clear stored credentials** and prompt user to re-authenticate.
- **Reactive 401 Retry**:
  - If any API call returns HTTP `401` (`Access denied`), perform a single token refresh and retry the failed request once. If it still fails, report session expiration.

### 2.6 Termux & Headless CLI Authentication Design

Because `hyperskill-anywhere` targets Termux (Android), SSH sessions, WSL, Linux, macOS, and Windows terminals, implement a **3-tier auth strategy**:

1. **Tier 1 — Loopback Callback Server (Default, Desktop + Termux)**:
   - Attempt to bind an HTTP server on `127.0.0.1` probing ports `63342..63362` in order, selecting the first free port.
   - Build the PKCE authorize URL with that exact port in `redirect_uri`.
   - Print the URL clearly to stderr/stdout AND attempt to launch the browser:
     - Termux (`process.env.TERMUX_VERSION` or `termux-open-url` on `PATH`): `termux-open-url "<url>"`
     - Linux: `xdg-open "<url>"`
     - macOS: `open "<url>"`
     - Windows: `cmd /c start "" "<url>"`
   - Wait for `/api/hyperskill/oauth?code=...&state=...` (timeout e.g. 5 min).
2. **Tier 2 — Manual Redirect URL / Code Paste Fallback (`--manual` or concurrent stdin prompt)**:
   - Essential for SSH, headless containers, or Android devices where Android's OOM killer freezes Termux in the background while the user logs into Chrome!
   - **Why it works cleanly with PKCE**: Use `redirect_uri=http://127.0.0.1:63342/api/hyperskill/oauth`. Even if no local server is listening (or Termux was suspended), after clicking "Authorize" on Hyperskill, Chrome redirects to `http://127.0.0.1:63342/api/hyperskill/oauth?code=XXXX&state=YYYY` and shows "This site can't be reached" — **with the full `code` and `state` intact in the browser address bar**.
   - The CLI accepts pasting either the **entire redirect URL** (auto-extracts and verifies `state` + `code`) or the raw `code`, and completes the `POST /oauth2/token/` PKCE exchange using the in-memory (or short-lived `0600` pending-auth file) `code_verifier`.
   - **Termux Pro-Tip**: Also run `termux-wake-lock` (if installed) during Tier 1 login and save `{ state, code_verifier, redirect_uri, created_at }` to a temporary `0600` file so even if Termux is killed, `hs auth complete "<pasted-url>"` can finish the PKCE exchange without restarting!
3. **Tier 3 — Non-Interactive Token Import (CI / Automation)**:
   - Support `hs auth import` (reading JSON `{ access_token, refresh_token, expires_at }` from stdin) or environment variables (`HYPERSKILL_ACCESS_TOKEN`, `HYPERSKILL_REFRESH_TOKEN`) for headless environments.
   - Store credentials at `$XDG_CONFIG_HOME/hyperskill-anywhere/credentials.json` (or `~/.config/hyperskill-anywhere/credentials.json`, `%APPDATA%\hyperskill-anywhere\credentials.json` on Windows) with file permissions `0600` (`chmod 0o600` on POSIX). Never log tokens or include them in crash reports.

---

## 3. Complete Hyperskill REST API Contract

Extracted verbatim from `HyperskillEndpoints.java`, `HyperskillConnector.java`, `HyperskillAPIKt.java`, `StepikAPIKt.java`, and `HyperskillTaskBuilder.java`.

### 3.1 Complete Endpoint Reference (All 20 `HyperskillEndpoints`)

All relative paths resolve against `https://hyperskill.org/`. Paginated list endpoints start at `page=1`, default `page_size=100`, and loop while `response.meta.has_next === true`.

| # | Method | Path | Query / Body | Response Wrapper | Purpose |
|---|---|---|---|---|---|
| 1 | `GET` | `/api/profiles/current` | — | `{ profiles: HyperskillUserInfo[] }` | Authenticated user profile & currently selected `project` ID |
| 2 | `GET` | `/api/projects/{id}` | — | `{ projects: HyperskillProject[] }` | Project metadata (`title`, `description`, `language`, `environment`, `use_ide`, `ide_files`, `is_template_based`) |
| 3 | `GET` | `/api/stages` | `project`, `page`, `page_size=100` | `{ meta, stages: HyperskillStage[] }` | Ordered project stages (`id`, `title`, `step`, `is_completed`) |
| 4 | `GET` | `/api/topics` | `stage`, `page`, `page_size=100` | `{ meta, topics: HyperskillTopic[] }` | Topics required for a stage (`id`, `title`, `theory`); plugin filters `theory != null` |
| 5 | `GET` | `/api/steps` | `ids=<csv>` (URL-encoded comma list), `page`, `page_size=100` | `{ meta, steps: HyperskillStepSource[] }` | Fetch steps by comma-separated IDs (paginated) |
| 6 | `GET` | `/api/steps` | `ids=<csv>` | `{ meta, steps: HyperskillStepSource[] }` | Fetch single/small batch of steps (also usable anonymously) |
| 7 | `GET` | `/api/steps` | `topic=<topicId>`, `page`, `page_size=100` | `{ meta, steps: HyperskillStepSource[] }` | Fetch all steps (theory + practice problems) in a topic |
| 8 | `POST` | `/api/steps/{id}/complete` | empty body | raw response (`2xx`) | Mark a `TheoryTask` (`block.name == "text"`) as completed |
| 9 | `GET` | `/api/learning-activities/next` | — | `{ "learning-activities": HyperskillLearningActivity[] }` | Next recommended learning activity (`type: 10` topic, `type: 20` stage) |
| 10 | `GET` | `/api/projects/{id}/additional-files/additional_files.json` | — | `CourseAdditionalInfo` | Project root build/config files (`build.gradle`, `settings.gradle`, `util/`, `requirements.txt`, `package.json`, etc.) |
| 11 | `GET` | `/api/users/{id}` | — | `{ users: User[] }` | Public user display name (`id`, `fullname`) |
| 12 | `GET` | `/api/attempts` | `step`, `user`, `page`, `page_size=100` | `{ meta, attempts: Attempt[] }` | Fetch user attempts for a step (used to find active attempt / quiz dataset) |
| 13 | `POST` | `/api/attempts` | `{ "step": <stepId> }` | `{ attempts: Attempt[] }` | Create a new attempt for a step before posting a submission |
| 14 | `GET` | `/api/attempts/{dataset_id}/dataset` | — (`dataset_id = attempt.id`) | `text/plain` raw body | Download dataset input for `dataset` quiz tasks (saved as `dataset.txt`) |
| 15 | `GET` | `/api/submissions` | `user`, `step=<csv>`, `page`, `page_size=100` | `{ meta, submissions: StepikBasedSubmission[] }` | Fetch submission history for one or more steps |
| 16 | `GET` | `/api/submissions/{id}` | — | `{ submissions: StepikBasedSubmission[] }` | Poll evaluation status/result of a single submission |
| 17 | `POST` | `/api/submissions` | `StepikBasedSubmission` JSON | `{ submissions: StepikBasedSubmission[] }` | Submit solution for `edu`, `remote_edu`, `code`, or `quiz` task |
| 18 | `POST` | `/api/ws` | empty body | `{ token: string, url: string }` | Obtain Centrifugo v2 WebSocket auth token for real-time submission grading |
| 19 | `POST` | `/api/frontend-events` | `HyperskillFrontendEvent[]` | `{}` | Optional IDE telemetry (`action`, `route`, `client_time`, `context`) |
| 20 | `POST` | `/api/time-spent-events` | `HyperskillTimeSpentEvent[]` | `{}` | Optional time-spent telemetry (`step`, `duration` in seconds) |

### 3.2 Core DTO Schemas (TypeScript Contracts)

```ts
export interface PageMeta {
  page: number;
  has_next: boolean;
  has_previous: boolean;
}

export interface HyperskillUserInfo {
  id: number;
  email: string;
  fullname: string;
  is_guest: boolean;
  project: number | null; // Currently selected Hyperskill project ID
}

export interface HyperskillProject {
  id: number;
  title: string;
  description: string;
  ide_files: string;            // URL / pointer to additional files (endpoint #10 is used)
  use_ide: boolean;
  language: string;             // e.g. "java", "python", "kotlin", "javascript", "go", "cpp", "shell", "unity"
  environment: string | null;   // e.g. "", "unittest", "Android", "GoogleTest", "Catch"
  is_template_based: boolean;
}

export interface HyperskillStage {
  id: number;
  title: string;
  step: number;                 // Step ID corresponding to this project stage
  is_completed: boolean;
}

export interface HyperskillTopic {
  id: number;
  title: string;
  theory: number | null;        // Step ID of the theory lesson (plugin filters theory !== null)
}

export interface HyperskillLearningActivity {
  type: 10 | 20 | number;       // 10 = LEARN_TOPIC, 20 = IMPLEMENT_STAGE
  target_id: number;            // stageId (if 20) or stepId/topic target
  topic_id: number | null;
}

export interface CourseAdditionalInfo {
  additional_files: RawEduFile[];
  solutions_hidden?: boolean;
}

export interface RawEduFile {
  name: string;                 // Relative POSIX path (e.g. "build.gradle", "util/src/...")
  is_visible: boolean;
  text: string;                 // UTF-8 text or Base64 for binary files
}

export interface HyperskillStepSource {
  id: number;
  position: number;
  lesson: number;
  progress: string | null;
  cost: number;
  updated_at: string;           // ISO-8601 timestamp
  title: string;
  check_profile: string | null; // Non-empty for RemoteEduTask
  is_next: boolean;
  is_completed: boolean;
  is_recommended: boolean;
  is_remote_tested: boolean;
  framework: string | null;
  topic: number | null;
  topic_theory: number | null;
  block: StepBlock;
}

export interface StepBlock {
  name: string;                 // "pycharm" | "text" | "code" | <quiz type>
  text: string;                 // HTML description / prompt
  video: unknown | null;
  feedback_correct: string | null;
  feedback_wrong: string | null;
  options: PyCharmStepOptions | Record<string, unknown>;
}

export interface PyCharmStepOptions {
  task_type?: "edu" | "output" | "ide" | "theory" | string;
  lesson_type?: "framework" | string;
  title?: string;
  description_text?: string;
  description_format?: "HTML" | "MD" | string;
  files?: RawEduFile[];         // Starter + test files for this stage/task
  hyperskill?: {
    files?: RawEduFile[];       // Alternative/overlay files container
  };
  samples?: [string, string][]; // [stdin, expectedStdout] for CodeTask
  execution_memory_limit?: number;
  execution_time_limit?: number;
  limits?: Record<string, { time: number; memory: number }>;
  code_templates?: Record<string, string>; // e.g. { "java17": "class Main {...}", "python3": "..." }
  code_templates_header_lines_count?: Record<string, number>;
  code_templates_footer_lines_count?: Record<string, number>;
  format_version?: number;      // Migrated up to 21
  custom_name?: string;
  solution_hidden?: boolean;
}

export interface Attempt {
  id: number;
  time: string;                 // ISO-8601 timestamp
  time_left: number | null;     // Seconds remaining, or null if unlimited
  step: number;
  dataset: Record<string, unknown> | string | null; // Quiz options/choices/rows/prompts
  status: "active" | "outdated" | string;
  user: number;
}
```

**Attempt Active/Running Semantics** (`Attempt.isActive` / `Attempt.isRunning`):
- `isActive`: `attempt.status === "active"`
- `isRunning`: `attempt.time_left === null || (Date.parse(attempt.time) + attempt.time_left * 1000) > Date.now()`

### 3.3 Project & Stage Bootstrap Sequence

To clone/open a Hyperskill project `projectId` from scratch (matching `HyperskillConnector` + `HyperskillCourseBuilder`):

1. `GET /api/projects/{projectId}` -> validate `project.use_ide` and inspect `language` & `environment`.
2. `GET /api/stages?project={projectId}&page=1&page_size=100` (paginate) -> ordered list of stages `[stage_1, ..., stage_N]`.
3. `GET /api/steps?ids={stage_1.step},{stage_2.step},...&page=1&page_size=100` -> fetch full `HyperskillStepSource` for every stage (contains `block.text` HTML description, `block.options.files` starter & test files, `is_remote_tested`, `check_profile`).
4. `GET /api/projects/{projectId}/additional-files/additional_files.json` -> fetch project-root files (`build.gradle`, `settings.gradle`, `gradlew`, `gradle/wrapper/*`, `util/*`, `package.json`, `requirements.txt`, etc.).
   - **CRITICAL**: Apply `GradleScriptMigration.migrateAdditionalFiles()` (Section 5.3.4) to `build.gradle` and `settings.gradle` before writing to disk!
5. *(Optional, for topic problems)*:
   - `GET /api/topics?stage={stageId}&page=1&page_size=100` (filter `theory != null`)
   - `GET /api/steps?topic={topicId}&page=1&page_size=100`
6. *(Optional, restore prior progress)*:
   - `GET /api/submissions?user={userId}&step={stepIdsCsv}&page=1&page_size=100` -> restore last solved/submitted files and mark completed stages.

### 3.4 Language & Task Type Mapping Tables

#### `HyperskillLanguages` (`HyperskillLanguages.java`)

| Enum | IntelliJ `languageId` | API `language` (`requestLanguage`) | Submission `languageName` | Default Version |
|---|---|---|---|---|
| `GO` | `go` | `go` | `go` | `null` |
| `JAVASCRIPT` | `JavaScript` | `javascript` | `javascript` | `null` |
| `JAVA` | `JAVA` | `java` | `java` | `11` |
| `KOTLIN` | `kotlin` | `kotlin` | `kotlin` | `null` |
| `PYTHON` | `Python` | `python` | `python` | `3.10` |
| `SCALA` | `Scala` | `scala` | `scala` | `null` |
| `SCALA3` | `Scala` | `scala3` | `scala3` | `null` |
| `SHELL` | `Shell Script` | `shell` | `shell` | `null` |
| `CPP` | `ObjectiveC` | `cpp` | `cpp` | `null` |
| `CSHARP` | `C#` | `unity` | `unity` | `null` |
| `PLAINTEXT` | `TEXT` | `TEXT` | `TEXT` | `null` |

**`CodeTask` Submission Language Selection**:
When `step.block.options.code_templates` is present, filter keys matching the course language prefix via regex `^([a-zA-Z+#]+)\s?([.|0-9]+)$` (e.g., `java17`, `java11`, `python3`, `python3.10`, `kotlin`) and pick the **highest version** key as `submissionLanguage`; fall back to `HyperskillLanguages.languageName` if none match.

#### Step `block.name` -> Task Type Dispatch (`HyperskillTaskBuilder`)

| `step.block.name` | Condition | Resulting Task Class | Grading Mode |
|---|---|---|---|
| `pycharm` | `is_remote_tested === true` | `RemoteEduTask` | Remote (`POST /api/submissions` + polling) |
| `pycharm` | `is_remote_tested === false`, `options.task_type === "edu"` (or default) | `EduTask` | **Local test runner**, then `POST /api/submissions` with local `score` (`"1"`/`"0"`) |
| `pycharm` | `is_remote_tested === false`, `options.task_type === "output"` | `OutputTask` | Local stdout vs `output.txt`, then `POST /api/submissions` |
| `pycharm` | `is_remote_tested === false`, `options.task_type === "ide"` | `IdeTask` | Local / no test, then `POST /api/submissions` |
| `pycharm` | `is_remote_tested === false`, `options.task_type === "theory"` | `TheoryTask` | `POST /api/steps/{id}/complete` |
| `text` | — | `TheoryTask` | `POST /api/steps/{id}/complete` |
| `code` | — | `CodeTask` | Remote via Centrifugo v2 WebSocket (fallback: HTTP + polling) |
| `choice`, `matching`, `sorting`, `parsons`, `table`, `number`, `string`, `math`, `fill-blanks`, `prompt`, `sql`, `dataset`, `html` | 13 supported quiz blocks | `QuizTask` | Remote (`POST /api/submissions` + polling) |
| *(anything else)* | — | `UnsupportedTask` | Check existing web submissions via `GET /api/submissions` |

---

## 4. Submissions, Grading & Real-Time Evaluation

Extracted verbatim from `CheckAction.java`, `HyperskillCheckListener.java`, `HyperskillCheckConnector.java`, `HyperskillSubmitConnector.java`, `HyperskillSubmissionFactory.java`, `StepikBasedSubmission.java`, `Reply.java`, `EduTaskReply.java`, `CodeTaskReply.java`, `QuizReply.java`, `SubmissionUtils.java`, `WebSocketConnectionState*.java`, `QuizAnswersKt.java`, and `quiz/hyperskill_quiz.js`.

### 4.1 End-to-End Check & Submit Lifecycle (`CheckAction`)

When the user triggers `check` on a task:

1. **Save & Restore Canonical Test Files** (`CheckAction.StudyCheckTask.recreateTestFiles()`):
   - Save all modified buffers.
   - **Before running local tests**, restore canonical (unmodified) test files so tampered or missing tests cannot cause false passes:
     - For `FrameworkLesson` project stages: restore test files from the stage's cached original test files (from `storage_v3` / step definition).
     - For non-framework tasks: recreate all non-`learner_created` test files from task metadata.
2. **Local Check Phase**:
   - Run the language-specific `TaskChecker` (Section 5).
   - For remotely checked tasks (`CodeTask`, `RemoteEduTask`, `QuizTask`, `UnsupportedTask`), local checker returns `NO_LOCAL_CHECK`.
3. **Remote Check Phase**:
   - If local check returned `Failed`, skip remote checker and proceed to Step 4.
   - Otherwise, if a `RemoteTaskChecker` applies (`HyperskillRemoteTaskChecker`), invoke remote grading (`checkCodeTask`, `checkRemoteEduTask`, `checkQuizTask`, or `checkUnsupportedTask`).
4. **Persist Local State & Fire `CheckListener.afterCheck()`**:
   - Update `task.status` (`Solved` / `Failed` / `Unchecked`) and `task.feedback` (`message`, `time`, `expected`/`actual`), write `task-info.yaml`.
   - `HyperskillCheckListener.afterCheck()` runs:
     - If task is **NOT** remotely checked and **NOT** a `TheoryTask` (i.e., local `EduTask` / `OutputTask` / `IdeTask`), it calls `HyperskillCheckConnector.postEduTaskSolution(task, result)`!

### 4.2 Wire Format: `StepikBasedSubmission` & `Reply`

All `POST /api/submissions` requests share this envelope (`StepikBasedSubmission.java`):

```json
{
  "attempt": 123456789,
  "reply": { ... }
}
```

Response (`SubmissionsList`):
```json
{
  "meta": { "page": 1, "has_next": false, "has_previous": false },
  "submissions": [
    {
      "id": 987654321,
      "attempt": 123456789,
      "step": 22588,
      "status": "correct",
      "hint": "",
      "feedback": { "message": "Congratulations!" },
      "time": "2026-12-13T12:00:00Z",
      "reply": { ... }
    }
  ]
}
```

**Version Field Rule** (`Reply.java` vs `QuizReply.java`):
- `EduTaskReply` and `CodeTaskReply` inherit `Reply.version = 21` -> serialized as `"version": 21` inside `reply`.
- `QuizReply` is annotated with `@JsonIgnoreProperties({"version"})` -> **MUST OMIT `"version"`** from `reply`!

### 4.3 Local `EduTask` Submission (Hyperskill Project Stages)

> **Verified Architecture Answer**: Yes — for standard Hyperskill project stages (`is_remote_tested === false`), **grading happens locally** using `hs-test` / the language test runner. The client then posts the result (both passes and failures!) to Hyperskill with `score: "1"` or `score: "0"`, the collected `solution` files, and the local test `feedback.message`. The server validates and records the submission and can still reject it (`status: "rejected"`).

**Exact Sequence (`HyperskillCheckConnector.postEduTaskSolution`)**:

1. **Create Attempt**: `POST /api/attempts` with body `{"step": <task.id>}` -> extract `attempts[0].id`.
2. **Collect `SolutionFile[]`** (`SubmissionUtils.getSolutionFiles`):
   - Iterate every `taskFile` registered in `task.taskFiles` (including visible source files, learner-created source files, AND test files).
   - Skip if file does not exist on disk.
   - Skip if file size `> 5242880` bytes (**5 MiB** exact cap, `MAX_FILE_SIZE = 5242880`).
   - Skip binary files (IntelliJ's `FileDocumentManager.getDocument()` returns `null` for binary files).
   - Normalize line endings to LF (`\n`).
   - Compute visibility flag: `is_visible = !isTestFile(taskFile) && taskFile.isVisible`.
   - Fail locally if the collected list is empty (`"No files were collected to post solution"`).
3. **Format Feedback String**:
   - `feedbackText = result.details == null ? xmlUnescape(result.message) : xmlUnescape(result.message) + "\n" + result.details`
4. **Build `EduTaskReply` and `POST /api/submissions`**:
   ```json
   {
     "attempt": 123456789,
     "reply": {
       "score": "1",
       "solution": [
         {
           "name": "src/battleship/Main.java",
           "text": "package battleship;\n...",
           "is_visible": true
         },
         {
           "name": "test/Tests.java",
           "text": "import org.hyperskill.hstest...\n",
           "is_visible": false
         }
       ],
       "feedback": {
         "message": "Congratulations!"
       },
       "version": 21
     }
   }
   ```
   - **CRITICAL**: `"score"` is a **JSON string**: `"1"` when `CheckStatus.Solved`, `"0"` when `Failed`/`Unchecked`.
   - `"check_profile"` is annotated `@JsonInclude(NON_NULL)` and is **omitted** for local `EduTask` submissions.
5. **Server Acceptance / Rejection Check** (`HyperskillCheckConnector.rejectionMessage`):
   - Inspect returned `submission.status`:
     - Accepted if `status` is `null`, `"evaluation"`, or `"correct"`.
     - Otherwise, check `submission.hint` (non-blank) or `submission.feedback?.message` (non-blank). If present — or if local status was `Solved` — treat as **rejected**:
       - Revert local `task.status` from `Solved` back to `Unchecked`, write rejection reason into `task-info.yaml`, and report error to the user!
   - If accepted and `task.status === Solved`, mark the corresponding `HyperskillStage.isCompleted = true`.

### 4.4 `RemoteEduTask` Submission (`is_remote_tested === true`)

1. Validate `task.checkProfile` is non-empty.
2. `POST /api/attempts` with `{"step": <task.id>}`.
3. Collect `SolutionFile[]` identically to Section 4.3.
4. `POST /api/submissions`:
   ```json
   {
     "attempt": 123456789,
     "reply": {
       "score": "",
       "solution": [ ... ],
       "check_profile": "<task.checkProfile>",
       "feedback": null,
       "version": 21
     }
   }
   ```
   *(Note: `EduTaskReply.score` defaults to `""` with `@JsonInclude(ALWAYS)`, so `"score": ""` is serialized.)*
5. Poll `GET /api/submissions/{submission.id}` with exponential backoff (Section 4.6).

### 4.5 `CodeTask` Submission (Centrifugo v2 WebSocket + Polling Fallback)

#### Payload

```json
{
  "attempt": 123456789,
  "reply": {
    "code": "import java.util.Scanner;\n...",
    "language": "java17",
    "version": 21
  }
}
```

#### Real-Time Grading State Machine (`HyperskillCheckConnector.checkCodeTaskWithWebSockets`)

1. Call `POST /api/ws` -> returns `{ "token": "<wsToken>", "url": "..." }`.
2. Connect WebSocket to:
   ```text
   wss://hyperskill.org/ws/connection/websocket?cf_protocol_version=v2
   ```
   *(Timeout: `120` seconds = `CODE_TASK_CHECK_TIMEOUT`.)*
3. **State 1 (`InitialState`) — On WS Open**, send Centrifugo v2 connect frame:
   ```json
   { "id": 1, "connect": { "token": "<wsToken>" } }
   ```
4. **State 2 (`ConnectingState`) — On Connect Ack** (`msg.id === 1` without error), send subscribe frame for the authenticated user's channel:
   ```json
   { "id": 2, "method": 1, "subscribe": { "channel": "submission#<userId>-0" } }
   ```
5. **State 3 (`SubscribingState`) — On Subscribe Ack** (`msg.id === 2` without error):
   - Call `POST /api/attempts` (`{"step": stepId}`) and `POST /api/submissions` (`CodeTaskReply`) over HTTPS, capturing `submissionId`.
   - Transition to `WaitingForSubmissionResultState(submissionId)`.
6. **State 4 (`WaitingForSubmissionResultState`) — On Push Frame**:
   - Inspect incoming JSON for `msg.push?.pub?.data` (which deserializes as `SubmissionsList`).
   - Find submission with `id === submissionId`. If `status !== "evaluation"`, close WS and return `toCheckResult(submission)`.
7. **Fallback on Any WebSocket Error/Timeout**:
   - If WS failed **before** submitting (`NoSubmission`): submit via HTTP `POST /api/attempts` + `POST /api/submissions`, then poll.
   - If WS failed **after** submitting (`WithSubmission(submission)`): skip re-submitting and immediately poll `GET /api/submissions/{submission.id}`.

### 4.6 Exponential Backoff Polling Algorithm

Extracted from `HyperskillCheckConnector.periodicallyCheckSubmissionResult()`:

```ts
let delaySec = 1;
const TIMEOUT_SEC = 120; // CODE_TASK_CHECK_TIMEOUT = TimeUnit.MINUTES.toSeconds(2)
let current = initialSubmission;

while (delaySec < TIMEOUT_SEC && current.status === "evaluation") {
  await sleep(delaySec * 1000);
  delaySec *= 2; // sleeps: 1s, 2s, 4s, 8s, 16s, 32s, 64s (total 127s max wait)
  current = await api.getSubmission(current.id);
}

if (current.status === "evaluation") {
  return { status: "Unchecked", message: "Failed to get check result from Hyperskill" };
}
return toCheckResult(current);
```

### 4.7 All 13 `QuizTask` `reply` Payloads

Extracted from `quiz/hyperskill_quiz.js` and `QuizAnswersKt.java`. Remember: **`QuizReply` MUST NOT include `"version"`**.

For interactive quizzes (`choice`, `matching`, `sorting`, `parsons`, `table`, `fill-blanks`, `dataset`), first fetch or create an active `Attempt` (`GET /api/attempts?step={id}&user={uid}` or `POST /api/attempts`) because `attempt.dataset` defines the exact option order/rows/lines/blanks!

| `block.name` | Exact `reply` JSON Payload | Notes |
|---|---|---|
| `choice` | `{ "choices": [false, true, false] }` | Boolean array aligned 1:1 with `attempt.dataset.options` |
| `matching` | `{ "ordering": [1, 0, 2] }` | 0-based index permutation mapping `pairs[].second` to `pairs[].first` |
| `sorting` | `{ "ordering": [2, 0, 1] }` | 0-based index permutation of `attempt.dataset.options` |
| `parsons` | `{ "lines": [{ "line_number": 0, "level": 0 }, { "line_number": 2, "level": 1 }] }` | `line_number`: 0-based original line index; `level`: indent level `0..10` |
| `table` | `{ "choices": [{ "name_row": "Row A", "columns": [{ "name": "Col 1", "answer": true }] }] }` | Matches `attempt.dataset.rows` and `attempt.dataset.columns` |
| `number` | `{ "number": "42.5" }` | Numeric answer encoded as string |
| `string` | `{ "text": "answer", "files": [] }` | Free-text answer + empty `files` array |
| `math` | `{ "formula": "x^2 + 1", "files": [] }` | Mathematical expression + empty `files` array |
| `fill-blanks` | `{ "blanks": ["foo", "bar"] }` | Ordered string answers for each blank slot |
| `prompt` | `{ "prompt": "Write a haiku..." }` | Prompt-engineering text answer |
| `sql` | `{ "solve_sql": "SELECT 1;\n" }` | Read from task's SQL file (`query.sql`), ensure trailing `\n` |
| `dataset` | `{ "file": "<answer_output>" }` | Download input via `GET /api/attempts/{attempt.id}/dataset` -> `dataset.txt` |
| `html` | `{ "html": "<index.html>\n", "css": "<style.css>\n", "score": 1 }` | Local JS evaluator scores HTML/CSS; if unavailable, falls back to `checkBySubmissions` |

### 4.8 Interpreting Submission Status (`toCheckResult`)

Extracted verbatim from `HyperskillCheckConnector.toCheckResult(StepikBasedSubmission)`:

| `submission.status` | Local `CheckStatus` | Displayed Message |
|---|---|---|
| `null` | `FailedToCheck` (`Unchecked`) | Generic check failure |
| `"rejected"` | `Unchecked` | `hint` (if non-blank) else `feedback.message` (if non-blank) else `"Solution rejected by Hyperskill"` |
| `"wrong"` | `Failed` | `hint` (if non-blank) else `"Wrong solution"` |
| `"correct"` *(or any other non-`"wrong"`, non-`"rejected"`, non-`"evaluation"`)* | `Solved` | `hint` (if non-blank) else `"Correct solution"` |

---

## 5. Local Test Runners & Output Parsing

### 5.1 Core Output Protocol (`TestsOutputParser`)

Extracted from `hs-core.jar!/org/hyperskill/academy/learning/checker/TestsOutputParser.java` and `CheckUtils.java`.

Used by Python `hs-test-python` (`tests.py`), legacy `GradleCommandLine`, and educational stdout-based test runners:

| Marker / Constant | Exact Value | Semantics |
|---|---|---|
| Line prefix | `#educational_plugin` | Only lines starting with `#educational_plugin` carry structured test events |
| Checker version | `#educational_plugin_checker_version <N>` | If `N == 0`, append `\n` to every stripped line; if `N >= 1`, only an empty stripped line produces `\n` |
| Test passed | `#educational_plugin <testName> test OK` | Emits `TestMessage.Ok(testName)` |
| Test failed | `#educational_plugin <testName> FAILED + <msg>` | Starts a multiline failure block; subsequent `#educational_plugin <line>` lines without `test OK`/`FAILED +`/`CONGRATS_MESSAGE` append to it |
| Custom congrats | `#educational_plugin CONGRATS_MESSAGE <msg>` | Overrides default `"Congratulations!"` message |
| Diff regex | `((.+) )?expected: ?(.*) but was: ?(.*)` | Compiled with flags `40` = `Pattern.MULTILINE \| Pattern.DOTALL` (`group(2)`=error msg, `group(3)`=expected, `group(4)`=actual) |
| Compilation errors | `["Compilation failed", "Compilation error"]` | Checked in `stderr` by `GradleStderrAnalyzer` |

**Parsing Edge Cases**:
- Parsing stops at the **first** `TestMessage.Failed` encountered (`getCheckResult` breaks out of loop once `lastFailedMessage != null`).
- Any non-`#educational_plugin` line flushes `pendingFailedTestMessage`.
- If no test fails, returns `Solved` with `congratulations`.

### 5.2 Structured Test Tree Parsing (`SMTestResultCollector` & `GradleTestResultCollector`)

For JUnit/Jest/Go/Cargo/Unittest runners (which extend `EduTaskCheckerBase` -> `SMTestResultCollector`), the IDE listens to IntelliJ `SMTestProxy` events. A headless CLI replicates the **exact same logic** using each framework's structured report output (e.g., JUnit XML, Jest JSON, `go test -json`, `cargo test` output):

1. **Error Message Extraction (`GradleTestResultCollector.extractMessageFromStackTrace`)**:
   - If the test framework provides an explicit `errorMessage`, use it.
   - Otherwise, parse `stacktrace`:
     - Line 1: take substring after the first `": "` (strips e.g. `java.lang.AssertionError: `).
     - Append subsequent lines until a line matches regex `^\s*at` (`STACK_TRACE_LINE_START`), then stop!
   - This cleanly isolates Hyperskill `hs-test` messages like:
     ```text
     Wrong answer in test #3

     Your output should contain "You sank a ship!"
     Please find below the output of your program during this failed test.
     ...
     ```
2. **Comparison Error Prefix Extraction (`SMTestResultCollector.extractComparisonErrorMessage`)**:
   - When an expected/actual diff exists, take `errorMessage.substring(0, indexOfIgnoreCase(errorMessage, "expected:"))` trimmed, and attach `{ expected, actual }` separately.

### 5.3 JVM / Java / Kotlin / Scala (`hs-jvm-core`, `hs-Java`, `hs-Kotlin`, `hs-Scala`)

Extracted from `NewGradleEduTaskChecker.java`, `RunGradleUtilsKt.java`, `GradleCommandLine.java`, `GradleStderrAnalyzer.java`, `GradleScriptMigration.java`, `GeneratorUtils.java`, `hyperskill-settings.gradle.ft`, `hyperskill-java-build.gradle.ft`, and `hyperskill-kotlin-build.gradle.ft`.

#### 5.3.1 Gradle Module Naming (`getGradleProjectName` & `gradleSanitizeName`)

Exact sanitization algorithm (`GeneratorUtils.gradleSanitizeName`):
```ts
const FORBIDDEN_SYMBOLS = /[ /\\:<>"?*|()]/g;
const LEADING_OR_TRAILING_DOTS = /(^[.]+)|([.]+$)/g;

export function gradleSanitizeName(name: string): string {
  return name
    .replace(FORBIDDEN_SYMBOLS, "_")
    .replace(LEADING_OR_TRAILING_DOTS, "");
}
```

Module name formula (`RunGradleUtilsKt.getGradleProjectName(task)`):
- **With section**: `:${sanitize(section.name)}-${sanitize(lesson.name)}-${sanitize(taskDirName)}`
- **Without section** (all Hyperskill projects): `:${sanitize(lesson.name)}-${sanitize(taskDirName)}`
- **CRITICAL for `FrameworkLesson` (Hyperskill Project Stages)**: All stages share one active working directory named `"task"`, so `taskDirName === "task"`. Example for project `Battleship with Java`:
  - Module name: `:Battleship_with_Java-task`
  - Test task: `:Battleship_with_Java-task:test`

#### 5.3.2 Running Tests & Diagnosing Compilation Failures

| Operation | Exact Command (POSIX / Windows) | Environment & Notes |
|---|---|---|
| **Run stage/task tests** | `./gradlew :<module>:test --rerun-tasks --no-daemon --console=plain` (Windows: `gradlew.bat`) | **ALWAYS qualify with `:<module>:test`!** Never run unqualified `./gradlew test` (see phantom subproject warning below). |
| **Kotlin single-module filter** | `./gradlew :<module>:test --tests "<TestClassFQN>"` | Used when `hasSeparateModule(task) === false`. |
| **Compile failure diagnostic** | `./gradlew :<module>:testClasses --no-daemon --console=plain` | Invoked by `NewGradleEduTaskChecker.computePossibleErrorResult()` when test execution yields zero test results (compilation error). |
| **OutputTask execution** | `./gradlew :<module>:run -PmainClass=<FQN> -PeducationalRun=true` | Passes `input.txt` via stdin + `\n`; stdout compared to `output.txt`. |

**Required Environment Variables (`GradleCommandLine.Companion.create`)**:
- `JAVA_HOME`: Path to project JDK (e.g. JDK 17/21).
- `JAVA_OPTS`: Must contain `-Dfile.encoding=UTF-8` (append if `JAVA_OPTS` is set and does not already contain `file.encoding`).
- Working directory: Project root (where `settings.gradle` and `gradlew` live).

**CLI Result Parsing for Gradle + `hs-test`**:
1. Before running `:test`, clear `<taskDir>/build/test-results/test/TEST-*.xml` (prevents reading stale results if compilation fails).
2. Execute `./gradlew :<module>:test --rerun-tasks --no-daemon --console=plain`.
3. Check `stderr` with `GradleStderrAnalyzer`: if it contains `"Compilation failed"` or `"Compilation error"`, return `Failed` (`"Compilation failed"`, details = `stderr`).
4. Parse all XML files in `<taskDir>/build/test-results/test/TEST-*.xml`:
   - If no XML files were produced and exit code `!= 0`: run `:<module>:testClasses` (or extract compiler error from `stderr`/`stdout`) -> `Failed`.
   - For each `<testcase>`: check `<failure>` / `<error>` child element.
   - If any failure exists: extract `message` attribute or text body using `GradleTestResultCollector.extractMessageFromStackTrace()` (stop before `^\s*at`) -> `Failed` with clean `hs-test` feedback (e.g. `Wrong answer in test #N\n...`).
   - If at least one testcase ran and zero failed (and exit code `0`): return `Solved` (`"Congratulations!"`).

> **WARNING — Hyperskill `settings.gradle` Phantom Subproject Quirk**:
> Hyperskill's `hyperskill-settings.gradle.ft` uses Groovy `rootProject.projectDir.eachDirRecurse` to dynamically `include` any directory containing a `src/` or `test/` folder. After compilation, Gradle creates `task/build/classes/java/test/`, which contains a folder literally named `test` — causing `eachDirRecurse` to register a phantom subproject (`:<Project>-task-build-classes-java`)!
> - Running **unqualified** `./gradlew test` or `./gradlew compileTestJava` fails on that phantom subproject.
> - Running **targeted** `./gradlew :<Project>-task:test` or `./gradlew :<Project>-task:testClasses` works reliably and matches the IDE plugin's exact behavior.
> - Also avoid creating backup/temp subdirectories inside the project root containing folders named `src` or `test`.

#### 5.3.3 `build.gradle`, `settings.gradle`, `util/` & `hs-test`

From `hyperskill-settings.gradle.ft`, `hyperskill-java-build.gradle.ft`, and `hyperskill-kotlin-build.gradle.ft`:
- **Maven Repositories**:
  1. `mavenCentral()`
  2. `https://packages.jetbrains.team/maven/p/hyperskill-hs-test/maven`
  3. `https://jitpack.io`
- **Gradle Plugin**: `com.github.hyperskill:hs-gradle-plugin:release-SNAPSHOT` (`apply plugin: 'hyperskill'`).
- **Test Harness Dependency**: `testImplementation 'com.github.hyperskill:hs-test:release-SNAPSHOT'` (plus JUnit).
- **`util/` Shared Subproject**: `build.gradle` automatically wires `util`'s compiled main/test outputs into every non-`util` subproject's `testImplementation` (`rootProject.project(':util').sourceSets.main.output`), allowing stage tests to import shared test helpers.
- **Test Task Config**: `test { outputs.upToDateWhen { false }; systemProperty "file.encoding", "utf-8" }`.
- **Test Directories**: Java -> `["test", "test/stageTest"]`; Kotlin -> `["test"]`.

#### 5.3.4 Mandatory `GradleScriptMigration` (`GradleScriptMigration.java`)

When downloading `additional_files.json` for JVM projects, the CLI **MUST** apply these exact two migrations (otherwise Gradle 8/9 fails to resolve `:util` or JDK toolchains):

1. **`build.gradle` — Legacy `:util` SourceSet Rewrite**:
   - Regex: `(?<![\w.])project\((['"]):util\1\)\.sourceSets\.(?:main|test)\.output`
   - Replacement: `rootProject.$&` (prefixes `rootProject.`).
2. **`settings.gradle` — Foojay Toolchain Resolver Injection**:
   - Condition: content contains `"hs-gradle-plugin"` AND does **not** contain `"org.gradle.toolchains.foojay-resolver-convention"`.
   - Find the first `(?m)^\s*buildscript\s*\{` block, brace-match `{` / `}` to its closing `}`, and insert immediately after it:
     ```groovy


     plugins {
       id 'org.gradle.toolchains.foojay-resolver-convention' version '1.0.0'
     }
     ```

### 5.4 Python (`hs-Python.jar`)

`hs-Python.xml` registers **two** Hyperskill configurators depending on `project.environment`:

| Configurator | Condition | Test Dirs | Execution Command | Output Parsing |
|---|---|---|---|---|
| `PyHyperskillConfigurator` | `environment == ""` (default `hs-test-python`) | `["hstest", "test"]` | `python <taskDir>/tests.py <activeTaskFilePath>` (or `src/tests.py`), `cwd = <taskDir>` | `TestsOutputParser` (`#educational_plugin` protocol) + `hs-test-python` `Wrong answer in test #N` |
| `PyUnittestHyperskillConfigurator` | `environment == "unittest"` | `["test"]` | `python -m unittest discover -s <taskDir>/test -v` (or run specific test files), `cwd = <taskDir>` | Unittest failure parsing (`AssertionError: ` prefix stripping via `PyTestResultCollector`) |

**`PyStderrAnalyzer` Failure Patterns**:
- Syntax / runtime errors: `"SyntaxError"`, `"IndentationError"`, `"TabError"`, `"NameError"`, `"Traceback (most recent call last):"`
- Missing `hstest` package: `"ModuleNotFoundError"` / `"ImportError"` containing `"No module named 'hstest'"` -> instruct user to install `hs-test-python` (from `requirements.txt` or `pip install https://github.com/hyperskill/hs-test-python/archive/release.tar.gz`).

### 5.5 JavaScript (`hs-JavaScript.jar`)

- **Configurator**: `JsHyperskillConfigurator` (`language="JavaScript"`, `testDirs = ["hstest", "test"]`).
- **Dependencies**: Uses project `package.json` (`"test": "jest"`, `@hyperskill/hs-test-web` or `hs-test-js`). Run `npm install` if `node_modules` is absent.
- **CLI Execution**: `npx jest --json --runInBand` (or `npm test -- --json`) inside task/project dir.
- **Output Parsing** (`JsTestResultCollector` / `JsCodeExecutor`):
  - Parse Jest JSON `testResults[].assertionResults[]`.
  - Unwrap `Failed: "..."` prefix/quotes in failure messages.
  - Detect `"SyntaxError"` in `stderr` as compilation/syntax error.

### 5.6 Go (`hs-Go.jar`)

- **Configurator**: `GoHyperskillConfigurator` (`language="go"`).
- **CLI Execution**: `go test -v -json ./...` (or `go test -v ./test/...`) with `cwd = <taskDir>` and **PTY disabled** (the plugin explicitly sets `go.run.processes.with.pty = false`).
- **Output Parsing**: Parse NDJSON stream from `go test -json` (`Action: "fail"`, `"output"`, `"pass"`), aggregating failure output per `Test` name. Build errors appear with `Action: "build-fail"` / non-zero exit + stderr.

### 5.7 Rust (`hs-Rust.jar`)

- **Configurator**: `RsConfigurator` (`language="Rust"`).
- **CLI Execution**:
  - Primary test run: `cargo test --package <cargoPkgName> --color never`
  - Compilation error diagnostic fallback: `cargo test --package <cargoPkgName> --no-run --color never`
- **Output Parsing** (`RsStderrAnalyzer` & `RsTestResultCollector` & `UtilsKt`):
  - Compilation error marker (`UtilsKt.COMPILATION_ERROR_MESSAGE`): `"error: could not compile"` in `stderr`.
  - Panic message extraction regex (`ASSERT_MESSAGE_RE`): extracts `panicked at '...'` / `assertion left == right failed` message from test output and formats expected/actual diffs when present.

### 5.8 Shell (`hs-Shell.jar`)

- **Configurator**: `ShellHyperskillConfigurator` (`language="Shell Script"`, `courseType="Hyperskill"`).
- **Local `EduTask` Checker**: **`null`** (`ShellTaskCheckerProvider.getEduTaskChecker()` explicitly returns `null`!).
- **Task Behavior**: Shell tasks are graded via `RemoteEduTask`, `CodeTask`, or `OutputTask` (executing `bash <task.sh>` with `input.txt` -> stdout vs `output.txt`; mock files `task.sh`, `test.sh`). On Windows, requires WSL or Git Bash (`bash`).

### 5.9 C++, C#, PHP (`hs-Cpp.jar`, `hs-CSharp.jar`, `hs-Php.jar`)

| Language | Configurator | Build / Test Tool | CLI Equivalent & Notes |
|---|---|---|---|
| **C++** (`ObjectiveC` / `cpp`) | `CppHyperskillConfigurator`, `CppGTestConfigurator` (`GoogleTest`), `CppCatchConfigurator` (`Catch`) | CMake + GoogleTest or Catch2 | `cmake -B build && cmake --build build --target <testTarget> && ctest --test-dir build --output-on-failure` |
| **C#** (`C#` / `unity`) | `CSharpHyperskillConfigurator` (Linux/Windows) | Rider `RdUnitTestHost` (NUnit 3 / `Microsoft.NET.Test.Sdk`) | `dotnet test --logger "trx"` (Unity projects require Unity Test Runner / project refs) |
| **PHP** (`PHP`) | `PhpConfigurator` | Composer + PHPUnit (`phpunit/phpunit: ^9`) | `vendor/bin/phpunit` (check non-zero exit code, `stderr`, and `"ERROR"` in output) |

### 5.10 `OutputTaskChecker` & `DefaultCodeExecutor`

Extracted from `OutputTaskChecker.java` and `DefaultCodeExecutor.java`:
- Discovers every test directory containing `output.txt` (`task.outputFileName`).
- For each test directory:
  - If `input.txt` exists, pipe its UTF-8 content + `"\n"` to the process's `stdin` and flush.
  - Capture `stdout` and `stderr`.
  - If exit code `!= 0`: fail with `stderr` (or `stdout` if `stderr` is empty).
  - If exit code `== 0` and `stdout` is empty: substitute literal `"<no output>"` (`DefaultCodeExecutor.NO_OUTPUT`).
  - Compare `expected` (content of `output.txt`) with `actual` (`stdout`) using exact string equality (`expected === actual`).
  - On first mismatch, return `Failed` (`"Incorrect"`) with `{ expected, actual }` diff; if all test folders match, return `Solved` (`"Congratulations!"`).

### 5.11 Termux & Cross-Platform Runner Implementation Notes

- **Gradle Wrapper Permissions**: On POSIX/Termux, ensure `gradlew` has executable bit (`chmod +x gradlew`) after extracting `additional_files.json`.
- **Android / Termux Gradle Constraints**:
  - Always pass `--no-daemon --console=plain` on Termux (low RAM; Android kills idle Gradle daemons unpredictably).
  - Prefer system-installed `openjdk-21` (`pkg install openjdk-21`) via `JAVA_HOME`; Foojay toolchain auto-downloads Linux x86_64/aarch64 glibc JVMs that will **not** execute under Android Bionic libc in Termux, so on Termux allow `--no-toolchain-download` or set `-Porg.gradle.java.installations.auto-download=false` and `-Porg.gradle.java.installations.paths=$JAVA_HOME`!
- **Snapshot / Test Integrity**: Before invoking any local runner on a `FrameworkLesson` stage, verify/recreate canonical test files (just like `CheckAction.recreateTestFiles`) so user edits never corrupt grading.

---

## 6. Local Build & Publish Environment Requirements

Verified toolchain expectations for building, testing, and publishing `hyperskill-anywhere` across Windows, Linux, macOS, and Android Termux:

| Tool | Requirement | Reference Version | Notes |
|---|---|---|---|
| `node` | Required | `>= 20.x` (verified on `v24.x`) | Runtime for `@hyperskill-anywhere/core`, CLI, and VS Code extension tests |
| `npm` / `npx` | Required | Bundled with Node | Workspace build (`npm run build`), tests (`npm test`), and packaging |
| `tsc` | Dev Dependency | TypeScript `>= 5.x` | Installed locally via workspace `devDependencies` |
| `git` | Required | `>= 2.x` | Source control and release workflow |
| `gh` | Optional | `>= 2.x` | GitHub CLI for repository creation and releases |
| `nvim` | Optional | `>= 0.10` | Required for `packages/nvim` plugin and headless test suite (`vim.system`, `vim.ui.open`) |
| `python` / `python3` | Optional | `>= 3.10` | Needed only for Python Hyperskill projects |
| `java` / `javac` | Optional | OpenJDK `21` LTS | Needed only for JVM Hyperskill projects (on Termux: `pkg install openjdk-21`) |
| `gradle` | Not Required Globally | Project Wrapper | JVM Hyperskill projects bundle `./gradlew` / `gradlew.bat`; the CLI defaults to the project wrapper and only falls back to global `gradle` if a project omits the wrapper. |
